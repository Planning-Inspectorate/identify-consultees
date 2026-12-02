import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { finishSeed, realSeedDeps, runSeed } from './seed-dev.ts';

const cliPath = fileURLToPath(new URL('./seed-dev.ts', import.meta.url));
const databaseDir = fileURLToPath(new URL('../..', import.meta.url));

describe('runSeed', () => {
	test('seeds and then disconnects', async () => {
		const events: string[] = [];
		const db = {
			$disconnect: async () => {
				events.push('disconnect');
			}
		};
		await runSeed({
			loadConfig: () => ({ db: 'sqlserver://db' }),
			withExtendedTimeout: (connection, timeoutMs) => {
				events.push(`timeout ${connection} ${timeoutMs}`);
				return 'extended';
			},
			newDatabaseClient: (connection) => {
				events.push(`client ${connection}`);
				return db;
			},
			sampleIo: () => ({
				importConsulteeAreas: async () => 0,
				importCaseBoundaries: async () => 0,
				log: (message: string) => events.push(message)
			}),
			seedDev: async (client, io) => {
				assert.equal(client, db);
				io.log('io');
				events.push('seed');
			},
			error: () => {
				events.push('error');
			}
		});
		assert.deepEqual(events, ['timeout sqlserver://db 120000', 'client extended', 'io', 'seed', 'disconnect']);
	});

	test('logs the error, disconnects, and rethrows when seeding fails', async () => {
		const events: string[] = [];
		const failure = new Error('seed failed');
		await assert.rejects(
			runSeed({
				loadConfig: () => ({ db: 'sqlserver://db' }),
				withExtendedTimeout: (connection) => connection,
				newDatabaseClient: () => ({
					$disconnect: async () => {
						events.push('disconnect');
					}
				}),
				sampleIo: () => ({
					importConsulteeAreas: async () => 0,
					importCaseBoundaries: async () => 0,
					log: () => undefined
				}),
				seedDev: async () => {
					throw failure;
				},
				error: (error) => {
					events.push(error instanceof Error ? error.message : 'other');
				}
			}),
			failure
		);
		assert.deepEqual(events, ['seed failed', 'disconnect']);
		assert.equal(await finishSeed(async () => undefined), 0);
		assert.equal(
			await finishSeed(async () => {
				throw new Error('seed stopped');
			}),
			1
		);
	});
});

describe('running as a script', () => {
	test('does nothing when imported', () => {
		const stdout = execFileSync(
			process.execPath,
			[
				'--experimental-strip-types',
				'--input-type=module',
				'--eval',
				`await import(${JSON.stringify(pathToFileURL(cliPath).href)})`
			],
			{ cwd: databaseDir, encoding: 'utf8' }
		);
		assert.equal(stdout, '');
	});

	test('stops before connecting when the database is not configured', () => {
		assert.equal(typeof realSeedDeps().seedDev, 'function');
		assert.equal(typeof realSeedDeps().sampleIo, 'function');
		const env = { ...process.env };
		delete env.SQL_CONNECTION_STRING;
		assert.throws(
			() =>
				execFileSync(
					process.execPath,
					[
						'--experimental-strip-types',
						'--input-type=module',
						'--eval',
						`process.argv[1] = ${JSON.stringify(cliPath)}; try { await import(${JSON.stringify(pathToFileURL(cliPath).href)}); } catch (error) { console.error(error); process.exitCode = 1; }`
					],
					{ cwd: tmpdir(), env, encoding: 'utf8', timeout: 60_000 }
				),
			/SQL_CONNECTION_STRING is required/
		);
	});
});
