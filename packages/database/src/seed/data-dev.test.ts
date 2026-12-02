import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { defaultSeedIo, seedDev } from './data-dev.ts';

describe('defaultSeedIo', () => {
	test('uses the geojson importers and the console', () => {
		const io = defaultSeedIo();
		assert.equal(typeof io.importConsulteeAreas, 'function');
		assert.equal(typeof io.importCaseBoundaries, 'function');
		assert.equal(io.log, console.log);
	});
});

describe('seedDev', () => {
	test('loads the sample consultee areas and case boundaries in batches of 5', async () => {
		const logs: string[] = [];
		const db = { $disconnect: async () => undefined };
		const areas: unknown[] = [];
		const boundaries: unknown[] = [];
		await seedDev(db as never, {
			importConsulteeAreas: async (client, file, options) => {
				areas.push(client, file, options);
				return 80;
			},
			importCaseBoundaries: async (client, file, options) => {
				boundaries.push(client, file, options);
				return 4;
			},
			log: (message) => logs.push(message)
		});

		assert.equal(areas[0], db);
		assert.match(String(areas[1]), /reference_data\.geojson$/);
		assert.match(String(areas[1]), /setup_database\/sample_data/);
		assert.deepEqual(areas[2], { batchSize: 5 });
		assert.equal(boundaries[0], db);
		assert.match(String(boundaries[1]), /sample_application_boundaries\.geojson$/);
		assert.deepEqual(boundaries[2], { batchSize: 5 });
		assert.deepEqual(logs, ['Loaded 80 consultee areas', 'Loaded 4 case boundaries', 'dev seed complete']);
	});
});
