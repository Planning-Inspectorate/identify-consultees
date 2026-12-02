#!/usr/bin/env node
/**
 * Install Playwright browsers (and OS deps on Linux).
 *
 * On shared Ubuntu agents, `playwright install --with-deps` races with
 * unattended-upgrades holding /var/lib/dpkg/lock-frontend and fails with
 * apt exit code 100. Wait for the lock / apt processes before installing,
 * and repair any damage a killed upgrade left: dpkg --configure -a finishes
 * half-configured packages, apt-get -f install resolves dependency versions
 * that were never fetched (apt then refuses everything with "unmet
 * dependencies" until they are).
 */
import { spawnSync } from 'node:child_process';
import { platform } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BROWSERS = ['chromium', 'firefox', 'webkit'];
/**
 * unattended-upgrades can hold the dpkg locks for minutes on a cold shared agent, so be patient:
 * ~2 minutes total (24 × 5s) of polite waiting before attempting install anyway - apt's own lock
 * timeout below covers the longer tail.
 */
const MAX_LOCK_WAIT_ATTEMPTS = 24;
const LOCK_POLL_SECONDS = 5;
/**
 * apt 1.9+ supports DPkg::Lock::Timeout: make apt-get itself block on the dpkg lock (up to 10
 * minutes per attempt) instead of exiting 100 the moment the lock is held. The install's internal
 * apt-get inherits it via a drop-in in apt.conf.d.
 */
const APT_LOCK_TIMEOUT_SECONDS = 600;
/**
 * If the lock is held past both waits the install still fails - wait again and retry rather than
 * failing the job outright.
 */
const MAX_INSTALL_ATTEMPTS = 3;

/**
 * @param {{ platform: () => NodeJS.Platform, spawnSync: typeof spawnSync }} deps
 */
export function linuxAptBusy({ platform: platformOf, spawnSync: spawn }) {
	if (platformOf() !== 'linux') {
		return false;
	}

	const checks = [
		['fuser', ['/var/lib/dpkg/lock-frontend']],
		['fuser', ['/var/lib/dpkg/lock']],
		['fuser', ['/var/cache/apt/archives/lock']],
		['pgrep', ['-x', 'unattended-upgr']],
		['pgrep', ['-x', 'apt-get']],
		['pgrep', ['-x', 'dpkg']]
	];

	return checks.some(([command, args]) => {
		const result = spawn(command, args, { encoding: 'utf8' });
		return result.status === 0;
	});
}

/**
 * @param {{ platform: () => NodeJS.Platform, isBusy: () => boolean, spawnSync: typeof spawnSync, log?: (message: string) => void, warn?: (message: string) => void, maxAttempts?: number }} deps
 */
export function waitForAptLock({
	platform: platformOf,
	isBusy,
	spawnSync: spawn,
	log = console.log,
	warn = console.warn,
	maxAttempts = MAX_LOCK_WAIT_ATTEMPTS
}) {
	if (platformOf() !== 'linux') {
		return;
	}

	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		if (!isBusy()) {
			if (attempt > 1) {
				log('dpkg/apt lock released; continuing Playwright install.');
			}
			return;
		}
		log(`Waiting for dpkg/apt lock (unattended-upgrades)... (${attempt}/${maxAttempts})`);
		spawn('sleep', [String(LOCK_POLL_SECONDS)], { stdio: 'ignore' });
	}

	warn('Timed out waiting for dpkg/apt lock; attempting Playwright install anyway.');
}

/**
 * Write a drop-in so the apt-get playwright shells out to waits on the dpkg lock itself rather
 * than erroring under it. Needs passwordless sudo (present on the CI agents, which already run
 * playwright's deps install as root); skipped everywhere else.
 *
 * @param {{ platform: () => NodeJS.Platform, spawnSync: typeof spawnSync, log?: (message: string) => void, warn?: (message: string) => void }} deps
 */
export function configureAptLockTimeout({
	platform: platformOf,
	spawnSync: spawn,
	log = console.log,
	warn = console.warn
}) {
	if (platformOf() !== 'linux') {
		return;
	}

	const dropIn = '/etc/apt/apt.conf.d/99-ci-dpkg-lock-timeout';
	const result = spawn('sudo', ['-n', 'tee', dropIn], {
		input: `DPkg::Lock::Timeout "${APT_LOCK_TIMEOUT_SECONDS}";\n`,
		encoding: 'utf8',
		stdio: ['pipe', 'ignore', 'inherit']
	});
	if (result.status === 0) {
		log(`Configured apt to wait up to ${APT_LOCK_TIMEOUT_SECONDS}s on the dpkg lock.`);
	} else {
		warn('Could not configure the apt dpkg lock timeout - relying on the pre-install wait and retries.');
	}
}

/**
 * A killed unattended-upgrades leaves dpkg with work it cannot finish alone: packages
 * unpacked-but-unconfigured (--configure -a) or a metapackage waiting on dependency
 * versions apt never fetched (-f install, which also removes what cannot be satisfied).
 * Until both run, every apt-get exits 100 - playwright's included. Needs passwordless
 * sudo (present on the CI agents); `sudo -n` skips silently everywhere else.
 *
 * @param {{ platform: () => NodeJS.Platform, spawnSync: typeof spawnSync }} deps
 */
export function repairDpkg({ platform: platformOf, spawnSync: spawn }) {
	if (platformOf() !== 'linux') {
		return;
	}

	for (const args of [
		['dpkg', '--configure', '-a'],
		['apt-get', '-y', '-f', 'install']
	]) {
		spawn('sudo', ['-n', ...args], { stdio: 'inherit' });
	}
}

/**
 * @param {{ platform?: () => NodeJS.Platform, spawnSync?: typeof spawnSync, env?: NodeJS.ProcessEnv, log?: (message: string) => void, warn?: (message: string) => void, maxAttempts?: number, configureAptLockTimeout?: () => void, waitForAptLock?: () => void, repairDpkg?: () => void, linuxAptBusy?: () => boolean }} [options]
 */
export function installPlaywright(options = {}) {
	const platformOf = options.platform ?? platform;
	const spawn = options.spawnSync ?? spawnSync;
	const env = options.env ?? process.env;
	const log = options.log ?? console.log;
	const warn = options.warn ?? console.warn;
	const maxAttempts = options.maxAttempts ?? MAX_INSTALL_ATTEMPTS;
	const configure =
		options.configureAptLockTimeout ??
		(() => configureAptLockTimeout({ platform: platformOf, spawnSync: spawn, log, warn }));
	const wait =
		options.waitForAptLock ??
		(() =>
			waitForAptLock({
				platform: platformOf,
				spawnSync: spawn,
				log,
				warn,
				isBusy: () => linuxAptBusy({ platform: platformOf, spawnSync: spawn })
			}));
	const repair = options.repairDpkg ?? (() => repairDpkg({ platform: platformOf, spawnSync: spawn }));
	const busy = options.linuxAptBusy ?? (() => linuxAptBusy({ platform: platformOf, spawnSync: spawn }));

	configure();
	wait();
	repair();

	// CI runs every project headless, where the chromium headless shell is enough - skip
	// the ~190MB full-Chrome download there. Local installs keep it for headed debugging.
	const shellOnly = Boolean(env.CI || env.TF_BUILD);
	let status = 1;
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		const args = ['playwright', 'install', '--with-deps'];
		if (shellOnly) {
			args.push('--only-shell');
		}
		const result = spawn('npx', [...args, ...BROWSERS], {
			stdio: 'inherit',
			env,
			shell: false
		});
		status = result.status ?? 1;
		if (status === 0 || attempt === maxAttempts || !busy()) {
			break;
		}
		warn(`Playwright install failed while the apt lock was held; retrying (${attempt}/${maxAttempts})...`);
		wait();
	}
	return status;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	process.exit(installPlaywright());
}
