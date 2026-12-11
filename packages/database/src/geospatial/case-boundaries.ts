import type { PrismaClient } from '../client/client.ts';
import { Prisma } from '../client/client.ts';
import {
	DISPLAY_SIMPLIFY_TOLERANCE_METRES,
	DISPLAY_SIMPLIFY_WIDTH_RATIO,
	SIMPLIFY_TOLERANCE_METRES
} from './consultee-areas.ts';
import { withDeadlockRetry } from './db-retry.ts';
import type { Geometry } from './wkt.ts';
import { geometryToWkt, wktToGeometry } from './wkt.ts';

export interface CaseBoundaryProperties {
	caseReference: string;
	caseName: string;
	fileName?: string | null;
	receivedDate?: Date | null;
	/** The case's stage (Pre-Examination) - a CBOS import sets it each time; the column's name is older. */
	acceptance?: string | null;
	metadata?: Record<string, unknown>;
}

export interface CaseBoundaryFeature {
	id: string;
	type: 'Feature';
	/**
	 * The boundary's own geometry - or, past the point count a map would draw it whole with, its
	 * simplified one (see getCaseBoundaryById): everything that draws or measures it uses the
	 * simplified one by then anyway.
	 */
	geometry: Geometry;
	/**
	 * The boundary as stored simplified (`geometrySimplified`, to within 10m) - what a ruleset run
	 * screens and the map's search area grows. Only getCaseBoundaryById reads it: the largest real
	 * boundary has over 100,000 points, and 4,817 simplified.
	 */
	simplifiedGeometry?: Geometry;
	properties: CaseBoundaryProperties;
}

export interface CaseBoundaryFeatureCollection {
	type: 'FeatureCollection';
	features: CaseBoundaryFeature[];
}

interface CaseBoundaryRow {
	id: string;
	geometryType: string;
	caseReference: string;
	caseName: string;
	fileName: string | null;
	receivedDate: Date | null;
	acceptance: string | null;
	metadata: string;
	geometryWkt: string;
	simplifiedGeometryWkt?: string;
}

function rowToFeature(row: CaseBoundaryRow): CaseBoundaryFeature {
	return {
		id: row.id,
		type: 'Feature',
		geometry: wktToGeometry(row.geometryWkt),
		...(row.simplifiedGeometryWkt ? { simplifiedGeometry: wktToGeometry(row.simplifiedGeometryWkt) } : {}),
		properties: {
			caseReference: row.caseReference,
			caseName: row.caseName,
			fileName: row.fileName,
			receivedDate: row.receivedDate,
			acceptance: row.acceptance,
			metadata: JSON.parse(row.metadata)
		}
	};
}

export interface LoadOptions {
	/** Rows per round trip - see the equivalent option on loadConsulteeAreas for why this exists. */
	batchSize?: number;
	/** The most points one boundary may carry before it is refused - MAX_CASE_BOUNDARY_POINTS. */
	boundaryPointLimit?: number;
	onProgress?: (loaded: number, total: number) => void;
}

const DEFAULT_LOAD_BATCH_SIZE = 200;

/**
 * The most points one boundary may carry - several times the largest real case (over 100,000).
 * Past it the WKT SQL Server must parse and simplify for one MERGE is an unreasonable amount of
 * work, and no display path could draw it anyway; the file is refused, which a caller like the
 * CBOS import reports and skips like any other unreadable file.
 */
export const MAX_CASE_BOUNDARY_POINTS = 500_000;

function boundaryPointCount(geometry: Geometry): number {
	if (geometry.type === 'GeometryCollection') {
		return geometry.geometries.reduce((total, part) => total + boundaryPointCount(part), 0);
	}
	// a position is an array of numbers; anything else, an array of positions or of their arrays
	const count = (value: unknown): number =>
		Array.isArray(value) && typeof value[0] !== 'number'
			? value.reduce<number>((total, part) => total + count(part), 0)
			: 1;
	return count((geometry as { coordinates: unknown }).coordinates);
}

/**
 * Upsert (by id) every feature in `featureCollection` into case_boundary, `batchSize` rows per
 * round trip via `OPENJSON` rather than one round trip per row - see loadConsulteeAreas for the
 * same technique and why it matters once this holds a real, large dataset. Safe to re-run over
 * data that's already there.
 */
export async function loadCaseBoundaries(
	dbClient: PrismaClient,
	featureCollection: CaseBoundaryFeatureCollection,
	options: LoadOptions = {}
): Promise<number> {
	const { batchSize = DEFAULT_LOAD_BATCH_SIZE, boundaryPointLimit = MAX_CASE_BOUNDARY_POINTS, onProgress } = options;
	const features = featureCollection.features;

	for (const feature of features) {
		if (boundaryPointCount(feature.geometry) > boundaryPointLimit) {
			throw new Error(`case boundary ${feature.id} carries more than ${boundaryPointLimit} points`);
		}
	}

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
				caseReference: feature.properties.caseReference,
				caseName: feature.properties.caseName,
				fileName: feature.properties.fileName ?? null,
				receivedDate: feature.properties.receivedDate ? feature.properties.receivedDate.toISOString() : null,
				acceptance: feature.properties.acceptance ?? null,
				// pre-stringified rather than nested JSON - OPENJSON's WITH clause extracts a
				// declared NVARCHAR column as a scalar string, not a nested object
				metadata: JSON.stringify(feature.properties.metadata ?? {})
			}))
		);

		await dbClient.$executeRaw`
			MERGE INTO case_boundary AS target
			USING (
				SELECT parsed.*, parsed.geometry.Reduce(${SIMPLIFY_TOLERANCE_METRES}).MakeValid() AS geometrySimplified
				FROM (
				SELECT
					id,
					geometryType,
					-- .MakeValid() is a no-op for already-valid geometry, and repairs minor
					-- self-intersections real-world boundary simplification introduces
					geography::STGeomFromText(wkt, 4326).MakeValid() AS geometry,
					caseReference,
					caseName,
					fileName,
					receivedDate,
					acceptance,
					metadata
				FROM OPENJSON(${batchJson})
				WITH (
					id UNIQUEIDENTIFIER '$.id',
					geometryType NVARCHAR(50) '$.geometryType',
					-- NVARCHAR(MAX) here (not JSON_VALUE, which silently returns NULL past 4000
					-- characters) - real geometry WKT routinely exceeds that
					wkt NVARCHAR(MAX) '$.wkt',
					caseReference NVARCHAR(50) '$.caseReference',
					caseName NVARCHAR(500) '$.caseName',
					fileName NVARCHAR(500) '$.fileName',
					receivedDate DATETIME2 '$.receivedDate',
					acceptance NVARCHAR(50) '$.acceptance',
					metadata NVARCHAR(MAX) '$.metadata'
				)
				) AS parsed
			) AS source
			ON target.id = source.id
			WHEN MATCHED THEN UPDATE SET
				geometryType = source.geometryType,
				geometry = source.geometry,
				geometrySimplified = source.geometrySimplified,
				caseReference = source.caseReference,
				caseName = source.caseName,
				fileName = source.fileName,
				receivedDate = source.receivedDate,
				acceptance = source.acceptance,
				metadata = source.metadata,
				lastUpdated = SYSUTCDATETIME()
			WHEN NOT MATCHED THEN INSERT (
				id, geometryType, geometry, geometrySimplified, caseReference, caseName, fileName,
				receivedDate, acceptance, metadata
			) VALUES (
				source.id, source.geometryType, source.geometry, source.geometrySimplified,
				source.caseReference, source.caseName, source.fileName, source.receivedDate,
				source.acceptance, source.metadata
			);
		`;

		onProgress?.(Math.min(i + batchSize, features.length), features.length);
	}
	return features.length;
}

// a plain, developer-controlled (never user input) column list - safe to inline as raw SQL via
// Prisma.raw() below, which is Prisma's documented escape hatch for trusted, non-parameter SQL text
const selectColumns = Prisma.raw(`
	id, geometryType, caseReference, caseName, fileName, receivedDate, acceptance, metadata,
	geometry.STAsText() AS geometryWkt
`);

export interface ListOptions {
	limit?: number;
	offset?: number;
}

/**
 * Read back stored case boundaries, optionally paginated. With no `limit`, fetches everything -
 * fine while the table is small; pass `limit`/`offset` once it's large enough that this stops
 * being reasonable.
 */
export async function listCaseBoundaries(
	dbClient: PrismaClient,
	options: ListOptions = {}
): Promise<CaseBoundaryFeatureCollection> {
	const { limit, offset = 0 } = options;

	const rows = await withDeadlockRetry(() =>
		limit === undefined
			? dbClient.$queryRaw<CaseBoundaryRow[]>`SELECT ${selectColumns} FROM case_boundary`
			: dbClient.$queryRaw<CaseBoundaryRow[]>`
					SELECT ${selectColumns} FROM case_boundary
					-- SQL Server requires ORDER BY for OFFSET/FETCH; the primary key gives a stable
					-- order without needing a table-specific column
					ORDER BY id OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY
				`
	);

	return { type: 'FeatureCollection', features: rows.map(rowToFeature) };
}

/**
 * The most points a boundary's own geometry is read back with. Past it the maps draw the simplified
 * geometry anyway (SITE_DISPLAY_MAX_POINTS in the app), the function screens the simplified outline
 * or a bounding box built from it, and nothing else uses the original - so serialising and parsing
 * megabytes of WKT only to throw it away isn't worth it. The largest real boundary has over 100,000
 * points; its WKT is several MB.
 */
const BOUNDARY_READ_MAX_POINTS = 50_000;

// as selectColumns, but geometryWkt is the simplified geometry's once the original is past
// BOUNDARY_READ_MAX_POINTS (or falls back to the original when there's no simplified copy, which
// can't happen while the column is NOT NULL - belt and braces)
const boundaryColumns = Prisma.raw(`
	id, geometryType, caseReference, caseName, fileName, receivedDate, acceptance, metadata,
	CASE WHEN geometry.STNumPoints() <= ${BOUNDARY_READ_MAX_POINTS} OR geometrySimplified IS NULL
		THEN geometry.STAsText() ELSE geometrySimplified.STAsText() END AS geometryWkt
`);

/**
 * Look up a single case boundary by id, with its simplified geometry. Returns `null` rather than
 * throwing when the id is well-formed but doesn't match any row - a genuine "not found", not an
 * error. Past BOUNDARY_READ_MAX_POINTS `geometry` holds the simplified boundary, which is what
 * every caller draws or screens anyway (and matches what the function screens a bounding box of -
 * see screenedSite in the app).
 */
export async function getCaseBoundaryById(dbClient: PrismaClient, id: string): Promise<CaseBoundaryFeature | null> {
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<CaseBoundaryRow[]>`
			SELECT ${boundaryColumns}, geometrySimplified.STAsText() AS simplifiedGeometryWkt
			FROM case_boundary WHERE id = CAST(${id} AS UNIQUEIDENTIFIER)
		`
	);
	return rows[0] ? rowToFeature(rows[0]) : null;
}

/**
 * The case boundaries `ids` names, keyed by their (lowercased) id - one round trip rather than a
 * getCaseBoundaryById per file, for the boundary page drawing every file the case holds. Each row
 * reads as getCaseBoundaryById reads it (the original's WKT only where a map could draw it whole).
 * Ids with no matching row are absent.
 */
export async function getCaseBoundariesByIds(
	dbClient: PrismaClient,
	ids: string[]
): Promise<Map<string, CaseBoundaryFeature>> {
	const features = new Map<string, CaseBoundaryFeature>();
	if (ids.length === 0) {
		return features;
	}
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<CaseBoundaryRow[]>`
			SELECT ${boundaryColumns}, geometrySimplified.STAsText() AS simplifiedGeometryWkt
			FROM case_boundary WHERE id IN (${Prisma.join(ids)})
		`
	);
	for (const row of rows) {
		features.set(row.id.toLowerCase(), rowToFeature(row));
	}
	return features;
}

/**
 * A case boundary without its geometry - for the (common) pages that only ever show a
 * reference/name/date and would otherwise pay for fetching and WKT-parsing a geometry that's
 * never used. Some real boundaries are large (complex multi-part polygons), so this isn't just a
 * theoretical saving on the app's highest-traffic pages (home page search, the ruleset picker).
 */
export interface CaseBoundarySummary {
	id: string;
	reference: string;
	caseName: string;
	receivedDate: Date | null;
	/** Project stage placeholder (e.g. Scoping / Acceptance) - no current data source populates it. */
	acceptance: string | null;
}

const summaryColumns = Prisma.raw('id, caseReference, caseName, receivedDate, acceptance');

function rowToSummary(row: {
	id: string;
	caseReference: string;
	caseName: string;
	receivedDate: Date | null;
	acceptance: string | null;
}): CaseBoundarySummary {
	return {
		id: row.id,
		reference: row.caseReference,
		caseName: row.caseName,
		receivedDate: row.receivedDate,
		acceptance: row.acceptance
	};
}

/**
 * Look up a single case boundary by id, without its geometry - see {@link CaseBoundarySummary}.
 * Returns `null` rather than throwing when the id is well-formed but doesn't match any row.
 */
export async function getCaseBoundarySummaryById(
	dbClient: PrismaClient,
	id: string
): Promise<CaseBoundarySummary | null> {
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<
			{ id: string; caseReference: string; caseName: string; receivedDate: Date | null; acceptance: string | null }[]
		>`
			SELECT ${summaryColumns} FROM case_boundary WHERE id = CAST(${id} AS UNIQUEIDENTIFIER)
		`
	);
	return rows[0] ? rowToSummary(rows[0]) : null;
}

/**
 * One shapefile held for a case: the same project (one caseReference) can have several boundary
 * submissions over time, each imported from its own file - see the comment in
 * seed/geojson-import.ts's toCaseBoundary. The shapefile picker lists these so the user can run
 * a different submission for the same project.
 */
export interface CaseBoundaryFile {
	id: string;
	fileName: string | null;
	receivedDate: Date | null;
}

/**
 * List every stored shapefile for one project - all case_boundary rows sharing `caseReference`,
 * most recently received first (NULL dates sort last under DESC). Each row's id is the caseId a
 * map/report page needs, so picking a file is just navigating to that id.
 */
export async function listCaseBoundaryFiles(
	dbClient: PrismaClient,
	caseReference: string
): Promise<CaseBoundaryFile[]> {
	return withDeadlockRetry(
		() => dbClient.$queryRaw<CaseBoundaryFile[]>`
			SELECT id, fileName, receivedDate
			FROM case_boundary
			WHERE caseReference = ${caseReference}
			ORDER BY receivedDate DESC, id
		`
	);
}

export interface SearchOptions {
	query?: string;
	limit?: number;
	offset?: number;
	sort?: SearchSort;
	direction?: SearchDirection;
}

export type SearchSort = 'name' | 'stage';
export type SearchDirection = 'ascending' | 'descending';

export interface SearchResult {
	features: CaseBoundarySummary[];
	total: number;
}

const STAGE_SORT_ORDER: string[] = [
	'Pre-Application',
	'Acceptance',
	'Pre-Examination',
	'Examination',
	'Recommendation',
	'Decision',
	'Post-Decision',
	'Withdrawn'
];

function generateCaseStatement(column: string, values: string[]) {
	return `CASE ${column} ${values.map((value, index) => `WHEN '${value}' THEN ${index + 1}`).join(' ')} ELSE ${values.length + 1} END`;
}

function searchOrder(sort: SearchSort = 'name', direction: SearchDirection = 'ascending') {
	const orderDirection = direction === 'descending' ? 'DESC' : 'ASC';

	switch (sort) {
		case 'stage': {
			const stageOrder = direction === 'descending' ? [...STAGE_SORT_ORDER].reverse() : [...STAGE_SORT_ORDER];

			return Prisma.raw(`${generateCaseStatement('acceptance', stageOrder)} ASC, caseName ASC, caseReference ASC`);
		}
		case 'name':
			return Prisma.raw(`caseName ${orderDirection}, caseReference ASC`);
		default:
			throw new Error(`Unsupported sort option: ${sort}`);
	}
}

/**
 * Search cases by name/reference (case-insensitive substring match), paginated - one result per
 * case. A case can have several boundary submissions (rows sharing a caseReference); the result is
 * its most recent, in the same order the project page lists them (listCaseBoundaryFiles), and that
 * page shows the rest. A case matches if any of its submissions does, so a renamed case is still
 * found by its old name. Fetches the matching page and the total count of matching cases in a
 * single round trip via `COUNT(*) OVER()`, rather than a separate COUNT(*) query. Returns summaries, not full features
 * with geometry - see {@link CaseBoundarySummary} - since every current caller is a results list
 * that never renders a boundary's shape.
 *
 * A leading-wildcard LIKE can't use a plain index - fine while the table is small, but consider
 * a full-text index (or a proper search service) once it holds a large, real dataset.
 *
 * Name sorting is the default. Stage sorting uses the configured order, then case name
 * and reference as deterministic tie-breakers. Unknown stages follow the configured stages.
 */
export async function searchCaseBoundaries(dbClient: PrismaClient, options: SearchOptions = {}): Promise<SearchResult> {
	const { query, limit = 25, offset = 0, sort = 'name', direction = 'ascending' } = options;
	// what's typed is matched as it's typed - LIKE's own wildcards (% _ [) in it are escaped
	const likePattern = query?.trim() ? `%${query.trim().replace(/[\\%_[]/g, '\\$&')}%` : '%';

	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<
			{
				id: string;
				caseReference: string;
				caseName: string;
				receivedDate: Date | null;
				acceptance: string | null;
				totalCount: bigint;
			}[]
		>`
			WITH ranked AS (
				SELECT ${summaryColumns},
					ROW_NUMBER() OVER (PARTITION BY caseReference ORDER BY receivedDate DESC, id) AS newest
				FROM case_boundary
			)
			SELECT ${summaryColumns}, COUNT(*) OVER() AS totalCount
			FROM ranked
			WHERE newest = 1 AND caseReference IN (
				SELECT caseReference FROM case_boundary
				WHERE caseName LIKE ${likePattern} ESCAPE '\\' OR caseReference LIKE ${likePattern} ESCAPE '\\'
			)
			ORDER BY ${searchOrder(sort, direction)}
			OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY
		`
	);

	let total = rows[0] ? Number(rows[0].totalCount) : 0;

	// An out-of-range offset returns no rows, so the window count is lost with them. Count matches
	// directly so callers can still tell "no results" apart from "page beyond the last one".
	if (total === 0 && offset > 0) {
		const countRows = await withDeadlockRetry(
			() => dbClient.$queryRaw<{ total: bigint }[]>`
				SELECT COUNT(DISTINCT caseReference) AS total FROM case_boundary
				WHERE caseName LIKE ${likePattern} ESCAPE '\\' OR caseReference LIKE ${likePattern} ESCAPE '\\'
			`
		);
		// an aggregate SELECT always returns exactly one row, even when it counts zero matches
		total = Number(countRows[0].total);
	}

	return {
		features: rows.map(rowToSummary),
		total
	};
}

const CASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Count case references excluding those which belong to any of the specified case IDs.
 * Filters out any IDs that are not valid UUIDs.
 */
export async function countCaseReferencesExcluding(dbClient: PrismaClient, excludedCaseIds: string[]): Promise<number> {
	const batchJson = JSON.stringify(excludedCaseIds.filter((id) => CASE_ID.test(id)).map((id) => ({ id })));

	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<{ total: bigint }[]>`
			WITH existingIds AS (
				SELECT * FROM OPENJSON(${batchJson}) WITH (id UNIQUEIDENTIFIER)
			)
			SELECT COUNT(DISTINCT boundary.caseReference) AS total
			FROM case_boundary AS boundary
			WHERE NOT EXISTS (
				SELECT 1
				FROM case_boundary AS site
				WHERE site.id IN (SELECT [id] FROM existingIds)
					AND site.caseReference = boundary.caseReference
			)
		`
	);
	return Number(rows[0].total);
}

/**
 * Another case near a site - its newest shapefile - for the report's Nearby NSIPs: the other
 * Nationally Significant Infrastructure Projects a case's consultees may need to know about.
 */
export interface NearbyCase {
	/** The newest shapefile's case_boundary id, lowercase - as the maps give ids. */
	id: string;
	caseReference: string;
	caseName: string;
	fileName: string | null;
	receivedDate: Date | null;
	/** From the site's boundary to this case's - 0 where they touch or overlap. */
	distanceMetres: number;
}

// a bounding circle's radius in metres, from its angle - by the equatorial radius, the earth's
// largest, so the filter below errs towards measuring a case rather than dropping one in reach
const METRES_PER_DEGREE = (6_378_137 * Math.PI) / 180;

/**
 * The other cases within `radiusMetres` of case boundary `caseId`, nearest first: one per case -
 * its newest shapefile (as searchCaseBoundaries picks), so a case resubmitted several times is
 * listed, measured and drawn once - and never the site's own case, whichever of its shapefiles
 * `caseId` is. Empty when `caseId` matches no row.
 *
 * Measured between simplified boundaries (geometrySimplified - within 10m of the originals): some
 * boundaries hold over 100,000 points, and measuring between the originals takes minutes. Cases
 * whose bounding circles are further apart than the radius are left out before any measuring,
 * which keeps the largest site's search under a second.
 */
export async function findNearbyCases(
	dbClient: PrismaClient,
	caseId: string,
	radiusMetres: number
): Promise<NearbyCase[]> {
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<
			{
				id: string;
				caseReference: string;
				caseName: string;
				fileName: string | null;
				receivedDate: Date | null;
				distanceMetres: number;
			}[]
		>`
			WITH site AS (
				SELECT caseReference, geometrySimplified AS geometry,
					geometrySimplified.EnvelopeCenter() AS centre,
					geometrySimplified.EnvelopeAngle() * ${METRES_PER_DEGREE} AS reach
				FROM case_boundary WHERE id = CAST(${caseId} AS UNIQUEIDENTIFIER)
			),
			newest AS (
				SELECT id, caseReference, caseName, fileName, receivedDate, geometrySimplified AS geometry,
					ROW_NUMBER() OVER (PARTITION BY caseReference ORDER BY receivedDate DESC, id) AS rank
				FROM case_boundary
			)
			SELECT newest.id, newest.caseReference, newest.caseName, newest.fileName, newest.receivedDate,
				distance.metres AS distanceMetres
			FROM newest
			CROSS JOIN site
			CROSS APPLY (SELECT newest.geometry.STDistance(site.geometry) AS metres) AS distance
			WHERE newest.rank = 1
				AND newest.caseReference <> site.caseReference
				AND newest.geometry.EnvelopeCenter().STDistance(site.centre)
					- newest.geometry.EnvelopeAngle() * ${METRES_PER_DEGREE} - site.reach <= ${radiusMetres}
				AND distance.metres <= ${radiusMetres}
			ORDER BY distance.metres, newest.caseReference
		`
	);
	return rows.map((row) => ({
		id: row.id.toLowerCase(),
		caseReference: row.caseReference,
		caseName: row.caseName,
		fileName: row.fileName,
		receivedDate: row.receivedDate,
		distanceMetres: row.distanceMetres
	}));
}

/**
 * Every case other than `caseId`'s own, nearest first - each once, by its newest shapefile, as
 * findNearbyCases picks it, with its distance from the site. There is no radius: this is the
 * pool the Nearby NSIPs "Add a consultee" page suggests a typed name from, and a typed name is
 * matched against - an add can reach a case the radius search missed. Empty when `caseId`
 * matches no row.
 */
export async function findOtherCases(dbClient: PrismaClient, caseId: string): Promise<NearbyCase[]> {
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<
			{
				id: string;
				caseReference: string;
				caseName: string;
				fileName: string | null;
				receivedDate: Date | null;
				distanceMetres: number;
			}[]
		>`
			WITH site AS (
				SELECT caseReference, geometrySimplified AS geometry
				FROM case_boundary WHERE id = CAST(${caseId} AS UNIQUEIDENTIFIER)
			),
			newest AS (
				SELECT id, caseReference, caseName, fileName, receivedDate, geometrySimplified AS geometry,
					ROW_NUMBER() OVER (PARTITION BY caseReference ORDER BY receivedDate DESC, id) AS rank
				FROM case_boundary
			)
			SELECT newest.id, newest.caseReference, newest.caseName, newest.fileName, newest.receivedDate,
				distance.metres AS distanceMetres
			FROM newest
			CROSS JOIN site
			CROSS APPLY (SELECT newest.geometry.STDistance(site.geometry) AS metres) AS distance
			WHERE newest.rank = 1
				AND newest.caseReference <> site.caseReference
			ORDER BY distance.metres, newest.caseReference
		`
	);
	return rows.map((row) => ({
		id: row.id.toLowerCase(),
		caseReference: row.caseReference,
		caseName: row.caseName,
		fileName: row.fileName,
		receivedDate: row.receivedDate,
		distanceMetres: row.distanceMetres
	}));
}

/**
 * Whole geometry of specific case boundaries, for drawing them as Nearby NSIPs around a site -
 * for those that touch `window`, simplified more the larger they are, as
 * getConsulteeAreaDisplayGeometries simplifies consultee areas. Display only - never measure
 * distances on these. Ids with no matching row, or not touching `window`, are absent; ids come
 * back lowercase, as the maps give them. With no `window`, every one found is - as for a case added
 * by hand from further than Nearby NSIPs look.
 */
export async function getCaseBoundaryDisplayGeometries(
	dbClient: PrismaClient,
	ids: string[],
	window?: Geometry
): Promise<Map<string, Geometry>> {
	const geometries = new Map<string, Geometry>();
	if (ids.length === 0) {
		return geometries;
	}
	const rows = await withDeadlockRetry(
		() => dbClient.$queryRaw<{ id: string; geometryWkt: string }[]>`
			SELECT id, geometrySimplified.Reduce(tolerance.metres).STAsText() AS geometryWkt
			FROM case_boundary
			CROSS APPLY (
				SELECT CASE
					WHEN SQRT(geometrySimplified.STArea()) / ${DISPLAY_SIMPLIFY_WIDTH_RATIO} > ${DISPLAY_SIMPLIFY_TOLERANCE_METRES}
						THEN SQRT(geometrySimplified.STArea()) / ${DISPLAY_SIMPLIFY_WIDTH_RATIO}
					ELSE ${DISPLAY_SIMPLIFY_TOLERANCE_METRES}
				END AS metres
			) AS tolerance
			WHERE id IN (${Prisma.join(ids)})
				${
					window
						? Prisma.sql`AND geometrySimplified.STIntersects(geography::STGeomFromText(${geometryToWkt(window)}, 4326)) = 1`
						: Prisma.empty
				}
		`
	);
	for (const row of rows) {
		geometries.set(row.id.toLowerCase(), wktToGeometry(row.geometryWkt));
	}
	return geometries;
}
