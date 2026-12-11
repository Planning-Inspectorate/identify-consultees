import type { PrismaClient } from '../client/client.ts';
import { Prisma } from '../client/client.ts';
import { withDeadlockRetry } from './db-retry.ts';
import type { Geometry } from './wkt.ts';
import { geometryToWkt, wktToGeometry } from './wkt.ts';

/**
 * The ruleset's distance and bordering checks (apps/function-python) run against simplified
 * geometries (Douglas-Peucker, this tolerance), which the loader below stores alongside the
 * original: every point of a simplified shape is within this distance of the original, at a
 * fraction of the points to compare - a 2,536-point site boundary drops to 66. Original geometries
 * are kept for the map. Must match the migration that backfilled consultee_area.geometrySimplified.
 */
export const SIMPLIFY_TOLERANCE_METRES = 10;

/** A consultee area's fields, as the reference data export gives them - see schema.prisma. */
export interface ConsulteeAreaProperties {
	/** The export's own id. */
	sourceId?: string | null;
	/** The category the rulesets match. */
	consulteeCategory?: string | null;
	/** The export's broad group: Health, Local Authorities, Transport... */
	consulteeGroup?: string | null;
	/** What kind of consultee within its category: a port's Statutory/NonStatutory, a railway's Active/Inactive... */
	consulteeSubcategory?: string | null;
	/** What consulteeSubcategory means. */
	consulteeSubcategoryDescription?: string | null;
	/** Which version of the area this is - 1 if the export doesn't say. */
	currentVersion?: number;
	/** The dates, YYYY-MM-DD, it applies from and until (null while current). */
	validFrom?: string | null;
	validTo?: string | null;
	consultee?: string | null;
	region?: string | null;
	metadata?: Record<string, unknown>;
}

export interface ConsulteeAreaFeature {
	id: string;
	type: 'Feature';
	geometry: Geometry;
	properties: ConsulteeAreaProperties;
}

export interface ConsulteeAreaFeatureCollection {
	type: 'FeatureCollection';
	features: ConsulteeAreaFeature[];
}

export interface ConsulteeAreaMatch {
	feature: ConsulteeAreaFeature;
	distanceMetres: number;
}

/** A consultee area without its geometry - for listings that never draw it. */
export interface ConsulteeAreaSummary {
	id: string;
	properties: ConsulteeAreaProperties;
}

interface ConsulteeAreaSummaryRow {
	id: string;
	geometryType: string;
	sourceId: string | null;
	consulteeCategory: string | null;
	consulteeGroup: string | null;
	consulteeSubcategory: string | null;
	consulteeSubcategoryDescription: string | null;
	consultee: string | null;
	region: string | null;
	metadata: string;
}

interface ConsulteeAreaRow extends ConsulteeAreaSummaryRow {
	geometryWkt: string;
}

function rowToSummary(row: ConsulteeAreaSummaryRow): ConsulteeAreaSummary {
	return {
		id: row.id,
		properties: {
			sourceId: row.sourceId,
			consulteeCategory: row.consulteeCategory,
			consulteeGroup: row.consulteeGroup,
			consulteeSubcategory: row.consulteeSubcategory,
			consulteeSubcategoryDescription: row.consulteeSubcategoryDescription,
			consultee: row.consultee,
			region: row.region,
			metadata: JSON.parse(row.metadata)
		}
	};
}

function rowToFeature(row: ConsulteeAreaRow): ConsulteeAreaFeature {
	return { ...rowToSummary(row), type: 'Feature', geometry: wktToGeometry(row.geometryWkt) };
}

export interface LoadOptions {
	/**
	 * Rows per round trip. Default is tuned for typical consultee area geometries; pass a smaller
	 * value for unusually large/complex geometries (e.g. detailed national rail/road networks),
	 * since the whole batch travels as a single JSON parameter.
	 */
	batchSize?: number;
	onProgress?: (loaded: number, total: number) => void;
	/** Which table to load into - a quarter's (see consulteeAreaTable), or by default the dataset in use. */
	table?: string;
}

const DEFAULT_LOAD_BATCH_SIZE = 200;

/**
 * The consultee areas are kept a quarter at a time, a table each (consultee_area_2026Q4), and
 * `consultee_area` is a synonym for the dataset in use - see the 20261022090000 migration. Every
 * query that doesn't name a quarter goes through the synonym.
 */
export const CONSULTEE_AREA = 'consultee_area';

const QUARTER = /^\d{4}Q[1-4]$/;

/** Whether `quarter` names one as the tables do: 2026Q4. */
function isQuarter(quarter: unknown): quarter is string {
	return typeof quarter === 'string' && QUARTER.test(quarter);
}

/** A quarter's consultee area table: 2026Q4 -> consultee_area_2026Q4. */
export function consulteeAreaTable(quarter: string): string {
	if (!isQuarter(quarter)) {
		throw new Error(`"${quarter}" isn't a quarter - write it as in 2026Q4`);
	}
	return `${CONSULTEE_AREA}_${quarter}`;
}

/**
 * A table name as raw SQL - only the synonym or a quarter's table, so nothing else can reach a
 * query's text.
 */
export function tableSql(table: string): Prisma.Sql {
	if (
		table !== CONSULTEE_AREA &&
		!(table.startsWith(`${CONSULTEE_AREA}_`) && isQuarter(table.slice(CONSULTEE_AREA.length + 1)))
	) {
		throw new Error(`${table} isn't a consultee area table`);
	}
	return Prisma.raw(table);
}

/** The quarter of the dataset in use - the table the consultee_area synonym points at. */
export async function datasetInUse(dbClient: PrismaClient): Promise<string> {
	const [synonym] = await withDeadlockRetry(
		() => dbClient.$queryRaw<{ baseObjectName: string }[]>`
			SELECT base_object_name AS baseObjectName FROM sys.synonyms WHERE name = ${CONSULTEE_AREA}
		`
	);
	const quarter = /consultee_area_(\d{4}Q[1-4])\]?$/.exec(synonym?.baseObjectName ?? '')?.[1];
	if (!quarter) {
		throw new Error(`The ${CONSULTEE_AREA} synonym doesn't point at a quarter's table`);
	}
	return quarter;
}

/**
 * A cheap fingerprint of everything a case's maps are drawn from, in one small round trip: when
 * the case was last changed, the newest reference-data load, the newest case boundary change and
 * how many boundaries there are - a delete moves no max - and which quarterly table the
 * consultee_area synonym points at. `caseUpdated` is null when no such case exists - it doubles
 * as an existence check. Repeat reads of the same watermark mean the data a map is drawn from
 * hasn't changed, so work whose output depends only on it can be reused.
 */
export interface DataWatermark {
	caseUpdated: Date | null;
	watermark: string;
}

export async function dataWatermark(dbClient: PrismaClient, caseId: string): Promise<DataWatermark> {
	const [row] = await withDeadlockRetry(
		() => dbClient.$queryRaw<{ caseUpdated: Date | null; watermark: string }[]>`
			SELECT
				(SELECT lastUpdated FROM case_boundary WHERE id = CAST(${caseId} AS UNIQUEIDENTIFIER)) AS caseUpdated,
				COALESCE(CONVERT(nvarchar(33), (SELECT MAX(loadedAt) FROM reference_data_load), 126), 'none')
					+ '|' + COALESCE(CONVERT(nvarchar(33), (SELECT MAX(lastUpdated) FROM case_boundary), 126), 'none')
					+ ':' + CONVERT(nvarchar, (SELECT COUNT(*) FROM case_boundary))
					+ '|' + COALESCE((SELECT base_object_name FROM sys.synonyms WHERE name = ${CONSULTEE_AREA}), 'none')
					AS watermark
		`
	);
	return { caseUpdated: row?.caseUpdated ?? null, watermark: row?.watermark ?? 'none|none|none' };
}

/** A quarter's consultee areas, as listDatasets gives them. */
export interface ConsulteeAreaDataset {
	quarter: string;
	rows: number;
}

/** Every quarter's consultee area table, newest first, with its rows. */
export async function listDatasets(dbClient: PrismaClient): Promise<ConsulteeAreaDataset[]> {
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<{ name: string; rows: bigint | number }[]>`
			SELECT t.name, SUM(p.rows) AS rows
			FROM sys.tables t
			JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1)
			WHERE t.name LIKE 'consultee[_]area[_][0-9][0-9][0-9][0-9]Q[1-4]'
			GROUP BY t.name
		`
	);
	return rows
		.map((row) => ({ quarter: row.name.slice(CONSULTEE_AREA.length + 1), rows: Number(row.rows) }))
		.sort((a, b) => b.quarter.localeCompare(a.quarter));
}

/**
 * Upsert (by id) every feature in `featureCollection` into consultee_area - the dataset in use, or
 * `options.table` - `batchSize` rows per
 * round trip via `OPENJSON` rather than one round trip per row - the difference between a load
 * that takes seconds and one that takes tens of minutes once this holds a real, large dataset.
 * Safe to re-run over data that's already there.
 */
export async function loadConsulteeAreas(
	dbClient: PrismaClient,
	featureCollection: ConsulteeAreaFeatureCollection,
	options: LoadOptions = {}
): Promise<number> {
	const { batchSize = DEFAULT_LOAD_BATCH_SIZE, onProgress, table = CONSULTEE_AREA } = options;
	const features = featureCollection.features;
	const target = tableSql(table);

	for (let i = 0; i < features.length; i += batchSize) {
		// MERGE can't join against a source with duplicate keys within one statement - real source
		// data can genuinely contain exact-duplicate rows (the same id computed twice); keep the
		// last occurrence, matching what a sequential per-row load would do (each write overwrites
		// the last)
		const batch = [...new Map(features.slice(i, i + batchSize).map((feature) => [feature.id, feature])).values()];
		const batchJson = JSON.stringify(
			batch.map((feature) => ({
				id: feature.id,
				geometryType: feature.geometry.type,
				wkt: geometryToWkt(feature.geometry),
				consulteeCategory: feature.properties.consulteeCategory ?? null,
				consultee: feature.properties.consultee ?? null,
				region: feature.properties.region ?? null,
				sourceId: feature.properties.sourceId ?? null,
				consulteeGroup: feature.properties.consulteeGroup ?? null,
				consulteeSubcategory: feature.properties.consulteeSubcategory ?? null,
				consulteeSubcategoryDescription: feature.properties.consulteeSubcategoryDescription ?? null,
				currentVersion: feature.properties.currentVersion ?? 1,
				validFrom: feature.properties.validFrom ?? null,
				validTo: feature.properties.validTo ?? null,
				// pre-stringified rather than nested JSON - OPENJSON's WITH clause extracts a
				// declared NVARCHAR column as a scalar string, not a nested object
				metadata: JSON.stringify(feature.properties.metadata ?? {})
			}))
		);

		await dbClient.$executeRaw`
			MERGE INTO ${target} AS target
			USING (
				SELECT parsed.*, simplified.geometrySimplified,
					-- a point on the area, as the 20261112090000 migration backfilled: PointOnSurface
					-- is geometry-only, so to geometry and back
					geography::STGeomFromWKB(
						geometry::STGeomFromWKB(simplified.geometrySimplified.STAsBinary(), 4326)
							.MakeValid().STPointOnSurface().STAsBinary(),
						4326
					) AS representativePoint
				FROM (
					SELECT
						id,
						geometryType,
						-- .MakeValid() is a no-op for already-valid geometry, and repairs minor
						-- self-intersections real-world boundary simplification introduces
						geography::STGeomFromText(wkt, 4326).MakeValid() AS geometry,
						consulteeCategory,
						consultee,
						region,
						sourceId,
						consulteeGroup,
						consulteeSubcategory,
						consulteeSubcategoryDescription,
						currentVersion,
						validFrom,
						validTo,
						metadata
					FROM OPENJSON(${batchJson})
					WITH (
						id UNIQUEIDENTIFIER '$.id',
						geometryType NVARCHAR(50) '$.geometryType',
						-- NVARCHAR(MAX) here (not JSON_VALUE, which silently returns NULL past 4000
						-- characters) - real geometry WKT routinely exceeds that
						wkt NVARCHAR(MAX) '$.wkt',
						consulteeCategory NVARCHAR(200) '$.consulteeCategory',
						consultee NVARCHAR(200) '$.consultee',
						region NVARCHAR(100) '$.region',
						sourceId NVARCHAR(200) '$.sourceId',
						consulteeGroup NVARCHAR(100) '$.consulteeGroup',
						consulteeSubcategory NVARCHAR(200) '$.consulteeSubcategory',
						consulteeSubcategoryDescription NVARCHAR(500) '$.consulteeSubcategoryDescription',
						currentVersion INT '$.currentVersion',
						validFrom DATE '$.validFrom',
						validTo DATE '$.validTo',
						metadata NVARCHAR(MAX) '$.metadata'
					)
				) AS parsed
				CROSS APPLY (
					SELECT parsed.geometry.Reduce(${SIMPLIFY_TOLERANCE_METRES}).MakeValid() AS geometrySimplified
				) AS simplified
			) AS source
			ON target.id = source.id
			WHEN MATCHED THEN UPDATE SET
				geometryType = source.geometryType,
				geometry = source.geometry,
				geometrySimplified = source.geometrySimplified,
				representativePoint = source.representativePoint,
				consulteeCategory = source.consulteeCategory,
				consultee = source.consultee,
				region = source.region,
				sourceId = source.sourceId,
				consulteeGroup = source.consulteeGroup,
				consulteeSubcategory = source.consulteeSubcategory,
				consulteeSubcategoryDescription = source.consulteeSubcategoryDescription,
				currentVersion = source.currentVersion,
				validFrom = source.validFrom,
				validTo = source.validTo,
				metadata = source.metadata,
				lastUpdated = SYSUTCDATETIME()
			WHEN NOT MATCHED THEN INSERT (
				id, geometryType, geometry, geometrySimplified, representativePoint, sourceId, consulteeCategory,
				consulteeGroup, consulteeSubcategory, consulteeSubcategoryDescription, currentVersion, validFrom, validTo,
				consultee, region, metadata
			) VALUES (
				source.id, source.geometryType, source.geometry, source.geometrySimplified, source.representativePoint,
				source.sourceId,
				source.consulteeCategory, source.consulteeGroup, source.consulteeSubcategory,
				source.consulteeSubcategoryDescription, source.currentVersion, source.validFrom, source.validTo,
				source.consultee, source.region, source.metadata
			);
		`;

		onProgress?.(Math.min(i + batchSize, features.length), features.length);
	}
	return features.length;
}

// a plain, developer-controlled (never user input) column list - safe to inline as raw SQL via
// Prisma.raw() below, which is Prisma's documented escape hatch for trusted, non-parameter SQL text
const summaryColumnList = `
	id, geometryType, sourceId, consulteeCategory, consulteeGroup, consulteeSubcategory,
	consulteeSubcategoryDescription, consultee, region, metadata
`;
const selectColumns = Prisma.raw(`${summaryColumnList}, geometry.STAsText() AS geometryWkt`);

/**
 * Look up a single consultee area by id. Returns `null` rather than throwing when the id is
 * well-formed but doesn't match any row - a genuine "not found", not an error.
 */
export async function getConsulteeAreaById(dbClient: PrismaClient, id: string): Promise<ConsulteeAreaFeature | null> {
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<ConsulteeAreaRow[]>`
			SELECT ${selectColumns} FROM consultee_area WHERE id = CAST(${id} AS UNIQUEIDENTIFIER)
		`
	);
	return rows[0] ? rowToFeature(rows[0]) : null;
}

export interface ListOptions {
	limit?: number;
	offset?: number;
}

/**
 * Read back stored consultee areas, optionally paginated. With no `limit`, fetches everything -
 * fine while the table is small; pass `limit`/`offset` once it's large enough that this stops
 * being reasonable.
 */
export async function listConsulteeAreas(
	dbClient: PrismaClient,
	options: ListOptions = {}
): Promise<ConsulteeAreaFeatureCollection> {
	const { limit, offset = 0 } = options;

	const rows = await withDeadlockRetry(() =>
		limit === undefined
			? dbClient.$queryRaw<ConsulteeAreaRow[]>`SELECT ${selectColumns} FROM consultee_area`
			: dbClient.$queryRaw<ConsulteeAreaRow[]>`
					SELECT ${selectColumns} FROM consultee_area
					-- SQL Server requires ORDER BY for OFFSET/FETCH; the primary key gives a stable
					-- order without needing a table-specific column
					ORDER BY id OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY
				`
	);

	return { type: 'FeatureCollection', features: rows.map(rowToFeature) };
}

// SQL Server caps a single statement at 2,100 parameters
const GEOMETRY_LOOKUP_BATCH_SIZE = 1000;

/** Douglas-Peucker tolerance for geometry that's only drawn, never measured - see getConsulteeAreaDisplayGeometries. */
export const DISPLAY_SIMPLIFY_TOLERANCE_METRES = 25;

/**
 * Larger areas are drawn coarser: tolerance is the area's width (the square root of its area)
 * divided by this, or DISPLAY_SIMPLIFY_TOLERANCE_METRES if that's larger. A parish stays at 25m; a
 * 3,000km² county is simplified to ~270m, which can't be seen at the zoom it fills the map at.
 */
export const DISPLAY_SIMPLIFY_WIDTH_RATIO = 200;

/**
 * `geometry` grown by `metres`, for drawing - e.g. a site's search area. Simplified first and
 * built to display tolerance: a detailed 180km route would otherwise take seconds to buffer by
 * kilometres, into an outline with far more points than any map needs.
 */
export async function bufferGeometryForDisplay(
	dbClient: PrismaClient,
	geometry: Geometry,
	metres: number
): Promise<Geometry> {
	const [row] = await withDeadlockRetry(
		() => dbClient.$queryRaw<{ wkt: string }[]>`
			SELECT geography::STGeomFromText(${geometryToWkt(geometry)}, 4326)
				.Reduce(${DISPLAY_SIMPLIFY_TOLERANCE_METRES})
				.BufferWithTolerance(${metres}, ${DISPLAY_SIMPLIFY_TOLERANCE_METRES}, 0)
				.STAsText() AS wkt
		`
	);
	return wktToGeometry(row.wkt);
}

/**
 * Whole geometry of specific consultee areas for drawing around a site, for those that touch
 * `window` - simplified more the larger they are (see DISPLAY_SIMPLIFY_WIDTH_RATIO). Regional
 * areas - counties, police forces, health boards - are detailed, coastline and all: at a flat 25m,
 * the areas within 20km of Norwich to Tilbury come to ~3.8MB; simplified by size, ~1.5MB.
 * Display only - never measure distances on these. Ids with no matching row, or not touching
 * `window`, are absent. With no `window`, every one found is - as for identified consultees, which a
 * bordering authority rule can find beyond the search area, and ones added by hand from anywhere.
 */
export async function getConsulteeAreaDisplayGeometries(
	dbClient: PrismaClient,
	ids: string[],
	window?: Geometry
): Promise<Map<string, Geometry>> {
	const touchesWindow = window
		? Prisma.sql`AND geometrySimplified.STIntersects(geography::STGeomFromText(${geometryToWkt(window)}, 4326)) = 1`
		: Prisma.empty;
	const geometries = new Map<string, Geometry>();
	for (let i = 0; i < ids.length; i += GEOMETRY_LOOKUP_BATCH_SIZE) {
		const batch = ids.slice(i, i + GEOMETRY_LOOKUP_BATCH_SIZE);
		const rows = await withDeadlockRetry(
			() => dbClient.$queryRaw<{ id: string; geometryWkt: string }[]>`
				SELECT id, geometrySimplified.Reduce(tolerance.metres).STAsText() AS geometryWkt
				FROM consultee_area
				CROSS APPLY (
					SELECT CASE
						WHEN SQRT(geometrySimplified.STArea()) / ${DISPLAY_SIMPLIFY_WIDTH_RATIO} > ${DISPLAY_SIMPLIFY_TOLERANCE_METRES}
							THEN SQRT(geometrySimplified.STArea()) / ${DISPLAY_SIMPLIFY_WIDTH_RATIO}
						ELSE ${DISPLAY_SIMPLIFY_TOLERANCE_METRES}
					END AS metres
				) AS tolerance
				WHERE id IN (${Prisma.join(batch)})
					${touchesWindow}
			`
		);
		for (const row of rows) {
			geometries.set(row.id, wktToGeometry(row.geometryWkt));
		}
	}
	return geometries;
}

/** A consultee found by its name - see findConsulteeAreasByName. */
export interface NamedConsulteeArea {
	/** Lowercase, as the Python function and the report's URLs give consultee_area ids. */
	id: string;
	/** As the reference data spells it. */
	consultee: string;
	/**
	 * Approximate: from the site to the area's representativePoint (its envelope centre if it has
	 * none), not to its nearest edge - quick, but off by up to the area's own size. A list of names
	 * is ordered by it and shows it as "about"; nothing is decided by it.
	 */
	distanceMetres: number;
	/** Its region, to tell apart areas that share a name. */
	region: string | null;
}

/** The SQL for an area's approximate distance from `@site` - see NamedConsulteeArea.distanceMetres. */
const APPROXIMATE_DISTANCE = Prisma.raw(
	'ISNULL(representativePoint, geometrySimplified.EnvelopeCenter()).STDistance(@site)'
);

// a name more areas share than this is listed only this far - Middleton, the most shared parish
// name, has 12
const MAX_NAMED_AREAS = 50;

// the name lookups below compare consultee bare - no LOWER() on either side. Every environment's
// database runs the case-insensitive SQL_Latin1_General_CP1_CI_AS collation (infrastructure/
// database.tf), so =, LIKE and IN match regardless of case already, and a bare column can seek
// the (consulteeCategory, consultee) index an expression never could

/**
 * The consultee_area rows in `category` called `name` - case aside, as names are compared when
 * consultees are added by hand - nearest `site` first: the check that a name typed on the Add a
 * consultee page is a real consultee, and which. Several parishes share a name (575 names, 12
 * Middletons), so it's every one, not just the nearest - none when there's none.
 */
export async function findConsulteeAreasByName(
	dbClient: PrismaClient,
	category: string,
	name: string,
	site: Geometry
): Promise<NamedConsulteeArea[]> {
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<{ id: string; consultee: string; distanceMetres: number; region: string | null }[]>`
			DECLARE @site geography = geography::STGeomFromText(${geometryToWkt(site)}, 4326);
			SELECT TOP (${MAX_NAMED_AREAS}) id, consultee, region, ${APPROXIMATE_DISTANCE} AS distanceMetres
			FROM consultee_area
			WHERE consulteeCategory = ${category}
				AND consultee = ${name}
			ORDER BY distanceMetres, id
		`
	);
	return rows.map((row) => ({
		id: row.id.toLowerCase(),
		consultee: row.consultee,
		distanceMetres: row.distanceMetres,
		region: row.region
	}));
}

// the Add a consultee page suggests this many as a name is typed - every one of the most shared
// name (Middleton, 12) and the nearest of the names that start with what's typed
const MAX_SUGGESTED_AREAS = 30;

/** `text` matched literally by LIKE, its wildcards escaped with "!" (see ESCAPE below). */
function likeLiteral(text: string): string {
	return text.replace(/[!%_[]/g, '!$&');
}

/**
 * The consultee_area rows in `category` whose names start with `typed` - case aside - for the Add a
 * consultee page to suggest as a name is typed, anywhere in the reference data: those called exactly
 * that first (every Newton, for "Newton"), then the rest, each nearest `site` first.
 *
 * Their distances are approximate (NamedConsulteeArea.distanceMetres), so none is measured exactly:
 * measuring every match exactly took 1.5s for "New" (128 parishes) on the largest site.
 */
export async function findConsulteeAreasByNameStart(
	dbClient: PrismaClient,
	category: string,
	typed: string,
	site: Geometry
): Promise<NamedConsulteeArea[]> {
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<{ id: string; consultee: string; distanceMetres: number; region: string | null }[]>`
			DECLARE @site geography = geography::STGeomFromText(${geometryToWkt(site)}, 4326);
			SELECT TOP (${MAX_SUGGESTED_AREAS}) id, consultee, region, ${APPROXIMATE_DISTANCE} AS distanceMetres
			FROM consultee_area
			WHERE consulteeCategory = ${category}
				AND consultee LIKE ${`${likeLiteral(typed)}%`} ESCAPE '!'
			ORDER BY CASE WHEN consultee = ${typed} THEN 0 ELSE 1 END, distanceMetres, id
		`
	);
	return rows.map((row) => ({
		id: row.id.toLowerCase(),
		consultee: row.consultee,
		distanceMetres: row.distanceMetres,
		region: row.region
	}));
}

const AREA_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The number of consultee_area rows in `category` excluding those with IDs in `existingIds`.
 * Filters out any IDs that are not valid UUIDs.
 */
export async function countConsulteeAreasExcluding(
	dbClient: PrismaClient,
	category: string,
	existingIds: string[]
): Promise<number> {
	const batchJson = JSON.stringify(existingIds.filter((id) => AREA_ID.test(id)).map((id) => ({ id })));

	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<{ count: number }[]>`
			WITH existing AS (
				SELECT * FROM OPENJSON(${batchJson}) WITH (id UNIQUEIDENTIFIER)
			)
			SELECT COUNT(*) AS count
			FROM consultee_area AS area
			WHERE area.consulteeCategory = ${category}
				AND NOT EXISTS (
					SELECT 1
					FROM existing AS excluded
					WHERE excluded.id = area.id
				)
		`
	);
	return Number(rows[0].count);
}

// names asked about at a time - well inside SQL Server's 2,100 parameters to a query
const SHARED_NAME_BATCH_SIZE = 500;

/**
 * Which of `names` more than one consultee in `category` has in the reference data - lowercased,
 * as names are compared. A list that shows only one Newton still names which Newton it is.
 */
export async function sharedConsulteeNames(
	dbClient: PrismaClient,
	category: string,
	names: readonly string[]
): Promise<Set<string>> {
	const wanted = [...new Set(names.map((name) => name.trim().toLowerCase()))];
	const shared = new Set<string>();
	for (let i = 0; i < wanted.length; i += SHARED_NAME_BATCH_SIZE) {
		const batch = wanted.slice(i, i + SHARED_NAME_BATCH_SIZE);
		const rows = await withDeadlockRetry(
			() => dbClient.$queryRaw<{ name: string }[]>`
				SELECT LOWER(consultee) AS name
				FROM consultee_area
				WHERE consulteeCategory = ${category}
					AND consultee IN (${Prisma.join(batch)})
				GROUP BY consultee
				HAVING COUNT(*) > 1
			`
		);
		for (const row of rows) {
			shared.add(row.name);
		}
	}
	return shared;
}

/** What tells a consultee from others of its name - see consulteeAreaDetails. */
export interface ConsulteeAreaDetail {
	region: string | null;
	subcategory: string | null;
	/** The source data's own attributes, as JSON. */
	metadata: string;
	/** For a parish, the council area it's in - its district, or its unitary authority. */
	authority: string | null;
}

// the categories whose areas lie within a council area - named for it when they share a name
const WITHIN_A_COUNCIL_AREA = ['Parish, town and community councils'];

/**
 * Each consultee's details, by lowercase id, to tell apart consultees that share a name: its
 * region, subcategory and metadata, and - for a parish - the council area it's in: the district or
 * unitary authority its middle falls in (or else any it overlaps), as the parish's own data doesn't
 * say. Ids with no row, or that aren't ids, are absent.
 */
export async function consulteeAreaDetails(
	dbClient: PrismaClient,
	ids: string[]
): Promise<Map<string, ConsulteeAreaDetail>> {
	const details = new Map<string, ConsulteeAreaDetail>();
	// an id that isn't one - from a crafted link, or a placeholder - has no row, so isn't looked up
	const areaIds = ids.filter((id) => AREA_ID.test(id));
	for (let i = 0; i < areaIds.length; i += GEOMETRY_LOOKUP_BATCH_SIZE) {
		const batch = areaIds.slice(i, i + GEOMETRY_LOOKUP_BATCH_SIZE);
		const rows = await withDeadlockRetry(
			() => dbClient.$queryRaw<
				{
					id: string;
					region: string | null;
					subcategory: string | null;
					metadata: string;
					authority: string | null;
				}[]
			>`
				SELECT a.id, a.region, a.consulteeSubcategory AS subcategory, a.metadata, council.consultee AS authority
				FROM consultee_area a
				OUTER APPLY (
					SELECT TOP 1 c.consultee
					FROM consultee_area c WITH (INDEX(consultee_area_geometry_simplified_sidx))
					WHERE a.consulteeCategory IN (${Prisma.join(WITHIN_A_COUNCIL_AREA)})
						AND c.consulteeCategory IN ('District councils (lower-tier authorities)', 'Unitary authorities')
						AND c.geometrySimplified.STIntersects(a.geometrySimplified) = 1
					ORDER BY
						CASE WHEN c.geometrySimplified.STIntersects(a.geometrySimplified.EnvelopeCenter()) = 1 THEN 0 ELSE 1 END,
						CASE c.consulteeCategory WHEN 'District councils (lower-tier authorities)' THEN 0 ELSE 1 END
				) AS council
				WHERE a.id IN (${Prisma.join(batch)})
			`
		);
		for (const { id, ...detail } of rows) {
			details.set(id.toLowerCase(), detail);
		}
	}
	return details;
}
