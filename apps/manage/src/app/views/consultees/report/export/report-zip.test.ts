import type { CaseBoundaryFeature } from '@pins/identify-consultees-database/src/geospatial/case-boundaries.ts';
import type { ConsulteeMatch, Ruleset } from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import { mockLogger } from '@planning-inspectorate/core/testing';
import { unzipSync } from 'fflate';
import assert from 'node:assert';
import { after, before, describe, it, mock } from 'node:test';
import { ONE_PIXEL_PNG, pdfTextLines } from '../../../../testing/pdf-text.ts';
import {
	buildReportZip,
	formatFileSize,
	generateReportKey,
	rememberedReportZip,
	rememberReportZip,
	reportMapView
} from './report-zip.ts';

describe('formatFileSize', () => {
	it('gives kilobytes under a megabyte and megabytes over it', () => {
		assert.strictEqual(formatFileSize(512), '1KB');
		assert.strictEqual(formatFileSize(43_000), '42KB');
		assert.strictEqual(formatFileSize(1_435_000), '1.4MB');
		assert.strictEqual(formatFileSize(25 * 1024 * 1024), '25MB');
	});
});

describe('generateReportKey', () => {
	it('combines the download URL and account name', () => {
		assert.strictEqual(
			generateReportKey('/consultees/a/report/download?ruleset=rs', { name: 'Jane Doe' }),
			'/consultees/a/report/download?ruleset=rs|Jane Doe'
		);
	});

	it('leaves the account segment empty when account info is undefined', () => {
		assert.strictEqual(
			generateReportKey('/consultees/a/report/download?ruleset=rs', undefined),
			'/consultees/a/report/download?ruleset=rs|'
		);
	});

	it('isolates keys between different accounts and unauthenticated requests for the same URL', () => {
		const url = '/consultees/a/report/download?ruleset=rs';
		const aliceKey = generateReportKey(url, { name: 'Alice' });
		const bobKey = generateReportKey(url, { name: 'Bob' });
		const anonymousKey = generateReportKey(url, undefined);

		assert.notStrictEqual(aliceKey, bobKey);
		assert.notStrictEqual(aliceKey, anonymousKey);
	});

	it('handles an empty account name string', () => {
		assert.strictEqual(generateReportKey('/download/1', { name: '' }), '/download/1|');
	});
});

describe('remembered report ZIPs', () => {
	it('serves what was remembered for a download URL', () => {
		const report = { fileName: 'report.zip', contents: Buffer.from('zip bytes') };
		const url = '/consultees/a/report/download?ruleset=rs';
		const accountInfo = rememberReportZip(url, { name: 'Name' }, report);
		assert.strictEqual(rememberedReportZip(url, { name: 'Name' }), report);
	});

	it('keeps only the newest few reports - each is tens of MB of process memory', () => {
		for (let i = 0; i < 7; i++) {
			rememberReportZip(`/download/${i}`, { name: 'Name' }, { fileName: `${i}.zip`, contents: Buffer.alloc(1) });
		}
		// the oldest are evicted once five are kept
		assert.strictEqual(rememberedReportZip('/download/0', { name: 'Name' }), undefined);
		assert.strictEqual(rememberedReportZip('/download/1', { name: 'Name' }), undefined);
		assert.ok(rememberedReportZip('/download/6', { name: 'Name' }));
	});
});

const RULESET: Ruleset = {
	id: 'test-ruleset',
	name: 'Test ruleset',
	rules: [
		{
			id: 'ambulance-near',
			name: 'Ambulance near',
			group: 'Public bodies',
			logicType: 'intersection',
			categories: ['Ambulance trusts'],
			bufferMetres: 1_000
		},
		{
			id: 'ambulance-and-hospital',
			name: 'Ambulance and hospital',
			group: 'Public bodies',
			logicType: 'intersection',
			categories: ['Ambulance trusts', 'Hospitals operated by NHS trusts and NHS foundation trusts (England)'],
			bufferMetres: 10_000
		},
		{
			id: 'hospital-touching',
			name: 'Hospital touching',
			group: 'Public bodies',
			logicType: 'intersection',
			categories: ['Hospitals operated by NHS trusts and NHS foundation trusts (England)'],
			bufferMetres: 0
		},
		{
			id: 'parish-host',
			name: 'Parish host',
			group: 'Administrative boundaries',
			logicType: 'intersection',
			categories: ['Parish, town and community councils']
		},
		{
			id: 'parish-bordering',
			name: 'Parish bordering',
			group: 'Administrative boundaries',
			logicType: 'bordering',
			categories: ['Parish, town and community councils'],
			hostCategory: 'Parish, town and community councils'
		}
	]
};

const PROJECT: CaseBoundaryFeature = {
	type: 'Feature',
	id: '44444444-4444-4444-4444-444444444444',
	properties: { caseReference: 'EN010099', caseName: 'Real Test Project', fileName: 'site.geojson' },
	geometry: {
		type: 'Polygon',
		coordinates: [
			[
				[-1.6, 52.4],
				[-1.4, 52.4],
				[-1.4, 52.6],
				[-1.6, 52.6],
				[-1.6, 52.4]
			]
		]
	}
} as CaseBoundaryFeature;

describe("the report's maps", () => {
	const originalFetch = globalThis.fetch;
	before(() => {
		globalThis.fetch = async () =>
			new Response(ONE_PIXEL_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
	});
	after(() => {
		globalThis.fetch = originalFetch;
	});

	function match(id: string, category: string, conditionId?: string): ConsulteeMatch {
		return {
			feature: {
				id,
				properties: { consulteeCategory: category, consultee: `${category} ${id}` },
				geometry: { type: 'Point', coordinates: [-1.5, 52.5] }
			},
			distanceMetres: 500,
			reasons: conditionId ? [{ type: 'condition', conditionId }] : [{ type: 'nearby', radiusMetres: 20_000 }]
		} as ConsulteeMatch;
	}

	it("draw only what's in the report, with each category's buffers around the site as the run screened it", async () => {
		const queries: unknown[][] = [];
		const logger = mockLogger();
		const service = {
			db: {
				$queryRaw: mock.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
					// a Prisma.join of ids nests them in an Sql of their own
					queries.push(values.flatMap((value) => (value as { values?: unknown[] })?.values ?? [value]));
					const text = sql.join('');
					if (!/\bFROM\b/.test(text)) {
						// a buffer that can't be drawn
						if (values.includes(1_000)) {
							throw new Error('Unrecognised WKT');
						}
						return [{ wkt: 'POLYGON((-1.7 52.3, -1.3 52.3, -1.3 52.7, -1.7 52.7, -1.7 52.3))' }];
					}
					return ['a1', 'a2', 'h1'].map((id) => ({ id, geometryWkt: 'POINT(-1.5 52.5)' }));
				}),
				consulteeArea: { findMany: mock.fn(async () => []) },
				caseBoundary: { findMany: mock.fn(async () => []) }
			},
			logger,
			nearbySearchRadiusMetres: 20_000,
			nearbyNsipRadiusMetres: 0
		};
		const report = await buildReportZip({
			service: service as never,
			project: PROJECT,
			ruleset: RULESET,
			consultees: [
				match('a1', 'Ambulance trusts', 'ambulance-near'),
				// only the nearby search found it - not in the report, so not drawn
				match('a2', 'Ambulance trusts'),
				match('h1', 'Hospitals operated by NHS trusts and NHS foundation trusts (England)', 'ambulance-and-hospital')
			],
			selection: { removed: [], adds: [] },
			siteScreenedAs: 'boundingBox'
		});

		const files = unzipSync(new Uint8Array(report.contents));
		const ambulance = pdfTextLines(Buffer.from(files['maps/01 Ambulance trusts.pdf']));
		// its 1km buffer couldn't be drawn, so only its 10km one is keyed
		assert.ok(ambulance.includes('Ruleset buffer (10 km)'), ambulance.join('|'));
		assert.ok(!ambulance.some((line) => line.startsWith('Nearby')));
		assert.ok(
			pdfTextLines(
				Buffer.from(files['maps/02 Hospitals operated by NHS trusts and NHS foundation trusts (England).pdf'])
			).includes('Ruleset buffer (10 km)')
		);
		assert.strictEqual(logger.warn.mock.callCount(), 1);

		// each buffer grown once for the report, from the rectangle the run screened
		const buffers = queries.filter((values) => values.includes(1_000) || values.includes(10_000));
		assert.strictEqual(buffers.length, 2);
		assert.ok(
			buffers.every(([wkt]) => String(wkt) !== 'POLYGON((-1.6 52.4, -1.4 52.4, -1.4 52.6, -1.6 52.6, -1.6 52.4))')
		);
		// and the maps' search area once, not once a map - for a large site, it takes seconds
		assert.strictEqual(queries.filter((values) => values.includes(20_000)).length, 1);
		// the nearby-only consultee's area is never looked up to draw
		const drawn = queries.filter((values) =>
			values.some((value) => typeof value === 'string' && /^[ah]\d$/.test(value))
		);
		assert.ok(drawn.length > 0);
		assert.ok(drawn.every((values) => !values.includes('a2')));
	});

	it('writes the Change page’s distinguishing parish labels to the workbook', async () => {
		const ids = [
			'11111111-1111-1111-1111-111111111111',
			'22222222-2222-2222-2222-222222222222',
			'33333333-3333-3333-3333-333333333333'
		];
		const category = 'Parish, town and community councils';
		const consulteeAreaRows = mock.fn(async (_args: { where: { id: { in: string[] } } }) => []);
		const service = {
			db: {
				$queryRaw: mock.fn(async (sql: TemplateStringsArray) => {
					const text = sql.join('');
					if (text.includes('SELECT LOWER(consultee)')) {
						return [{ name: 'middleton' }];
					}
					if (text.includes('OUTER APPLY')) {
						return ids.map((id, index) => ({
							id,
							region: 'North West',
							subcategory: null,
							metadata: '{}',
							authority: ['Lancaster', 'Ribble Valley', 'Cumbria'][index]
						}));
					}
					if (!/\bFROM\b/.test(text)) {
						return [{ wkt: 'POLYGON((-1.7 52.3, -1.3 52.3, -1.3 52.7, -1.7 52.7, -1.7 52.3))' }];
					}
					return ids.map((id) => ({ id, geometryWkt: 'POINT(-1.5 52.5)' }));
				}),
				consulteeArea: { findMany: consulteeAreaRows },
				caseBoundary: { findMany: mock.fn(async () => []) }
			},
			logger: mockLogger(),
			nearbySearchRadiusMetres: 20_000,
			nearbyNsipRadiusMetres: 0
		};
		const matches = ids.map((id, index) => {
			const item = match(id, category, index === 0 ? 'parish-host' : undefined);
			item.feature.properties.consultee = 'Middleton';
			return item;
		});
		const result = await buildReportZip({
			service: service as never,
			project: PROJECT,
			ruleset: RULESET,
			consultees: matches,
			selection: {
				removed: [{ id: ids[2], removedAddition: true, category, name: 'Middleton', reason: 'Removed' }],
				adds: [
					{ id: ids[1], category, name: 'Middleton', reason: 'Added' },
					{ category, name: 'Parish without an area', reason: 'Added by name' },
					{
						id: '44444444-4444-4444-4444-444444444444',
						category,
						name: 'Parish outside the run',
						reason: 'Added from reference data'
					}
				]
			}
		});
		const files = unzipSync(result.contents);
		const workbookName = Object.keys(files).find((name) => name.endsWith('.xlsx'))!;
		const workbook = unzipSync(files[workbookName]);
		const xml = Object.values(workbook)
			.map((file) => Buffer.from(file).toString('utf8'))
			.join('\n');
		assert.match(xml, /Middleton \(Lancaster\)/);
		assert.match(xml, /Middleton \(Ribble Valley\)/);
		assert.match(xml, /Middleton \(Cumbria\)/);
		assert.match(xml, /Parish without an area/);
		assert.match(xml, /Parish outside the run/);
		const recordIds = consulteeAreaRows.mock.calls.flatMap((call) => call.arguments[0].where.id.in);
		assert.ok(recordIds.includes(ids[0]));
		assert.ok(recordIds.includes(ids[1]));
		assert.ok(!recordIds.includes(ids[2]));
	});

	it("keeps a parish's stored name when no label is needed to tell it apart", async () => {
		const id = '55555555-5555-5555-5555-555555555555';
		const category = 'Parish, town and community councils';
		const service = {
			db: {
				$queryRaw: mock.fn(async (sql: TemplateStringsArray) => {
					const text = sql.join('');
					if (text.includes('SELECT LOWER(consultee)')) {
						return [];
					}
					if (!/\bFROM\b/.test(text)) {
						return [{ wkt: 'POLYGON((-1.7 52.3, -1.3 52.3, -1.3 52.7, -1.7 52.7, -1.7 52.3))' }];
					}
					return [{ id, geometryWkt: 'POINT(-1.5 52.5)' }];
				}),
				consulteeArea: {
					findMany: mock.fn(async () => [
						{ id, consultee: 'Stored Parish Council', consulteeCategory: category, metadata: '{}' }
					])
				},
				caseBoundary: { findMany: mock.fn(async () => []) }
			},
			logger: mockLogger(),
			nearbySearchRadiusMetres: 20_000,
			nearbyNsipRadiusMetres: 0
		};
		const parish = match(id, category, 'parish-host');
		parish.feature.properties.consultee = 'Run Parish Council';
		const result = await buildReportZip({
			service: service as never,
			project: PROJECT,
			ruleset: RULESET,
			consultees: [parish],
			selection: { removed: [], adds: [] }
		});
		const files = unzipSync(result.contents);
		const workbookName = Object.keys(files).find((name) => name.endsWith('.xlsx'))!;
		const xml = Object.values(unzipSync(files[workbookName]))
			.map((file) => Buffer.from(file).toString('utf8'))
			.join('\n');
		assert.match(xml, /Stored Parish Council/);
		assert.doesNotMatch(xml, /Run Parish Council/);
	});
});

describe("a report map's view", () => {
	const box = (west: number, south: number, east: number, north: number) => ({
		type: 'Polygon' as const,
		coordinates: [
			[
				[west, south],
				[east, south],
				[east, north],
				[west, north],
				[west, south]
			]
		]
	});
	const feature = (geometry: object, fillOpacity?: string) => ({
		type: 'Feature' as const,
		properties: fillOpacity ? { fillOpacity } : {},
		geometry
	});
	const site = { type: 'FeatureCollection' as const, features: [feature(box(-1.51, 52.49, -1.49, 52.51))] };
	const none = { type: 'FeatureCollection' as const, features: [] };

	it("frames the site, its buffers and the category's local areas - not regional ones - at an exact zoom", () => {
		const siteOnly = reportMapView({ projectGeojson: site, consulteeGeojson: none } as never, [], 10_000);
		const withBuffer = reportMapView(
			{ projectGeojson: site, consulteeGeojson: none } as never,
			[box(-1.7, 52.38, -1.3, 52.62)],
			10_000
		);
		const withLocal = reportMapView(
			{
				projectGeojson: site,
				consulteeGeojson: { type: 'FeatureCollection', features: [feature(box(-1.6, 52.45, -1.4, 52.55), '0.35')] }
			} as never,
			[],
			10_000
		);
		// a county around everything isn't framed - with nothing else, it's the site and mapKm
		const withRegional = reportMapView(
			{
				projectGeojson: site,
				consulteeGeojson: { type: 'FeatureCollection', features: [feature(box(-3, 51, 0, 54), '0.06')] }
			} as never,
			[],
			10_000
		);
		assert.deepStrictEqual(withRegional, siteOnly);
		// a ~27km buffer zooms out further than 10km around the site; local areas ~14km wide, less far
		assert.ok(withBuffer.zoom < siteOnly.zoom, `${withBuffer.zoom} < ${siteOnly.zoom}`);
		assert.ok(withLocal.zoom > withBuffer.zoom);
		// not whole zooms - the map is filled
		assert.ok(!Number.isInteger(withBuffer.zoom) && !Number.isInteger(siteOnly.zoom));
	});
});
