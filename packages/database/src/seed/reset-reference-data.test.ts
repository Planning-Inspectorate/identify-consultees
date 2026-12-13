import { BlobServiceClient } from '@azure/storage-blob';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PrismaClient } from '../client/client.ts';
import type { ResetDatabase, ResetFiles } from './reset-reference-data.ts';
import {
	BLOB_RESET_FILES,
	main,
	parseResetArgs,
	ResetError,
	resetReferenceData,
	sqlResetDatabase
} from './reset-reference-data.ts';

function fakeDatabase(quarters = ['2026Q3', '2026Q4']) {
	const calls: string[] = [];
	const db: ResetDatabase = {
		quarters: async () => quarters,
		clearQuarter: async (quarter) => {
			calls.push(`clear ${quarter}`);
			return 100;
		},
		clearLoadLog: async () => {
			calls.push('load log');
			return 5;
		},
		clearCaseBoundaries: async () => {
			calls.push('case boundaries');
			return 280;
		}
	};
	return { db, calls };
}

function fakeFiles(names: string[]) {
	const removed: string[] = [];
	const files: ResetFiles = {
		list: async () => names.map((name) => ({ name })),
		remove: async (name) => void removed.push(name)
	};
	return { files, removed };
}

describe('parseResetArgs', () => {
	test('needs the environment, and its name typed again to confirm, in any case', () => {
		assert.deepEqual(parseResetArgs(['--environment=Test', '--confirm=test']), {
			environment: 'Test',
			caseBoundaries: false
		});
		assert.deepEqual(parseResetArgs(['--environment= Prod ', '--confirm=Prod', '--case-boundaries']), {
			environment: 'Prod',
			caseBoundaries: true
		});
	});

	test('refuses a confirmation that is missing or names another environment, or an unknown option', () => {
		assert.throws(() => parseResetArgs(['--environment=Prod']), /Type the environment's name, Prod, to confirm/);
		assert.throws(() => parseResetArgs(['--environment=Prod', '--confirm=Test']), ResetError);
		assert.throws(() => parseResetArgs(['--confirm=Prod']), /Say which environment/);
		assert.throws(() => parseResetArgs(['--environment=Test', '--confirm=Test', '--all']), /"--all" isn't an option/);
	});
});

describe('resetReferenceData', () => {
	test('deletes every file, empties every quarter and the load log, and keeps the case boundaries', async () => {
		const { db, calls } = fakeDatabase();
		const { files, removed } = fakeFiles(['20261211_energy.geojson', 'notes.txt']);
		const lines: string[] = [];

		await resetReferenceData(db, files, { environment: 'Test', caseBoundaries: false }, (line) => lines.push(line));

		assert.deepEqual(removed, ['20261211_energy.geojson', 'notes.txt']);
		assert.deepEqual(calls, ['clear 2026Q3', 'clear 2026Q4', 'load log']);
		assert.deepEqual(lines, [
			"Resetting Test's reference data",
			'Deleted 2 files from blob storage',
			'Emptied 2026Q3: 100 consultee areas',
			'Emptied 2026Q4: 100 consultee areas',
			'Cleared the load log: 5 loads',
			'Done. Load the reference data again to use the environment.'
		]);
	});

	test('deletes the case boundaries too when asked', async () => {
		const { db, calls } = fakeDatabase([]);
		const lines: string[] = [];
		await resetReferenceData(db, fakeFiles([]).files, { environment: 'Dev', caseBoundaries: true }, (line) =>
			lines.push(line)
		);
		assert.deepEqual(calls, ['load log', 'case boundaries']);
		assert.ok(lines.includes("Deleted 280 case boundaries - CBOS's next import brings them back"));
	});
});

/** A database client that answers as one holding a 2026Q4 dataset. */
function fakeClient() {
	return {
		$queryRaw: async (strings: TemplateStringsArray) => {
			const sql = strings.join(' ');
			if (sql.includes('base_object_name')) {
				return [{ baseObjectName: '[dbo].[consultee_area_2026Q4]' }];
			}
			if (sql.includes('sys.tables')) {
				return [{ name: 'consultee_area_2026Q4', rows: 5 }];
			}
			return [];
		},
		$executeRaw: mock.fn(async () => 0),
		$disconnect: mock.fn(async () => {})
	};
}

describe('sqlResetDatabase', () => {
	test('answers from, and clears, the database', async () => {
		const client = fakeClient();
		const db = sqlResetDatabase(client as unknown as PrismaClient);

		assert.deepEqual(await db.quarters(), ['2026Q4']);
		assert.equal(await db.clearQuarter('2026Q4'), 0);
		assert.equal(await db.clearLoadLog(), 0);
		assert.equal(await db.clearCaseBoundaries(), 0);
		const statements = client.$executeRaw.mock.calls.map((call) =>
			(call.arguments[0] as TemplateStringsArray).join('?')
		);
		assert.ok(statements.some((sql) => sql.includes('DELETE FROM reference_data_load')));
	});
});

describe('BLOB_RESET_FILES', () => {
	test('deletes a file from the container BLOB_STORE_HOST and BLOB_STORE_CONTAINER name', async () => {
		const deleteBlob = mock.fn(async () => ({}));
		const getContainerClient = mock.method(BlobServiceClient.prototype, 'getContainerClient', () => ({ deleteBlob }));
		const saved = { host: process.env.BLOB_STORE_HOST, container: process.env.BLOB_STORE_CONTAINER };
		process.env.BLOB_STORE_HOST = 'https://example.blob.core.windows.net/';
		process.env.BLOB_STORE_CONTAINER = 'consultees-data';
		try {
			await BLOB_RESET_FILES.remove('20261211_energy.geojson');
			assert.equal(getContainerClient.mock.calls[0].arguments[0], 'consultees-data');
			assert.deepEqual(deleteBlob.mock.calls[0].arguments, ['20261211_energy.geojson']);
		} finally {
			getContainerClient.mock.restore();
			for (const [key, value] of [
				['BLOB_STORE_HOST', saved.host],
				['BLOB_STORE_CONTAINER', saved.container]
			] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});

describe('main', () => {
	test("resets what it's asked against the database it opens, then closes it", async () => {
		const client = fakeClient();
		const { files, removed } = fakeFiles(['20261211_energy.geojson']);
		const lines: string[] = [];
		await main(
			['--environment=Test', '--confirm=Test'],
			() => client as unknown as PrismaClient,
			files,
			(line) => lines.push(line)
		);
		assert.deepEqual(removed, ['20261211_energy.geojson']);
		assert.ok(lines.includes('Emptied 2026Q4: 0 consultee areas'));
		assert.equal(client.$disconnect.mock.callCount(), 1);
	});

	test('refuses before opening the database when the confirmation is wrong', async () => {
		const connect = mock.fn(() => fakeClient() as unknown as PrismaClient);
		await assert.rejects(main(['--environment=Prod', '--confirm=Test'], connect, fakeFiles([]).files), ResetError);
		assert.equal(connect.mock.callCount(), 0);
	});
});

// the isMain block only runs as a script, so this spawns the real CLI in a child process - child
// coverage still counts towards this file's numbers
const cliPath = fileURLToPath(new URL('./reset-reference-data.ts', import.meta.url));

describe('running as a script', () => {
	test('fails, deleting nothing, when the confirmation is wrong', () => {
		try {
			execFileSync(process.execPath, ['--experimental-strip-types', cliPath, '--environment=Prod', '--confirm=Test'], {
				encoding: 'utf8',
				stdio: 'pipe'
			});
			assert.fail('expected the reset to exit non-zero');
		} catch (error) {
			const failure = error as { status: number; stderr: string };
			assert.equal(failure.status, 1);
			assert.match(failure.stderr, /Type the environment's name, Prod, to confirm - nothing was deleted/);
		}
	});

	test('opens the database, then stops - deleting nothing - when blob storage is not configured', () => {
		const env = { ...process.env, SQL_CONNECTION_STRING: 'sqlserver://localhost:1;database=none;user=sa;password=x' };
		delete env.BLOB_STORE_HOST;
		delete env.BLOB_STORE_CONTAINER;
		try {
			execFileSync(process.execPath, ['--experimental-strip-types', cliPath, '--environment=Dev', '--confirm=Dev'], {
				env,
				encoding: 'utf8',
				stdio: 'pipe'
			});
			assert.fail('expected the reset to exit non-zero');
		} catch (error) {
			const failure = error as { status: number; stderr: string };
			assert.equal(failure.status, 1);
			assert.match(failure.stderr, /BLOB_STORE_HOST and BLOB_STORE_CONTAINER are required/);
		}
	});

	test('does nothing when imported rather than run as a script', () => {
		const stdout = execFileSync(
			process.execPath,
			['--input-type=module', '--eval', `await import(${JSON.stringify(pathToFileURL(cliPath).href)})`],
			{ encoding: 'utf8' }
		);
		assert.equal(stdout, '');
	});
});
