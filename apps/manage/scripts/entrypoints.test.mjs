import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { importModule, runModule } from '../../../scripts/script-process.mjs';
import { BUDGETS, DEFAULT_BUDGET_BYTES, assetSizeFailures, runAssetSizeCheck } from './check-asset-sizes.mjs';
import { reportConfigCheck } from './check-config.mjs';
import { startE2eServer } from './e2e-server.mjs';
import { isCleanShutdown, startDevServer } from './run-dev.mjs';
import { frontendCoverageArguments, runFrontendCoverage } from './run-frontend-coverage.mjs';
import { checkFingerprints } from './update-fingerprints.mjs';

const manageRoot = fileURLToPath(new URL('..', import.meta.url));
const script = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url));

function serverDouble() {
	return {
		close(callback) {
			callback();
		},
		listen(_port, _host, callback) {
			callback();
		}
	};
}

describe('reportConfigCheck', () => {
	test('prints a tick for a valid file and a cross with its problems', () => {
		const lines = [];
		assert.equal(
			reportConfigCheck(
				[
					{ file: 'ok.yaml', problems: [] },
					{ file: 'bad.yaml', problems: ['missing id', 'bad row'] }
				],
				(line) => lines.push(line)
			),
			1
		);
		assert.deepEqual(lines, [
			'✔ config/ok.yaml',
			'✖ config/bad.yaml',
			'    missing id',
			'    bad row',
			'\n1 of 2 need putting right.'
		]);
	});

	test('reports a valid config', () => {
		const lines = [];
		assert.equal(
			reportConfigCheck([{ file: 'ok.yaml', problems: [] }], (line) => lines.push(line)),
			0
		);
		assert.equal(lines.at(-1), '\nThe config is valid.');
	});
});

describe('asset sizes', () => {
	test('reports a missing manifest, a missing file, and both budget outcomes', () => {
		const logs = [];
		assert.equal(
			runAssetSizeCheck({
				exists: () => false,
				readFile: () => {
					throw new Error('unread');
				},
				stat: () => ({ size: 1 }),
				manifestPath: '/missing.json',
				staticDir: '/static',
				error: (message) => logs.push(message),
				log: (message) => logs.push(message)
			}),
			1
		);
		assert.match(logs[0], /No \/missing\.json/);

		const staticDir = '/static';
		const files = new Map([[path.join(staticDir, 'present.css'), 100]]);
		const failures = assetSizeFailures(
			{
				'style.css': 'missing.css',
				'other.js': 'present.css',
				'assets/js/govuk-frontend.min.js': 'govuk.js'
			},
			{
				exists: (file) => files.has(file),
				stat: (file) => ({
					size: file.endsWith('govuk.js') ? BUDGETS['assets/js/govuk-frontend.min.js'] + 1 : files.get(file)
				})
			},
			staticDir
		);
		assert.match(failures[0], /style.css: missing.css is missing/);
		assert.equal(failures.length, 2);
		assert.match(failures[1], /govuk-frontend.min.js/);

		const within = assetSizeFailures(
			{ 'notes.js': 'notes.js' },
			{ exists: () => true, stat: () => ({ size: DEFAULT_BUDGET_BYTES }) },
			staticDir
		);
		assert.deepEqual(within, []);
		const overDefault = assetSizeFailures(
			{ 'notes.js': 'notes.js' },
			{ exists: () => true, stat: () => ({ size: DEFAULT_BUDGET_BYTES + 1 }) },
			staticDir
		);
		assert.match(overDefault[0], /40KB budget/);

		const lines = [];
		assert.equal(
			runAssetSizeCheck({
				exists: () => true,
				readFile: () => JSON.stringify({ assets: { 'notes.js': 'notes.js' } }),
				stat: () => ({ size: 10 }),
				manifestPath: '/manifest.json',
				staticDir,
				error: (message) => lines.push(message),
				log: (message) => lines.push(message)
			}),
			0
		);
		assert.match(lines[0], /All 1 manifest assets/);
		assert.equal(
			runAssetSizeCheck({
				exists: (file) => file.endsWith('manifest.json'),
				readFile: () => JSON.stringify({ assets: { 'style.css': 'missing.css' } }),
				stat: () => ({ size: 10 }),
				manifestPath: '/static/manifest.json',
				staticDir,
				error: (message) => lines.push(message),
				log: () => {
					throw new Error('should report the failure');
				}
			}),
			1
		);
		assert.match(lines[1], /Asset size problems/);
	});
});

describe('e2e servers', () => {
	test('listens on the given port and shuts down when signalled', async () => {
		{
			const signals = {};
			const exits = [];
			const logs = [];
			let disconnects = 0;
			const service = {
				db: {
					$disconnect: async () => {
						disconnects += 1;
					}
				},
				assetsStaticDir: '/assets',
				logger: null
			};
			const shutdown = startE2eServer({
				env: { E2E_PORT: '8123' },
				createServer: () => serverDouble(),
				createService: () => service,
				createApp: (created) => created,
				ManageService: class {
					constructor(_config, runner) {
						assert.equal(runner, 'runner');
						return service;
					}
				},
				addLocalsConfiguration: () => 'locals',
				createStaticAssetsMiddleware: (dir) => `static:${dir}`,
				createBaseApp: (options) => options,
				mockLogger: () => 'logger',
				adminMultipartRoutes: ['/admin'],
				configureNunjucks: () => undefined,
				buildAuthRateLimiter: () => 'limiter',
				buildRouter: (created, options) => ({ created, options }),
				buildContentSecurityPolicyDirectives: (options) => options,
				buildManageTestConfig: (authDisabled) => ({ authDisabled }),
				buildDatabaseRulesetRunner: () => 'runner',
				on: (signal, listener) => {
					signals[signal] = listener;
				},
				exit: (code) => exits.push(code),
				log: (message) => logs.push(message)
			});
			assert.match(logs[0], /127\.0\.0\.1:8123/);
			await signals.SIGINT();
			await signals.SIGTERM();
			assert.deepEqual(exits, [0, 0]);
			assert.ok(disconnects >= 2);
			await shutdown();
		}
	});

	test('uses port 8091 and ignores a disconnect failure', async () => {
		const closed = {
			db: {
				$disconnect: async () => {
					throw new Error('already closed');
				}
			},
			assetsStaticDir: '/assets',
			logger: null
		};
		const shutdown = startE2eServer({
			env: {},
			createServer: () => serverDouble(),
			createService: () => closed,
			createApp: (service) => service,
			on: () => undefined,
			exit: () => undefined,
			log: () => undefined
		});
		await shutdown();
	});
});

describe('run-dev', () => {
	test('treats interrupt codes as a clean shutdown', () => {
		assert.equal(isCleanShutdown(null, 'SIGINT'), true);
		assert.equal(isCleanShutdown(null, 'SIGTERM'), true);
		assert.equal(isCleanShutdown(130, null), true);
		assert.equal(isCleanShutdown(143, null), true);
		assert.equal(isCleanShutdown(1, null), false);
	});

	test('forwards signals, uses a shell on Windows, and maps the child exit', () => {
		for (const platform of ['linux', 'win32']) {
			const child = new EventEmitter();
			const killed = [];
			child.kill = (signal) => {
				killed.push(signal);
				return true;
			};
			child.killed = false;
			const exits = [];
			const errors = [];
			const signals = {};
			startDevServer({
				spawn: (command, args, options) => {
					assert.equal(command, 'npx');
					assert.ok(args.includes('nodemon'));
					assert.equal(options.shell, platform === 'win32');
					assert.equal(options.cwd, '/app');
					return child;
				},
				platform,
				on: (signal, listener) => {
					signals[signal] = listener;
				},
				exit: (code) => exits.push(code),
				error: (error) => errors.push(error),
				appRoot: '/app'
			});
			signals.SIGINT();
			child.killed = true;
			signals.SIGTERM();
			assert.deepEqual(killed, ['SIGINT']);
			child.emit('error', new Error('nodemon missing'));
			child.emit('exit', 0, null);
			child.emit('exit', null, null);
			child.emit('exit', 130, null);
			assert.equal(errors[0].message, 'nodemon missing');
			assert.deepEqual(exits, [1, 0, 1, 0]);
		}
	});
});

describe('fingerprints', () => {
	test('stops when the build fails, including a missing status', async () => {
		assert.equal(
			await checkFingerprints({
				spawnSync: () => ({ status: 2 }),
				execPath: 'node',
				appRoot: '/app',
				argv: [],
				loadAssetManifest: () => {
					throw new Error('unread');
				},
				missingManifestBindings: async () => [],
				access: async () => undefined
			}),
			2
		);
		assert.equal(
			await checkFingerprints({
				spawnSync: () => ({}),
				execPath: 'node',
				appRoot: '/app',
				argv: [],
				loadAssetManifest: () => {
					throw new Error('unread');
				},
				missingManifestBindings: async () => [],
				access: async () => undefined
			}),
			1
		);
	});

	test('reports missing bindings, a missing manifest, and both success messages', async () => {
		const logs = [];
		const error = (message) => logs.push(message);
		const log = (message) => logs.push(message);
		const base = {
			spawnSync: () => ({ status: 0 }),
			execPath: 'node',
			appRoot: '/app',
			loadAssetManifest: () => ({ assets: {} }),
			error,
			log
		};
		assert.equal(
			await checkFingerprints({
				...base,
				argv: [],
				missingManifestBindings: async () => ['style.css'],
				access: async () => undefined
			}),
			1
		);
		assert.match(logs[0], /style.css/);
		assert.equal(
			await checkFingerprints({
				...base,
				argv: ['--check'],
				missingManifestBindings: async () => [],
				access: async () => {
					throw new Error('ENOENT');
				}
			}),
			1
		);
		assert.match(logs.at(-1), /asset-manifest.json missing/);
		assert.equal(
			await checkFingerprints({
				...base,
				argv: ['--check'],
				missingManifestBindings: async () => [],
				access: async () => undefined
			}),
			0
		);
		assert.match(logs.at(-1), /fingerprints OK/);
		assert.equal(
			await checkFingerprints({
				...base,
				argv: [],
				missingManifestBindings: async () => [],
				access: async () => undefined
			}),
			0
		);
		assert.match(logs.at(-1), /nothing to commit for hashes/);
	});
});

describe('frontend coverage runner', () => {
	test('includes application source and manage scripts, and returns the child status', () => {
		const args = frontendCoverageArguments('/manage');
		assert.ok(args.some((arg) => arg.includes(`${path.sep}src/**`)));
		assert.ok(args.some((arg) => arg.includes(`${path.sep}scripts/**/*.mjs`)));
		assert.ok(args.some((arg) => arg.includes(`${path.sep}e2e${path.sep}fixtures.ts`)));
		assert.equal(
			args.some((arg) => arg.includes('server.ts')),
			false
		);

		const calls = [];
		assert.equal(
			runFrontendCoverage({
				spawnSync: (command, commandArgs, options) => {
					calls.push({ command, commandArgs, options });
					return { status: 0 };
				},
				execPath: 'node',
				env: { CI: 'true' },
				manageRoot: '/manage'
			}),
			0
		);
		assert.equal(calls[0].options.cwd, '/manage');
		assert.equal(calls[0].options.env.CI, 'true');
		assert.equal(
			runFrontendCoverage({
				spawnSync: () => ({ status: 3 }),
				execPath: 'node',
				env: {},
				manageRoot: '/manage'
			}),
			3
		);
		assert.equal(
			runFrontendCoverage({
				spawnSync: () => ({}),
				execPath: 'node',
				env: {},
				manageRoot: '/manage'
			}),
			1
		);
	});
});

describe('script entrypoints', () => {
	test('do not run their main block when imported', () => {
		for (const name of [
			'check-config.mjs',
			'check-asset-sizes.mjs',
			'e2e-server.mjs',
			'run-dev.mjs',
			'update-fingerprints.mjs',
			'run-frontend-coverage.mjs',
			'load-smoke-ruleset.mjs',
			'playwright-install.mjs'
		]) {
			const imported = importModule(script(name), manageRoot);
			assert.equal(imported.status, 0, imported.stderr);
		}
	});

	test('runs each entry with its process collaborators mocked', () => {
		const cases = [
			['check-config.mjs', ''],
			[
				'check-asset-sizes.mjs',
				`mock.module('node:fs', { namedExports: {
					existsSync: () => true,
					readFileSync: () => JSON.stringify({ assets: { 'notes.js': 'notes.js' } }),
					statSync: () => ({ size: 10 })
				} });`
			],
			['e2e-server.mjs', 'process.env.E2E_PORT = "0"; process.env.E2E_EXIT_AFTER_LISTEN = "1";'],
			[
				'run-dev.mjs',
				`const { EventEmitter } = await import('node:events');
				mock.module('node:child_process', { namedExports: { spawn: () => {
					const child = new EventEmitter();
					child.kill = () => true;
					child.killed = false;
					queueMicrotask(() => child.emit('exit', 0, null));
					return child;
				} } });`
			],
			[
				'update-fingerprints.mjs',
				`mock.module('node:child_process', { namedExports: { spawnSync: () => ({ status: 1 }) } });`
			],
			[
				'run-frontend-coverage.mjs',
				`mock.module('node:child_process', { namedExports: { spawnSync: () => ({ status: 0 }) } });`
			],
			[
				'load-smoke-ruleset.mjs',
				`delete process.env.LOAD_COOKIE;
				delete process.env.LOAD_RULESET;
				delete process.env.LOAD_BASE_URL;
				process.env.LOAD_REQUESTS = '1';
				process.env.LOAD_CONCURRENCY = '1';
				globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) });`
			],
			[
				'playwright-install.mjs',
				`mock.module('node:child_process', { namedExports: { spawnSync: () => ({ status: 0 }) } });`
			]
		];
		for (const [name, prelude] of cases) {
			const result = runModule(script(name), prelude, manageRoot);
			const expected = name === 'update-fingerprints.mjs' ? 1 : 0;
			assert.equal(result.status, expected, `${name}\n${result.stderr}`);
		}

		const failedSmoke = runModule(
			script('load-smoke-ruleset.mjs'),
			`delete process.env.LOAD_COOKIE;
			delete process.env.LOAD_RULESET;
			process.env.LOAD_REQUESTS = '1';
			process.env.LOAD_CONCURRENCY = '1';
			globalThis.fetch = async () => { throw new Error('offline'); };`,
			manageRoot
		);
		assert.equal(failedSmoke.status, 1, failedSmoke.stderr);
	});
});
