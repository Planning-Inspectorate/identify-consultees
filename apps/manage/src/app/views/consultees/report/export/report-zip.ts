import type { ManageService } from '#service';
import { BoundedCache } from '#util/bounded-cache.ts';
import type { CaseBoundaryFeature } from '@pins/identify-consultees-database/src/geospatial/case-boundaries.ts';
import type {
	ConsulteeMatch,
	Ruleset,
	SiteScreenedAs
} from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import { isIdentified } from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import type { Geometry } from '@pins/identify-consultees-database/src/geospatial/wkt.ts';
import { strToU8, zipSync } from 'fflate';
import writeExcelFile from 'write-excel-file/node';
import type { CaseMapConfig } from '../../../../maps/case-geojson.ts';
import {
	addedBeyondRun,
	buildCaseMapConfig,
	markAddedByHand,
	REGIONAL_FILL_OPACITY,
	withAuthorityRoles
} from '../../../../maps/case-geojson.ts';
import { computeBounds, computeFittedMapView, metresPerPixel } from '../../../../maps/geometry-bounds.ts';
import { MAP_VIEWPORT } from '../../../../maps/sample-geojson.ts';
import { buildConsulteeStaticMapResponse } from '../../../../maps/serve-static-map.ts';
import { consulteeColours, projectColours } from '../../../../maps/static-map.ts';
import { categorySettings } from '../../../../report-config.ts';
import { labelsWithReferenceData } from '../../consultee-labels.ts';
import { isNearbyNsip, NEARBY_NSIPS } from '../../nearby-nsips.ts';
import type { SearchAreaCache } from '../../run-ruleset.ts';
import { buildSearchAreaSafely, RULESET_RUN_MAX_AGE_MS } from '../../run-ruleset.ts';
import type { SiteBufferCache } from '../../site-buffers.ts';
import { categoryBufferMetres, formatBufferDistance, siteBufferGeojson, siteBuffers } from '../../site-buffers.ts';
import { consulteeName, reportByCategory } from '../report-consultees.ts';
import type { ConsulteeSelection, RemovedConsultee } from '../urls.ts';
import { addedMatchIds, excludedMatchIds } from '../urls.ts';
import type { MapPdfInput } from './map-pdf.ts';
import { buildMapPdf } from './map-pdf.ts';
import type { ConsulteeAreaRecord } from './workbook.ts';
import { buildReportSheets, formatDate, reportFileName, safeFileName } from './workbook.ts';

// SQL Server takes at most 2,100 parameters per query
const RECORD_BATCH_SIZE = 1000;
const PARISH_CATEGORY = 'Parish, town and community councils';

/** Each consultee's full consultee_area row, by id - Prisma leaves out the geometry columns. */
async function consulteeAreaRecords(db: ManageService['db'], ids: string[]): Promise<Map<string, ConsulteeAreaRecord>> {
	const records = new Map<string, ConsulteeAreaRecord>();
	for (let i = 0; i < ids.length; i += RECORD_BATCH_SIZE) {
		const rows = await db.consulteeArea.findMany({ where: { id: { in: ids.slice(i, i + RECORD_BATCH_SIZE) } } });
		for (const row of rows) {
			records.set(row.id.toLowerCase(), row);
		}
	}
	return records;
}

/**
 * Each Nearby NSIP's row for the report, by id, as a consultee's would be: built from its
 * case_boundary row, with the case's details - its stage as CBOS last gave it, and how far it is
 * from the site when the run found it - as its metadata. For those the run found, and those added
 * by hand (another case's id).
 */
async function nearbyNsipRecords(
	db: ManageService['db'],
	matches: ConsulteeMatch[],
	addedIds: Iterable<string>
): Promise<Map<string, ConsulteeAreaRecord>> {
	const records = new Map<string, ConsulteeAreaRecord>();
	const distances = new Map(matches.map((match) => [match.feature.id, match.distanceMetres]));
	const ids = [...new Set([...distances.keys(), ...addedIds])];
	if (ids.length === 0) {
		return records;
	}
	const rows = await db.caseBoundary.findMany({ where: { id: { in: ids } } });
	for (const row of rows) {
		const id = row.id.toLowerCase();
		records.set(id, {
			id,
			geometryType: row.geometryType,
			sourceId: row.caseReference,
			consulteeCategory: NEARBY_NSIPS,
			consulteeGroup: NEARBY_NSIPS,
			consulteeSubcategory: null,
			consulteeSubcategoryDescription: null,
			consultee: `${row.caseName} (${row.caseReference})`,
			region: null,
			metadata: JSON.stringify({
				'Case reference': row.caseReference,
				'Project name': row.caseName,
				Shapefile: row.fileName,
				Received: row.receivedDate ? formatDate(row.receivedDate) : null,
				Stage: row.acceptance,
				'Distance (km)': distances.has(id) ? Math.round(distances.get(id)! / 10) / 100 : null
			}),
			lastUpdated: row.lastUpdated
		});
	}
	return records;
}

export interface ReportZipContext {
	service: ManageService;
	project: CaseBoundaryFeature;
	accountInfo?: { name: string };
	ruleset: Ruleset;
	consultees: ConsulteeMatch[];
	selection: ConsulteeSelection;
	/** What the run screened - the outline unless said otherwise. */
	siteScreenedAs?: SiteScreenedAs;
}

const METRES_PER_DEGREE = 111_320;
// how much a map shows past what it frames, as a share of the framed span - so an outline isn't on
// its edge
const MAP_FRAME_PADDING = 0.05;
// the report's maps are drawn at 1.5 image pixels per map pixel - sharp printed or zoomed in, for
// about 1.75 times the OSM tiles of a plain map
const MAP_PIXEL_RATIO = 1.5;

/**
 * A report being built: its context, and the buffers and search areas its maps have drawn, by
 * distance - shared by its maps.
 */
interface ReportMapsContext extends ReportZipContext {
	siteScreenedAs: SiteScreenedAs;
	buffers: SiteBufferCache;
	searchAreas: SearchAreaCache;
}

/**
 * Where a category's map looks: the bounding box of what it's about - the site, the ruleset's buffers
 * around it, and the category's areas in the report but for regional ones (a county or police force
 * would zoom out until the site is lost) - with MAP_FRAME_PADDING around it, at the exact zoom that
 * fills the map. With nothing to frame but the site, the site with the category's mapKm around it.
 */
export function reportMapView(
	map: Pick<CaseMapConfig, 'projectGeojson' | 'consulteeGeojson'>,
	buffers: Geometry[],
	mapMarginMetres: number
): Pick<CaseMapConfig, 'center' | 'zoom'> {
	const local = map.consulteeGeojson.features.filter(
		(feature) => feature.properties.fillOpacity !== String(REGIONAL_FILL_OPACITY)
	);
	const framed = [...map.projectGeojson.features, ...buffers.map((geometry) => ({ geometry })), ...local];
	if (framed.length === map.projectGeojson.features.length) {
		return computeFittedMapView(map.projectGeojson, MAP_VIEWPORT, mapMarginMetres, { wholeZoom: false });
	}
	const bounds = computeBounds({ features: framed })!;
	const latitude = (bounds.north + bounds.south) / 2;
	const spanMetres = Math.max(
		(bounds.east - bounds.west) * METRES_PER_DEGREE * Math.cos((latitude * Math.PI) / 180),
		(bounds.north - bounds.south) * METRES_PER_DEGREE
	);
	return computeFittedMapView({ features: framed }, MAP_VIEWPORT, spanMetres * MAP_FRAME_PADDING, {
		wholeZoom: false
	});
}

/**
 * One category's map for the PDF: the category's consultees in the report - those the ruleset
 * identified, less removals, and those added by hand - each named on it, over a grey basemap, with
 * the ruleset's buffers for the category drawn around the site. As a PNG, with the colours it draws
 * in and the buffers it shows, for the PDF's key.
 */
async function categoryMap(
	context: ReportMapsContext,
	category: string
): Promise<Pick<MapPdfInput, 'image' | 'basemap' | 'metresPerPixel' | 'colours' | 'buffers' | 'mapNote'>> {
	const { service, project, ruleset, consultees, selection } = context;
	const excluded = excludedMatchIds(selection.removed);
	const added = addedMatchIds(selection.adds);
	// consultees only the nearby search found aren't in the report, so aren't drawn - they made the
	// maps harder to read
	const visible = consultees.filter(
		(match) =>
			match.feature.properties.consulteeCategory === category &&
			!excluded.has(match.feature.id) &&
			(isIdentified(match) || added.has(match.feature.id))
	);
	// with the ones added by hand from further away than the run looked
	const drawn = [...markAddedByHand(visible, added), ...addedBeyondRun(consultees, selection.adds, category)];
	// its own search area, as its Change page builds - an area that can't be drawn spoils only its
	// category's map
	const [searchArea, buffers] = await Promise.all([
		buildSearchAreaSafely(
			service.db,
			project,
			drawn,
			service.nearbySearchRadiusMetres,
			service.logger,
			context.searchAreas
		),
		siteBuffers(
			service,
			project,
			context.siteScreenedAs,
			categoryBufferMetres(ruleset, category, service.nearbyNsipRadiusMetres),
			context.buffers
		)
	]);
	const map = buildCaseMapConfig(project, withAuthorityRoles(drawn, ruleset), category, searchArea);
	const view = reportMapView(
		map,
		buffers.map(({ geometry }) => geometry),
		categorySettings(category).mapMarginMetres
	);
	const site = projectColours(map.projectGeojson.features[0]);
	// a host or bordering authority is drawn in its role's colour - the key gives each its own entry,
	// and the category's colour only for the consultees drawn in it
	const features = map.consulteeGeojson.features;
	const roleColour = (role: string) =>
		features.find((feature) => feature.properties.authorityRole === role)?.properties.colour;
	const [host, bordering] = [roleColour('host'), roleColour('bordering')];
	const others = features.filter(
		(feature) => !feature.properties.authorityRole && feature.properties.identified !== 'false'
	);
	const colours = {
		consultee: consulteeColours(others[0] ?? features[0] ?? { properties: {} }).stroke,
		site: site.stroke,
		siteFillOpacity: site.fillOpacity,
		...(host || bordering
			? { authorities: { ...(host ? { host } : {}), ...(bordering ? { bordering } : {}), others: others.length > 0 } }
			: {})
	};
	// a kept run has no geometry, so without display geometry the map shows the site alone
	const mapNote =
		drawn.length > 0 && map.consulteeGeojson.features.length === 0
			? 'The consultee areas could not be drawn on this map. They are listed on the next page.'
			: undefined;
	const image = await buildConsulteeStaticMapResponse({
		geometryId: project.id,
		sectionId: ruleset.id,
		map: {
			...map,
			...view,
			pixelRatio: MAP_PIXEL_RATIO,
			labels: true,
			basemap: 'greyscale',
			bufferGeojson: siteBufferGeojson(buffers)
		},
		accept: 'image/png'
	});
	return {
		image: image.body as Buffer,
		// for its credit
		basemap: image.basemap,
		// for the scale bar - the image has MAP_PIXEL_RATIO pixels to a map pixel
		metresPerPixel: metresPerPixel(view) / MAP_PIXEL_RATIO,
		colours,
		buffers: buffers.map(({ metres }) => formatBufferDistance(metres)),
		...(mapNote ? { mapNote } : {})
	};
}

/** A download's size as the link gives it - `512KB`, `1.4MB`, `25MB`. */
export function formatFileSize(bytes: number): string {
	if (bytes < 1024 * 1024) {
		return `${Math.max(1, Math.round(bytes / 1024))}KB`;
	}
	return `${Math.round((bytes / (1024 * 1024)) * 10) / 10}MB`;
}

/** The report ZIP as it's built: the Content-Disposition file name and the ZIP itself. */
export interface ReportZip {
	fileName: string;
	contents: Buffer;
}

/**
 * The report as a ZIP: an Excel workbook (see workbook.ts) and a PDF of each of its categories'
 * maps (see map-pdf.ts), drawn as the category pages left them - removals gone, and nearby
 * consultees added by hand drawn as identified. Built from a ruleset run's results (the session's
 * kept run, usually, so it doesn't run again).
 */
export async function buildReportZip({
	service,
	project,
	accountInfo,
	ruleset,
	consultees,
	selection,
	siteScreenedAs = 'outline'
}: ReportZipContext): Promise<ReportZip> {
	const { db, logger } = service;
	const excluded = excludedMatchIds(selection.removed);
	const identified = consultees.filter((match) => isIdentified(match) && !excluded.has(match.feature.id));
	// each removed ruleset match as the run found it, so its tab lists it - one the run no longer
	// finds is listed by name, as a removed hand-added one is
	const removed = selection.removed.map((removal): RemovedConsultee & { match?: ConsulteeMatch } => {
		const match =
			removal.id && !removal.removedAddition
				? consultees.find((candidate) => candidate.feature.id === removal.id)
				: undefined;
		return match ? { ...removal, match } : removal;
	});
	const removedMatches = removed.flatMap((removal) => (removal.match ? [removal.match] : []));
	// a hand-added NSIP is another case - its row is in case_boundary
	const [addedNsips, addedConsultees] = [
		selection.adds.filter((add) => add.category === NEARBY_NSIPS),
		selection.adds.filter((add) => add.category !== NEARBY_NSIPS)
	];
	const listedParishes = [
		...identified
			.filter((match) => match.feature.properties.consulteeCategory === PARISH_CATEGORY)
			.map((match) => ({ id: match.feature.id, name: consulteeName(match), distanceMetres: match.distanceMetres })),
		...selection.adds.flatMap((add, index) => {
			if (add.category !== PARISH_CATEGORY) return [];
			const found = add.id ? consultees.find((match) => match.feature.id === add.id) : undefined;
			return [
				{ id: add.id ?? `added-${index}`, name: add.name, ...(found ? { distanceMetres: found.distanceMetres } : {}) }
			];
		})
	];
	const listedIds = new Set(listedParishes.map(({ id }) => id));
	const parishRows =
		listedParishes.length === 0
			? []
			: [
					...listedParishes,
					...consultees
						.filter(
							(match) =>
								match.feature.properties.consulteeCategory === PARISH_CATEGORY &&
								!excluded.has(match.feature.id) &&
								!listedIds.has(match.feature.id)
						)
						.map((match) => ({
							id: match.feature.id,
							name: consulteeName(match),
							distanceMetres: match.distanceMetres
						}))
				];
	const removedParishes = removed
		.filter((removal) => removal.category === PARISH_CATEGORY && removal.id)
		.map((removal) => ({
			id: removal.id!,
			name: removal.name,
			...(removal.match ? { distanceMetres: removal.match.distanceMetres } : {})
		}));
	const labelSets = await Promise.all(
		[parishRows, removedParishes]
			.filter((rows) => rows.length > 0)
			.map((rows) => labelsWithReferenceData(db, PARISH_CATEGORY, true, rows))
	);
	// only the labels that tell a parish apart - any other keeps its stored row's name in the workbook
	const plainNames = new Map([...parishRows, ...removedParishes].map(({ id, name }) => [id, name]));
	const labels = new Map(
		labelSets.flatMap(({ labels }) => [...labels].filter(([id, label]) => label !== plainNames.get(id)))
	);
	const report = {
		caseName: project.properties.caseName,
		caseReference: project.properties.caseReference,
		boundaryFileName: project.properties.fileName ?? null,
		boundaryReceivedDate: project.properties.receivedDate ?? null,
		ruleset,
		siteScreenedAs,
		generatedAt: new Date(),
		identified,
		records: new Map(
			(
				await Promise.all([
					consulteeAreaRecords(db, [
						...[...identified, ...removedMatches]
							.filter((match) => !isNearbyNsip(match))
							.map((match) => match.feature.id),
						...addedMatchIds(addedConsultees)
					]),
					nearbyNsipRecords(db, [...identified, ...removedMatches].filter(isNearbyNsip), addedMatchIds(addedNsips))
				])
			).flatMap((records) => [...records])
		),
		// a hand-added consultee the run found has its distance - for the distanceKm column
		added: selection.adds.map((add) => {
			const found = add.id ? consultees.find((match) => match.feature.id === add.id) : undefined;
			return found ? { ...add, distanceMetres: found.distanceMetres } : add;
		}),
		removed,
		labels,
		accountInfo
	};
	const files: Record<string, Uint8Array> = {
		[reportFileName(report)]: new Uint8Array(await writeExcelFile(buildReportSheets(report)).toBuffer())
	};

	const sections = reportByCategory(ruleset, consultees, selection);
	const context: ReportMapsContext = {
		service,
		project,
		ruleset,
		consultees,
		selection,
		siteScreenedAs,
		buffers: new Map(),
		searchAreas: new Map()
	};
	// one at a time: the maps frame the same view, so they share basemap tiles - fetched once,
	// then cached (see AGENTS.md)
	for (const [index, section] of sections.entries()) {
		const mapPart = await categoryMap(context, section.category);
		const pdf = await buildMapPdf({
			caseName: report.caseName,
			caseReference: report.caseReference,
			rulesetName: ruleset.name,
			boundaryFileName: report.boundaryFileName,
			generatedAt: report.generatedAt,
			category: section.category,
			...mapPart,
			consultees: section.consultees
		});
		const number = String(index + 1).padStart(2, '0');
		files[`maps/${number} ${safeFileName(section.category)}.pdf`] = new Uint8Array(pdf);
	}
	if (sections.length === 0) {
		files['maps/README.txt'] = strToU8('No consultees are in the report, so there are no maps.\n');
	}

	logger.info(
		{
			caseId: project.id,
			rulesetId: ruleset.id,
			consultees: identified.length + selection.adds.length,
			maps: sections.length
		},
		'consultee report built'
	);
	return { fileName: reportFileName(report, 'zip'), contents: Buffer.from(zipSync(files)) };
}

// the newest few reports are plenty - each is tens of MB of process memory
const MAX_REMEMBERED_REPORTS = 5;

/**
 * Reports the Report created page built, kept for its download link to serve. Building the ZIP is
 * the download's whole job - a map PDF per category - so the created page builds it once (its link
 * gives the file's size, knowable only once the report exists) and leaves it here, keyed by the
 * download URL that produced it. Entries keep for as long as the session keeps the ruleset run;
 * after a restart or expiry the download just builds the report again. Process memory only -
 * nothing is stored.
 */
const rememberedReports = new BoundedCache<ReportZip>({
	maxEntries: MAX_REMEMBERED_REPORTS,
	ttlMs: RULESET_RUN_MAX_AGE_MS
});

export function generateReportKey(downloadUrl: string, accountInfo: { name: string } | undefined) {
	return `${downloadUrl}|${accountInfo ? accountInfo.name : ''}`;
}

/** The report a download URL's created page built, if it hasn't expired. */
export function rememberedReportZip(
	downloadUrl: string,
	accountInfo: { name: string } | undefined
): ReportZip | undefined {
	const reportKey = generateReportKey(downloadUrl, accountInfo);
	return rememberedReports.get(reportKey);
}

/** Keep a built report for its download URL to serve - see rememberedReports. */
export function rememberReportZip(
	downloadUrl: string,
	accountInfo: { name: string } | undefined,
	report: ReportZip
): void {
	const reportKey = generateReportKey(downloadUrl, accountInfo);

	rememberedReports.set(reportKey, report);
}
