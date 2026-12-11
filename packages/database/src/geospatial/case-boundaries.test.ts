import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { PrismaClient } from '../client/client.ts';
import { Prisma } from '../client/client.ts';
import { loadConfig } from '../configuration/config.ts';
import { acquireDbTestLock, releaseDbTestLock } from '../db-test-lock.ts';
import { skipIfDbUnavailable } from '../db-test-skip.ts';
import { newDatabaseClient } from '../index.ts';
import type { CaseBoundaryFeatureCollection } from './case-boundaries.ts';
import {
	countCaseReferencesExcluding,
	findNearbyCases,
	findOtherCases,
	getCaseBoundariesByIds,
	getCaseBoundaryById,
	getCaseBoundaryDisplayGeometries,
	getCaseBoundarySummaryById,
	listCaseBoundaries,
	listCaseBoundaryFiles,
	loadCaseBoundaries,
	searchCaseBoundaries
} from './case-boundaries.ts';

// a fixed id, rather than a wholesale table truncate, so this suite can't wipe out other data in
// a shared local dev database
const testBoundaryId = '22222222-2222-2222-2222-222222222222';

let dbClient: PrismaClient;
let dbAvailable = false;

before(async () => {
	try {
		const config = loadConfig();
		dbClient = newDatabaseClient(config.db);
		await dbClient.$queryRaw`SELECT 1 AS probe`;
		dbAvailable = true;
		// the import suites replace the whole case_boundary table, so the files that write
		// the real database take turns rather than run at the same time
		await acquireDbTestLock();
	} catch {
		dbAvailable = false;
	}
});

after(async () => {
	releaseDbTestLock();
	await dbClient?.$disconnect();
});

async function cleanup() {
	await dbClient.$executeRaw`DELETE FROM case_boundary WHERE id = ${testBoundaryId}`;
}

describe('case boundaries (requires a local SQL Server - see docker-compose.yml)', () => {
	test('counts distinct case references excluding one or more case IDs', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		const ids = {
			site: testBoundaryId,
			siteOlder: '22222222-2222-2222-2222-222222222240',
			other: '22222222-2222-2222-2222-222222222241',
			otherOlder: '22222222-2222-2222-2222-222222222242',
			third: '22222222-2222-2222-2222-222222222243',
			far: '22222222-2222-2222-2222-222222222244',
			unknown: '22222222-2222-2222-2222-222222222245'
		};
		const cleanupCountFixtures = async () =>
			dbClient.$executeRaw`DELETE FROM case_boundary WHERE id IN (${Prisma.join(Object.values(ids))})`;

		await cleanupCountFixtures();
		try {
			const countCases = [
				{ name: 'no excluded IDs', excludedCaseIds: [] as string[], addedReferences: 4 },
				{ name: 'malformed excluded ID', excludedCaseIds: ['not-a-uuid'], addedReferences: 4 },
				{ name: 'one excluded ID', excludedCaseIds: [ids.site], addedReferences: 3 },
				{
					name: 'one excluded ID and one malformed ID',
					excludedCaseIds: [ids.site, 'not-a-uuid'],
					addedReferences: 3
				},
				{
					name: 'one case with two submissions',
					excludedCaseIds: [ids.site, ids.siteOlder],
					addedReferences: 3
				},
				{ name: 'one other case ID', excludedCaseIds: [ids.other], addedReferences: 3 },
				{
					name: 'both submissions of another case',
					excludedCaseIds: [ids.other, ids.otherOlder],
					addedReferences: 3
				},
				{
					name: 'site and one other case',
					excludedCaseIds: [ids.site, ids.other],
					addedReferences: 2
				},
				{ name: 'duplicate excluded IDs', excludedCaseIds: [ids.site, ids.site], addedReferences: 3 },
				{
					name: 'all fixture case IDs',
					excludedCaseIds: [ids.site, ids.other, ids.third, ids.far],
					addedReferences: 0
				},
				{ name: 'unknown case ID', excludedCaseIds: [ids.unknown], addedReferences: 4 },
				{
					name: 'site and unknown case IDs',
					excludedCaseIds: [ids.site, ids.unknown],
					addedReferences: 3
				}
			];
			const countsBeforeFixtures = new Map<string, number>();
			for (const testCase of countCases) {
				countsBeforeFixtures.set(testCase.name, await countCaseReferencesExcluding(dbClient, testCase.excludedCaseIds));
			}

			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					{
						id: ids.site,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [-35, 45] },
						properties: { caseReference: 'NN900001', caseName: 'Count fixture site' }
					},
					{
						id: ids.siteOlder,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [-35, 45] },
						properties: { caseReference: 'NN900001', caseName: 'Count fixture site older submission' }
					},
					{
						id: ids.other,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [-34, 45] },
						properties: { caseReference: 'NN900002', caseName: 'Count fixture other' }
					},
					{
						id: ids.otherOlder,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [-34, 45] },
						properties: { caseReference: 'NN900002', caseName: 'Count fixture other older submission' }
					},
					{
						id: ids.third,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [-33, 45] },
						properties: { caseReference: 'NN900003', caseName: 'Count fixture third' }
					},
					{
						id: ids.far,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [-32, 45] },
						properties: { caseReference: 'NN900004', caseName: 'Count fixture far' }
					}
				]
			});

			for (const testCase of countCases) {
				const count = await countCaseReferencesExcluding(dbClient, testCase.excludedCaseIds);
				assert.equal(count - countsBeforeFixtures.get(testCase.name)!, testCase.addedReferences, testCase.name);
			}
		} finally {
			await cleanupCountFixtures();
		}
	});

	test('load, list, findNear and findIntersecting round-trip a stored boundary', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		await cleanup();
		try {
			const featureCollection: CaseBoundaryFeatureCollection = {
				type: 'FeatureCollection',
				features: [
					{
						id: testBoundaryId,
						type: 'Feature',
						geometry: {
							type: 'Polygon',
							coordinates: [
								[
									[-0.15, 51.5],
									[-0.1, 51.5],
									[-0.1, 51.52],
									[-0.15, 51.52],
									[-0.15, 51.5]
								]
							]
						},
						properties: {
							caseReference: 'EN010001',
							caseName: 'Test case',
							metadata: { source: 'test' }
						}
					}
				]
			};

			const loadedCount = await loadCaseBoundaries(dbClient, featureCollection);
			assert.equal(loadedCount, 1);

			const listed = await listCaseBoundaries(dbClient, { limit: 100 });
			const stored = listed.features.find((feature) => feature.id === testBoundaryId);
			assert.ok(stored, 'expected the loaded boundary to come back from listCaseBoundaries');
			assert.equal(stored.properties.caseReference, 'EN010001');
			assert.deepEqual(stored.geometry, featureCollection.features[0].geometry);
			assert.deepEqual(stored.properties.metadata, { source: 'test' });
		} finally {
			await cleanup();
		}
	});

	test('loading the same id twice upserts rather than duplicating', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		await cleanup();
		try {
			const baseFeature = {
				id: testBoundaryId,
				type: 'Feature' as const,
				geometry: { type: 'Point' as const, coordinates: [0, 0] as [number, number] },
				properties: { caseReference: 'EN010001', caseName: 'Original name' }
			};
			await loadCaseBoundaries(dbClient, { type: 'FeatureCollection', features: [baseFeature] });
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [{ ...baseFeature, properties: { ...baseFeature.properties, caseName: 'Updated name' } }]
			});

			const listed = await listCaseBoundaries(dbClient);
			const matches = listed.features.filter((feature) => feature.id === testBoundaryId);
			assert.equal(matches.length, 1);
			assert.equal(matches[0].properties.caseName, 'Updated name');
		} finally {
			await cleanup();
		}
	});

	test('refuses a boundary carrying more points than the limit, before any write', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		await cleanup();
		try {
			// a six-point ring against a five-point cap
			const tooBig = {
				id: testBoundaryId,
				type: 'Feature' as const,
				geometry: {
					type: 'Polygon' as const,
					coordinates: [
						[
							[-0.15, 51.5],
							[-0.1, 51.5],
							[-0.1, 51.52],
							[-0.05, 51.52],
							[-0.15, 51.52],
							[-0.15, 51.5]
						]
					]
				},
				properties: { caseReference: 'EN010001', caseName: 'Over the limit' }
			};

			await assert.rejects(
				loadCaseBoundaries(dbClient, { type: 'FeatureCollection', features: [tooBig] }, { boundaryPointLimit: 5 }),
				/more than 5 points/
			);

			// nothing reached the table - the whole load refused, not a partial write
			const listed = await listCaseBoundaries(dbClient);
			assert.equal(
				listed.features.some((feature) => feature.id === testBoundaryId),
				false
			);

			// at the limit exactly, the same feature loads
			await loadCaseBoundaries(dbClient, { type: 'FeatureCollection', features: [tooBig] }, { boundaryPointLimit: 6 });
			const reloaded = await listCaseBoundaries(dbClient);
			assert.equal(
				reloaded.features.some((feature) => feature.id === testBoundaryId),
				true
			);
		} finally {
			await cleanup();
		}
	});

	test('counts a GeometryCollection boundary across its parts for the limit', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		await cleanup();
		try {
			const ring = (dx: number) => [
				[dx - 0.15, 51.5],
				[dx - 0.1, 51.5],
				[dx - 0.1, 51.52],
				[dx - 0.15, 51.5]
			];
			const collection = {
				id: testBoundaryId,
				type: 'Feature' as const,
				geometry: {
					type: 'GeometryCollection' as const,
					geometries: [
						{ type: 'Polygon' as const, coordinates: [ring(-0.1)] },
						{ type: 'Polygon' as const, coordinates: [ring(0.1)] }
					]
				},
				properties: { caseReference: 'EN010001', caseName: 'Two-part boundary' }
			};

			// eight points across the parts - under a five-each, over an eight-total reading
			await assert.rejects(
				loadCaseBoundaries(dbClient, { type: 'FeatureCollection', features: [collection] }, { boundaryPointLimit: 5 }),
				/more than 5 points/
			);
		} finally {
			await cleanup();
		}
	});

	test('getCaseBoundaryById finds a stored boundary and returns null otherwise', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		await cleanup();
		try {
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					{
						id: testBoundaryId,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: { caseReference: 'EN010001', caseName: 'Findable by id' }
					}
				]
			});

			const found = await getCaseBoundaryById(dbClient, testBoundaryId);
			assert.equal(found?.properties.caseName, 'Findable by id');
			// with the simplified copy a ruleset run screens - a point simplifies to itself
			assert.deepStrictEqual(found?.simplifiedGeometry, { type: 'Point', coordinates: [0, 0] });

			const missing = await getCaseBoundaryById(dbClient, '99999999-9999-9999-9999-999999999999');
			assert.equal(missing, null);
		} finally {
			await cleanup();
		}
	});

	test('getCaseBoundaryById reads the simplified geometry for a boundary too detailed to draw whole', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		// a ring with more points than the read's 50,000-point cap - a 60,000-vertex circle
		const vertices = 60_000;
		const ring = Array.from({ length: vertices }, (_, i) => {
			const angle = (i / vertices) * 2 * Math.PI;
			return [0.5 + 0.4 * Math.cos(angle), 0.5 + 0.4 * Math.sin(angle)];
		});
		ring.push(ring[0]);

		await cleanup();
		try {
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					{
						id: testBoundaryId,
						type: 'Feature',
						geometry: { type: 'Polygon', coordinates: [ring] },
						properties: { caseReference: 'EN010001', caseName: 'Huge boundary' }
					}
				]
			});

			const found = await getCaseBoundaryById(dbClient, testBoundaryId);
			// the original's WKT (several MB) is never read: geometry is the simplified copy, which
			// is what the maps and the ruleset run use anyway
			assert.deepStrictEqual(found?.geometry, found?.simplifiedGeometry);
		} finally {
			await cleanup();
		}
	});

	test('getCaseBoundariesByIds reads every named boundary in one round trip, missing ones absent', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		const secondBoundaryId = '33333333-3333-3333-3333-333333333333';
		const missingId = '99999999-9999-9999-9999-999999999999';

		await cleanup();
		try {
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					{
						id: testBoundaryId,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: { caseReference: 'EN010001', caseName: 'First' }
					},
					{
						id: secondBoundaryId,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [1, 1] },
						properties: { caseReference: 'EN010002', caseName: 'Second' }
					}
				]
			});

			const found = await getCaseBoundariesByIds(dbClient, [testBoundaryId, missingId, secondBoundaryId]);
			assert.equal(found.size, 2);
			assert.equal(found.get(testBoundaryId)?.properties.caseName, 'First');
			assert.equal(found.get(secondBoundaryId)?.properties.caseName, 'Second');
			assert.equal(found.get(missingId), undefined);
			// nothing is queried when nothing is asked for
			assert.equal((await getCaseBoundariesByIds(dbClient, [])).size, 0);
		} finally {
			await cleanup();
			await dbClient.$executeRaw`DELETE FROM case_boundary WHERE id = CAST(${secondBoundaryId} AS UNIQUEIDENTIFIER)`;
		}
	});

	test('getCaseBoundarySummaryById finds a stored boundary without its geometry, and returns null otherwise', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		await cleanup();
		try {
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					{
						id: testBoundaryId,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'EN010001',
							caseName: 'Findable by id',
							receivedDate: new Date(Date.UTC(2026, 2, 3))
						}
					}
				]
			});

			const found = await getCaseBoundarySummaryById(dbClient, testBoundaryId);
			assert.deepEqual(found, {
				id: testBoundaryId,
				reference: 'EN010001',
				caseName: 'Findable by id',
				receivedDate: new Date(Date.UTC(2026, 2, 3)),
				acceptance: null
			});
			assert.ok(!('geometry' in (found as object)), 'summary should not carry geometry');

			const missing = await getCaseBoundarySummaryById(dbClient, '99999999-9999-9999-9999-999999999999');
			assert.equal(missing, null);
		} finally {
			await cleanup();
		}
	});

	test('searchCaseBoundaries matches by name or reference and reports a total count', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		await cleanup();
		try {
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					{
						id: testBoundaryId,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: { caseReference: 'ZZ999999', caseName: 'Searchable Wind Farm' }
					}
				]
			});

			const byName = await searchCaseBoundaries(dbClient, { query: 'Searchable Wind' });
			assert.ok(byName.features.some((feature) => feature.id === testBoundaryId));
			assert.ok(byName.total >= 1);

			const byReference = await searchCaseBoundaries(dbClient, { query: 'ZZ999999' });
			assert.ok(byReference.features.some((feature) => feature.id === testBoundaryId));

			const noMatch = await searchCaseBoundaries(dbClient, { query: 'no-such-project-exists-anywhere' });
			assert.equal(noMatch.features.length, 0);
			assert.equal(noMatch.total, 0);

			// LIKE's wildcards are matched as typed: _ and % aren't any character, [ isn't a set
			for (const query of ['Searchable_Wind', 'Searchable%Farm', 'Searchable [W]ind']) {
				const wildcard = await searchCaseBoundaries(dbClient, { query });
				assert.ok(!wildcard.features.some((feature) => feature.id === testBoundaryId), query);
			}
		} finally {
			await cleanup();
		}
	});

	test('searchCaseBoundaries orders results by name or stage in either direction', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		const sortingIds = [
			'22222222-2222-2222-2222-222222222223',
			'22222222-2222-2222-2222-222222222224',
			'22222222-2222-2222-2222-222222222225',
			'22222222-2222-2222-2222-222222222226',
			'22222222-2222-2222-2222-222222222227',
			'22222222-2222-2222-2222-222222222228',
			'22222222-2222-2222-2222-222222222229',
			'22222222-2222-2222-2222-222222222230',
			'22222222-2222-2222-2222-222222222231'
		];
		const cleanupSorting = () =>
			dbClient.$executeRaw`DELETE FROM case_boundary WHERE id IN (${Prisma.join(sortingIds)})`;
		await cleanupSorting();
		try {
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					{
						id: sortingIds[0],
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ999993',
							caseName: 'Sortable Gamma',
							acceptance: 'Pre-Examination'
						}
					},
					{
						id: sortingIds[1],
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ999991',
							caseName: 'Sortable Alpha',
							acceptance: 'Pre-Application'
						}
					},
					{
						id: sortingIds[2],
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ999992',
							caseName: 'Sortable Beta',
							acceptance: 'Acceptance'
						}
					},
					{
						id: sortingIds[3],
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ999994',
							caseName: 'Sortable Delta',
							acceptance: 'Examination'
						}
					},

					{
						id: sortingIds[4],
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ999996',
							caseName: 'Sortable Foxtrot',
							acceptance: 'Decision'
						}
					},
					{
						id: sortingIds[5],
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ999995',
							caseName: 'Sortable Echo',
							acceptance: 'Recommendation'
						}
					},
					{
						id: sortingIds[6],
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ999997',
							caseName: 'Sortable Golf',
							acceptance: 'Post-Decision'
						}
					},
					{
						id: sortingIds[7],
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ999998',
							caseName: 'Sortable Hotel',
							acceptance: 'Withdrawn'
						}
					},

					{
						id: sortingIds[8],
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ999999',
							caseName: 'Sortable India',
							acceptance: 'random-unknown'
						}
					}
				]
			});

			const byStage = await searchCaseBoundaries(dbClient, {
				query: 'Sortable',
				sort: 'stage',
				direction: 'ascending'
			});
			assert.deepEqual(
				byStage.features.map((feature) => [feature.caseName, feature.acceptance]),
				[
					['Sortable Alpha', 'Pre-Application'],
					['Sortable Beta', 'Acceptance'],
					['Sortable Gamma', 'Pre-Examination'],
					['Sortable Delta', 'Examination'],
					['Sortable Echo', 'Recommendation'],
					['Sortable Foxtrot', 'Decision'],
					['Sortable Golf', 'Post-Decision'],
					['Sortable Hotel', 'Withdrawn'],
					['Sortable India', 'random-unknown']
				]
			);

			const byStageDescending = await searchCaseBoundaries(dbClient, {
				query: 'Sortable',
				sort: 'stage',
				direction: 'descending'
			});
			assert.deepEqual(
				byStageDescending.features.map((feature) => feature.caseName),
				[
					'Sortable Hotel',
					'Sortable Golf',
					'Sortable Foxtrot',
					'Sortable Echo',
					'Sortable Delta',
					'Sortable Gamma',
					'Sortable Beta',
					'Sortable Alpha',
					'Sortable India'
				]
			);

			const byNameDescending = await searchCaseBoundaries(dbClient, {
				query: 'Sortable',
				sort: 'name',
				direction: 'descending'
			});
			assert.deepEqual(
				byNameDescending.features.map((feature) => feature.caseName),
				[
					'Sortable India',
					'Sortable Hotel',
					'Sortable Golf',
					'Sortable Gamma',
					'Sortable Foxtrot',
					'Sortable Echo',
					'Sortable Delta',
					'Sortable Beta',
					'Sortable Alpha'
				]
			);
		} finally {
			await cleanupSorting();
		}
	});

	test('searchCaseBoundaries rejects an unsupported sort option before querying', async () => {
		// the order clause is built before the query runs, so no database is needed
		await assert.rejects(
			searchCaseBoundaries({} as PrismaClient, { sort: 'bogus' as unknown as 'name' }),
			/Unsupported sort option: bogus/
		);
	});

	test('searchCaseBoundaries returns one result per case - its newest submission', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		const olderId = '22222222-2222-2222-2222-222222222224';
		const undatedId = '22222222-2222-2222-2222-222222222225';
		const cleanupFiles = async () => {
			await dbClient.$executeRaw`DELETE FROM case_boundary WHERE id IN (${testBoundaryId}, ${olderId}, ${undatedId})`;
		};
		const submission = (id: string, caseName: string, receivedDate: Date | null, fileName: string) => ({
			id,
			type: 'Feature' as const,
			geometry: { type: 'Point' as const, coordinates: [0, 0] as [number, number] },
			properties: { caseReference: 'ZZ999998', caseName, fileName, receivedDate }
		});

		await cleanupFiles();
		try {
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					submission(olderId, 'Oldname Solar Farm', new Date('2025-01-01T00:00:00Z'), 'old.geojson'),
					submission(testBoundaryId, 'Twice Submitted Solar Farm', new Date('2026-01-01T00:00:00Z'), 'new.geojson'),
					submission(undatedId, 'Twice Submitted Solar Farm', null, 'undated.geojson')
				]
			});

			const byReference = await searchCaseBoundaries(dbClient, { query: 'ZZ999998' });
			assert.deepEqual(
				byReference.features.map((feature) => feature.id),
				[testBoundaryId]
			);
			assert.equal(byReference.total, 1);

			// a match on an older submission's name still finds the case, as its newest submission
			const byOldName = await searchCaseBoundaries(dbClient, { query: 'Oldname Solar' });
			assert.deepEqual(
				byOldName.features.map((feature) => [feature.id, feature.caseName]),
				[[testBoundaryId, 'Twice Submitted Solar Farm']]
			);

			// an out-of-range page counts cases, not submissions
			const outOfRange = await searchCaseBoundaries(dbClient, { query: 'ZZ999998', offset: 1000 });
			assert.equal(outOfRange.total, 1);
		} finally {
			await cleanupFiles();
		}
	});

	test('listCaseBoundaryFiles returns every file for a caseReference, newest first', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		const olderFileId = '22222222-2222-2222-2222-222222222223';
		const cleanupFiles = async () => {
			await dbClient.$executeRaw`DELETE FROM case_boundary WHERE id IN (${testBoundaryId}, ${olderFileId})`;
		};

		await cleanupFiles();
		try {
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					{
						id: testBoundaryId,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ888888',
							caseName: 'Multi-file case',
							fileName: 'newer.geojson',
							receivedDate: new Date(Date.UTC(2026, 8, 19, 11, 20))
						}
					},
					{
						id: olderFileId,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: {
							caseReference: 'ZZ888888',
							caseName: 'Multi-file case',
							fileName: 'older.geojson',
							receivedDate: new Date(Date.UTC(2026, 6, 29, 12, 16))
						}
					}
				]
			});

			const files = await listCaseBoundaryFiles(dbClient, 'ZZ888888');
			assert.deepEqual(
				files.map((file) => file.id),
				[testBoundaryId, olderFileId]
			);
			assert.equal(files[0].fileName, 'newer.geojson');
			assert.deepEqual(files[1].receivedDate, new Date(Date.UTC(2026, 6, 29, 12, 16)));

			const none = await listCaseBoundaryFiles(dbClient, 'NO-SUCH-REFERENCE');
			assert.deepEqual(none, []);
		} finally {
			await cleanupFiles();
		}
	});

	test('load reports progress per batch and stores optional columns when present', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		const secondBoundaryId = '22222222-2222-2222-2222-222222222226';
		const progress: [number, number][] = [];
		const cleanupBoth = async () => {
			await dbClient.$executeRaw`DELETE FROM case_boundary WHERE id IN (${testBoundaryId}, ${secondBoundaryId})`;
		};

		await cleanupBoth();
		try {
			// batchSize 1 forces a second batch, so progress fires once per row - and one feature
			// carries every optional column while the other omits them, covering both sides of each
			// fallback in the loader
			const loaded = await loadCaseBoundaries(
				dbClient,
				{
					type: 'FeatureCollection',
					features: [
						{
							id: testBoundaryId,
							type: 'Feature',
							geometry: { type: 'Point', coordinates: [0, 0] },
							properties: {
								caseReference: 'EN010001',
								caseName: 'Fully populated',
								fileName: 'v1.geojson',
								receivedDate: new Date(Date.UTC(2026, 0, 5)),
								acceptance: 'Accepted'
							}
						},
						{
							id: secondBoundaryId,
							type: 'Feature',
							geometry: { type: 'Point', coordinates: [1, 1] },
							properties: { caseReference: 'EN010002', caseName: 'Bare minimum' }
						}
					]
				},
				{ batchSize: 1, onProgress: (done, total) => progress.push([done, total]) }
			);
			assert.equal(loaded, 2);
			assert.deepEqual(progress, [
				[1, 2],
				[2, 2]
			]);

			const stored = await getCaseBoundaryById(dbClient, testBoundaryId);
			assert.equal(stored?.properties.acceptance, 'Accepted');
			assert.equal(stored?.properties.fileName, 'v1.geojson');

			const minimal = await getCaseBoundaryById(dbClient, secondBoundaryId);
			assert.equal(minimal?.properties.acceptance, null);
			assert.equal(minimal?.properties.fileName, null);
		} finally {
			await cleanupBoth();
		}
	});

	test('listCaseBoundaries paginates with limit and offset together', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		const page = await listCaseBoundaries(dbClient, { limit: 5, offset: 1 });
		assert.equal(page.type, 'FeatureCollection');
		assert.ok(page.features.length <= 5);
	});

	test('searchCaseBoundaries treats a missing or blank query as match-everything', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		const all = await searchCaseBoundaries(dbClient);
		assert.ok(Array.isArray(all.features));
		assert.ok(all.total >= 0);

		const blank = await searchCaseBoundaries(dbClient, { query: '   ' });
		assert.equal(blank.total, all.total);
	});

	test('searchCaseBoundaries still reports the match total when the page is out of range', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		await cleanup();
		try {
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					{
						id: testBoundaryId,
						type: 'Feature',
						geometry: { type: 'Point', coordinates: [0, 0] },
						properties: { caseReference: 'PG999999', caseName: 'Pagination target' }
					}
				]
			});

			const outOfRange = await searchCaseBoundaries(dbClient, { query: 'PG999999', limit: 25, offset: 1000 });
			assert.equal(outOfRange.features.length, 0);
			assert.ok(outOfRange.total >= 1, 'expected the real match count even with no rows on the page');
		} finally {
			await cleanup();
		}
	});
	test('findNearbyCases lists other cases near a site, each once as its newest shapefile', async (t) => {
		if (!dbAvailable) return skipIfDbUnavailable(t);

		// mid-Atlantic, well away from any real case
		const ids = {
			site: testBoundaryId,
			siteOlder: '22222222-2222-2222-2222-222222222230',
			near: '22222222-2222-2222-2222-222222222231',
			nearOlder: '22222222-2222-2222-2222-222222222232',
			touching: '22222222-2222-2222-2222-222222222233',
			far: '22222222-2222-2222-2222-222222222234'
		};
		const cleanupCases = async () => {
			await dbClient.$executeRaw`DELETE FROM case_boundary WHERE id IN (${Prisma.join(Object.values(ids))})`;
		};
		const square = (west: number, south: number) => ({
			type: 'Polygon' as const,
			coordinates: [
				[
					[west, south],
					[west + 0.01, south],
					[west + 0.01, south + 0.01],
					[west, south + 0.01],
					[west, south]
				]
			]
		});
		const submission = (
			id: string,
			caseReference: string,
			geometry: ReturnType<typeof square>,
			receivedDate: Date,
			fileName: string
		) => ({
			id,
			type: 'Feature' as const,
			geometry,
			properties: { caseReference, caseName: `${caseReference} project`, fileName, receivedDate }
		});

		await cleanupCases();
		try {
			const countBeforeFixtures = await countCaseReferencesExcluding(dbClient, [ids.site]);
			await loadCaseBoundaries(dbClient, {
				type: 'FeatureCollection',
				features: [
					submission(ids.site, 'NN000001', square(-35, 45), new Date('2026-01-01T00:00:00Z'), 'site.geojson'),
					// the site's own older shapefile overlaps it - still not a nearby case
					submission(ids.siteOlder, 'NN000001', square(-35, 45), new Date('2025-01-01T00:00:00Z'), 'old.geojson'),
					// about 2km east: newest shapefile wins, whichever is nearer
					submission(ids.near, 'NN000002', square(-34.962, 45), new Date('2026-02-01T00:00:00Z'), 'new.geojson'),
					submission(ids.nearOlder, 'NN000002', square(-34.99, 45), new Date('2025-02-01T00:00:00Z'), 'old.geojson'),
					submission(ids.touching, 'NN000003', square(-34.99, 45.005), new Date('2026-03-01T00:00:00Z'), 'a.geojson'),
					// about 40km away
					submission(ids.far, 'NN000004', square(-34.5, 45), new Date('2026-04-01T00:00:00Z'), 'far.geojson')
				]
			});
			const countAfterFixtures = await countCaseReferencesExcluding(dbClient, [ids.site]);

			// the site has two shapefiles but one case reference, and the three other cases are distinct
			assert.equal(countAfterFixtures - countBeforeFixtures, 3);

			const nearby = await findNearbyCases(dbClient, ids.site, 10_000);
			assert.deepEqual(
				nearby.map((nearbyCase) => [nearbyCase.id, nearbyCase.caseReference, nearbyCase.fileName]),
				[
					[ids.touching, 'NN000003', 'a.geojson'],
					[ids.near, 'NN000002', 'new.geojson']
				]
			);
			assert.equal(nearby[0].distanceMetres, 0);
			assert.ok(nearby[1].distanceMetres > 1000 && nearby[1].distanceMetres < 3000, `${nearby[1].distanceMetres}`);
			assert.equal(nearby[1].caseName, 'NN000002 project');
			assert.deepEqual(nearby[1].receivedDate, new Date('2026-02-01T00:00:00Z'));

			// from the site's older shapefile, the same case is still left out
			assert.deepEqual(
				(await findNearbyCases(dbClient, ids.siteOlder, 100_000)).map((nearbyCase) => nearbyCase.id),
				[ids.touching, ids.near, ids.far]
			);
			assert.deepEqual(await findNearbyCases(dbClient, '22222222-2222-2222-2222-22222222ffff', 100_000), []);

			// with no radius every other case comes back, nearest first, still one per case and
			// never the site's own - the fixture's three ahead of any seeded case
			const others = await findOtherCases(dbClient, ids.site);
			assert.deepEqual(
				others.filter((other) => other.caseReference.startsWith('NN')).map((other) => [other.id, other.caseReference]),
				[
					[ids.touching, 'NN000003'],
					[ids.near, 'NN000002'],
					[ids.far, 'NN000004']
				]
			);
			assert.ok(others.every((other) => other.caseReference !== 'NN000001'));
			assert.deepEqual(await findOtherCases(dbClient, '22222222-2222-2222-2222-22222222ffff'), []);

			// drawn from their simplified geometry, for those touching the map's window
			const window = square(-35.1, 44.9);
			window.coordinates[0] = [
				[-35.1, 44.9],
				[-34.9, 44.9],
				[-34.9, 45.1],
				[-35.1, 45.1],
				[-35.1, 44.9]
			];
			const geometries = await getCaseBoundaryDisplayGeometries(dbClient, [ids.near, ids.far.toUpperCase()], window);
			assert.deepEqual([...geometries.keys()], [ids.near]);
			assert.equal(geometries.get(ids.near)?.type, 'Polygon');
			assert.deepEqual(await getCaseBoundaryDisplayGeometries(dbClient, [], window), new Map());
			// with no window - a case added by hand from further away - the far one is drawn too
			const anywhere = await getCaseBoundaryDisplayGeometries(dbClient, [ids.near, ids.far]);
			assert.deepEqual([...anywhere.keys()].toSorted(), [ids.near, ids.far.toLowerCase()].toSorted());
		} finally {
			await cleanupCases();
		}
	});
});
