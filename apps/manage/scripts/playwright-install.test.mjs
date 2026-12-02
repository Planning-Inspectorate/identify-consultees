import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
	configureAptLockTimeout,
	installPlaywright,
	linuxAptBusy,
	repairDpkg,
	waitForAptLock
} from './playwright-install.mjs';

const linux = () => 'linux';
const darwin = () => 'darwin';

describe('linuxAptBusy', () => {
	test('is false off Linux and true when any lock check is running', () => {
		const calls = [];
		assert.equal(linuxAptBusy({ platform: darwin, spawnSync: () => ({ status: 0 }) }), false);
		assert.equal(
			linuxAptBusy({
				platform: linux,
				spawnSync: (command) => {
					calls.push(command);
					return { status: 0 };
				}
			}),
			true
		);
		assert.deepEqual(calls, ['fuser']);
		calls.length = 0;
		assert.equal(
			linuxAptBusy({
				platform: linux,
				spawnSync: (command) => {
					calls.push(command);
					return { status: 1 };
				}
			}),
			false
		);
		assert.equal(calls.length, 6);
	});
});

describe('waitForAptLock', () => {
	test('returns immediately off Linux and when the lock is already free', () => {
		let checked = false;
		waitForAptLock({
			platform: darwin,
			isBusy: () => {
				checked = true;
				return true;
			},
			spawnSync: () => ({ status: 0 })
		});
		assert.equal(checked, false);

		const logs = [];
		waitForAptLock({
			platform: linux,
			isBusy: () => false,
			spawnSync: () => {
				throw new Error('no sleep');
			},
			log: (message) => logs.push(message),
			warn: () => {
				throw new Error('no warn');
			},
			maxAttempts: 2
		});
		assert.deepEqual(logs, []);
	});

	test('waits until the lock is released, and warns when it never is', () => {
		const logs = [];
		let busy = true;
		waitForAptLock({
			platform: linux,
			isBusy: () => {
				const current = busy;
				busy = false;
				return current;
			},
			spawnSync: () => ({ status: 0 }),
			log: (message) => logs.push(message),
			warn: () => {
				throw new Error('released in time');
			},
			maxAttempts: 3
		});
		assert.match(logs[0], /Waiting for dpkg\/apt lock/);
		assert.match(logs[1], /lock released/);

		const warnings = [];
		waitForAptLock({
			platform: linux,
			isBusy: () => true,
			spawnSync: () => ({ status: 0 }),
			log: () => undefined,
			warn: (message) => warnings.push(message),
			maxAttempts: 2
		});
		assert.match(warnings[0], /Timed out waiting/);
	});
});

describe('configureAptLockTimeout and repairDpkg', () => {
	test('skips both off Linux', () => {
		configureAptLockTimeout({
			platform: darwin,
			spawnSync: () => {
				throw new Error('no sudo');
			}
		});
		repairDpkg({
			platform: darwin,
			spawnSync: () => {
				throw new Error('no sudo');
			}
		});
	});

	test('writes the apt drop-in and repairs dpkg on Linux', () => {
		const calls = [];
		configureAptLockTimeout({
			platform: linux,
			spawnSync: (command, args, options) => {
				calls.push({ command, args, input: options.input });
				return { status: 0 };
			},
			log: (message) => calls.push(message),
			warn: () => {
				throw new Error('sudo worked');
			}
		});
		assert.equal(calls[0].command, 'sudo');
		assert.match(calls[0].input, /DPkg::Lock::Timeout "600"/);
		assert.match(calls[1], /600s/);

		configureAptLockTimeout({
			platform: linux,
			spawnSync: () => ({ status: null }),
			log: () => {
				throw new Error('should warn');
			},
			warn: (message) => calls.push(message)
		});
		assert.match(calls.at(-1), /Could not configure/);

		const repair = [];
		repairDpkg({
			platform: linux,
			spawnSync: (command, args) => {
				repair.push(args);
				return { status: 1 };
			}
		});
		assert.deepEqual(repair, [
			['-n', 'dpkg', '--configure', '-a'],
			['-n', 'apt-get', '-y', '-f', 'install']
		]);
	});
});

describe('installPlaywright', () => {
	test('stops on the first success, retries while apt is busy, and honours the shell flag', () => {
		const busy = () => false;
		const first = installPlaywright({
			platform: linux,
			spawnSync: () => ({ status: 0 }),
			env: {},
			log: () => undefined,
			warn: () => {
				throw new Error('no retry');
			},
			maxAttempts: 3,
			configureAptLockTimeout: () => undefined,
			waitForAptLock: () => undefined,
			repairDpkg: () => undefined,
			linuxAptBusy: busy
		});
		assert.equal(first, 0);

		const warnings = [];
		let attempt = 0;
		const retried = installPlaywright({
			platform: linux,
			spawnSync: () => ({ status: attempt++ === 0 ? 1 : 0 }),
			env: { CI: 'true' },
			log: () => undefined,
			warn: (message) => warnings.push(message),
			maxAttempts: 3,
			configureAptLockTimeout: () => undefined,
			waitForAptLock: () => undefined,
			repairDpkg: () => undefined,
			linuxAptBusy: () => true
		});
		assert.equal(retried, 0);
		assert.match(warnings[0], /retrying \(1\/3\)/);

		const args = [];
		installPlaywright({
			platform: linux,
			spawnSync: (command, commandArgs) => {
				args.push(commandArgs);
				return {};
			},
			env: { TF_BUILD: '1' },
			log: () => undefined,
			warn: () => undefined,
			maxAttempts: 1,
			configureAptLockTimeout: () => undefined,
			waitForAptLock: () => undefined,
			repairDpkg: () => undefined,
			linuxAptBusy: () => true
		});
		assert.ok(args[0].includes('--only-shell'));
		assert.ok(args[0].includes('webkit'));

		const local = [];
		installPlaywright({
			platform: darwin,
			spawnSync: (_command, commandArgs) => {
				local.push(commandArgs);
				return { status: 1 };
			},
			env: { CI: '', TF_BUILD: '' },
			log: () => undefined,
			warn: () => undefined,
			maxAttempts: 2,
			configureAptLockTimeout: () => undefined,
			waitForAptLock: () => undefined,
			repairDpkg: () => undefined,
			linuxAptBusy: () => false
		});
		assert.equal(local[0].includes('--only-shell'), false);
	});

	test('uses the real lock helpers when they are not injected', () => {
		const commands = [];
		const status = installPlaywright({
			platform: linux,
			spawnSync: (command) => {
				commands.push(command);
				return { status: command === 'npx' ? 0 : 1 };
			},
			env: {},
			log: () => undefined,
			warn: () => undefined,
			maxAttempts: 1
		});
		assert.equal(status, 0);
		assert.ok(commands.includes('sudo'));
		assert.ok(commands.includes('npx'));

		const warnings = [];
		const retried = installPlaywright({
			platform: linux,
			spawnSync: (command) => ({ status: command === 'npx' ? 1 : 0 }),
			env: {},
			log: () => undefined,
			warn: (message) => warnings.push(message),
			maxAttempts: 2,
			configureAptLockTimeout: () => undefined,
			waitForAptLock: () => undefined,
			repairDpkg: () => undefined
		});
		assert.equal(retried, 1);
		assert.match(warnings[0], /retrying \(1\/2\)/);
	});
});
