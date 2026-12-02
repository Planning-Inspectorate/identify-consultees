import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	bindProcessSignal,
	boot,
	exitOnFailure,
	finishBoot,
	realBootDeps,
	startListening,
	waitForRedisReady
} from './server.ts';

const serverPath = fileURLToPath(new URL('./server.ts', import.meta.url));
const manageRoot = fileURLToPath(new URL('..', import.meta.url));

function appDouble(port: unknown = 4321) {
	const settings = new Map<string, unknown>([
		['http-port', port],
		['env', 'test']
	]);
	let listened = -1;
	return {
		settings,
		listened: () => listened,
		set: (key: string, value: unknown) => {
			settings.set(key, value);
		},
		get: (key: string) => settings.get(key),
		listen: (nextPort: number, onListening: () => void) => {
			listened = nextPort;
			onListening();
		}
	};
}

describe('waitForRedisReady', () => {
	test('returns immediately when there is no client or it is already ready', async () => {
		const pause = async () => {
			throw new Error('should not wait');
		};
		await waitForRedisReady({ logger: { info() {}, warn() {} } }, pause);
		await waitForRedisReady({ redisClient: null, logger: { info() {}, warn() {} } }, pause);
		await waitForRedisReady({ redisClient: {}, logger: { info() {}, warn() {} } }, pause);
		await waitForRedisReady(
			{ redisClient: { fullClient: { isReady: true } }, logger: { info() {}, warn() {} } },
			pause
		);
	});

	test('waits until the client becomes ready', async () => {
		const client = { isReady: false };
		const pauses: number[] = [];
		await waitForRedisReady(
			{ redisClient: { fullClient: client }, logger: { info() {}, warn() {} } },
			async (ms) => {
				pauses.push(ms);
				client.isReady = true;
			},
			() => 0
		);
		assert.deepEqual(pauses, [100]);
	});

	test('warns and continues when redis is still offline at the deadline', async () => {
		const warnings: string[] = [];
		let clock = 0;
		await waitForRedisReady(
			{
				redisClient: { fullClient: { isReady: false } },
				logger: {
					info() {},
					warn: (message) => {
						warnings.push(String(message));
					}
				}
			},
			async () => {
				clock = 20_000;
			},
			() => clock
		);
		assert.deepEqual(warnings, ['Redis was not ready after 15s waiting at startup - starting anyway']);
	});
});

describe('startListening', () => {
	test('trusts one proxy hop, listens, and skips optional startup hooks', () => {
		const app = appDouble();
		const messages: string[] = [];
		const signals: string[] = [];
		startListening(
			app,
			{
				logger: {
					info: (message) => messages.push(message),
					warn() {}
				}
			},
			{ httpPort: 4321 },
			{
				startScheduledCbosImport: () => undefined,
				startCbosSubscriber: () => {
					throw new Error('subscriber should not start');
				},
				onSignal: (signal) => signals.push(signal)
			}
		);
		assert.equal(app.settings.get('trust proxy'), 1);
		assert.equal(app.settings.get('http-port'), 4321);
		assert.equal(app.listened(), 4321);
		assert.deepEqual(messages, ['Server is running at http://localhost:4321 in test mode']);
		assert.deepEqual(signals, []);
	});

	test('falls back to the configured port when the app does not store one', () => {
		const app = appDouble('unset');
		app.set = () => undefined;
		startListening(
			app,
			{ logger: { info() {}, warn() {} } },
			{ httpPort: 2500 },
			{
				startScheduledCbosImport: () => undefined,
				startCbosSubscriber: () => ({ close: async () => undefined }),
				onSignal() {}
			}
		);
		assert.equal(app.listened(), 2500);
	});

	test('stops the scheduled import and closes the subscriber on SIGTERM', async () => {
		const app = appDouble();
		const signals: { signal: string; listener: () => void }[] = [];
		let stopped = false;
		let closed = false;
		const warnings: unknown[] = [];
		startListening(
			app,
			{
				logger: {
					info() {},
					warn: (fields) => warnings.push(fields)
				}
			},
			{ httpPort: 1, cbosSubscriber: { namespace: 'ns', topic: 'topic', subscription: 'sub' } },
			{
				startScheduledCbosImport: () => () => {
					stopped = true;
				},
				startCbosSubscriber: () => ({
					close: async () => {
						closed = true;
					}
				}),
				onSignal: (signal, listener) => signals.push({ signal, listener })
			}
		);
		assert.equal(signals.length, 2);
		signals[0]?.listener();
		assert.equal(stopped, true);
		signals[1]?.listener();
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(closed, true);
		assert.deepEqual(warnings, []);

		const failing = appDouble();
		const failingSignals: { listener: () => void }[] = [];
		startListening(
			failing,
			{
				logger: {
					info() {},
					warn: (fields) => warnings.push(fields)
				}
			},
			{ httpPort: 1, cbosSubscriber: { namespace: 'ns', topic: 'topic', subscription: 'sub' } },
			{
				startScheduledCbosImport: () => undefined,
				startCbosSubscriber: () => ({
					close: async () => {
						throw new Error('busy');
					}
				}),
				onSignal: (_signal, listener) => failingSignals.push({ listener })
			}
		);
		failingSignals[0]?.listener();
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(warnings.length, 1);
		assert.equal((warnings[0] as { error: Error }).error.message, 'busy');
	});
});

describe('boot', () => {
	test('serves once redis is ready and registers the process signal', async () => {
		const app = appDouble();
		const signals: string[] = [];
		await boot({
			loadConfig: () =>
				({ httpPort: 9 }) as ReturnType<typeof realBootDeps>['loadConfig'] extends () => infer R ? R : never,
			Service: class {
				logger = { info() {}, warn() {} };
				redisClient = { fullClient: { isReady: true } };
			} as unknown as ReturnType<typeof realBootDeps>['Service'],
			sleep: async () => undefined,
			prepareStaticAssetServing: async () => undefined,
			createApp: () => app as unknown as ReturnType<ReturnType<typeof realBootDeps>['createApp']>,
			startScheduledCbosImport: () => undefined,
			startCbosSubscriber: () => ({ close: async () => undefined }),
			onSignal: (signal) => signals.push(signal)
		});
		assert.equal(app.listened(), 9);
		assert.deepEqual(signals, []);
		assert.equal(typeof realBootDeps().Service, 'function');

		let signalled = false;
		bindProcessSignal('SIGWINCH', () => {
			signalled = true;
		});
		process.emit('SIGWINCH');
		assert.equal(signalled, true);
		assert.equal(await finishBoot(async () => undefined), 0);
		assert.equal(
			await finishBoot(async () => {
				throw new Error('boot stopped');
			}),
			1
		);
	});
});

describe('exitOnFailure', () => {
	test('exits with the status of a failed boot', () => {
		const codes: number[] = [];
		exitOnFailure(1, (code) => codes.push(code));
		assert.deepEqual(codes, [1]);
	});

	test('does not exit after a successful boot', () => {
		exitOnFailure(0, () => {
			throw new Error('should not exit');
		});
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
				`await import(${JSON.stringify(pathToFileURL(serverPath).href)})`
			],
			{ cwd: manageRoot, encoding: 'utf8' }
		);
		assert.equal(stdout, '');
	});

	test('exits non-zero before listening when the environment is incomplete', () => {
		const env = { ...process.env };
		delete env.SESSION_SECRET;
		assert.throws(
			() =>
				execFileSync(
					process.execPath,
					[
						'--experimental-strip-types',
						'--input-type=module',
						'--eval',
						`process.argv[1] = ${JSON.stringify(serverPath)}; await import(${JSON.stringify(pathToFileURL(serverPath).href)});`
					],
					{ cwd: tmpdir(), env, encoding: 'utf8', timeout: 60_000 }
				),
			(error: { status?: number; stderr?: string }) => {
				assert.equal(error.status, 1);
				assert.match(String(error.stderr), /SESSION_SECRET is required/);
				return true;
			}
		);
	});
});
