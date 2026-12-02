#!/usr/bin/env node
/**
 * Run nodemon for local develop, treating Ctrl+C / SIGTERM as a clean exit
 * so npm does not print a lifecycle script failure (exit code 130/143).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {number | null} code
 * @param {NodeJS.Signals | null} signal
 */
export function isCleanShutdown(code, signal) {
	return signal === 'SIGINT' || signal === 'SIGTERM' || code === 130 || code === 143;
}

/**
 * @param {{ spawn: typeof spawn, platform: NodeJS.Platform, on: (signal: NodeJS.Signals, listener: () => void) => void, exit: (code: number) => void, error: (error: unknown) => void, appRoot: string }} deps
 */
export function startDevServer({ spawn: spawnProcess, platform, on, exit, error, appRoot: root }) {
	// start builds the assets on every restart, so the build outputs it writes —
	// src/.static and the fingerprinted names in src/util/config-middleware.ts —
	// must not count as source changes or every restart would trigger another
	const child = spawnProcess(
		'npx',
		[
			'nodemon',
			'--watch',
			'src',
			'--ext',
			'js,ts,scss,html,njk',
			'--ignore',
			'src/.static',
			'--ignore',
			'src/util/config-middleware.ts',
			'--exec',
			'npm run start'
		],
		{
			cwd: root,
			stdio: 'inherit',
			shell: platform === 'win32'
		}
	);

	const forwardSignal = (signal) => {
		if (!child.killed) {
			child.kill(signal);
		}
	};

	on('SIGINT', () => {
		forwardSignal('SIGINT');
	});
	on('SIGTERM', () => {
		forwardSignal('SIGTERM');
	});

	child.on('error', (spawnError) => {
		error(spawnError);
		exit(1);
	});

	child.on('exit', (code, signal) => {
		if (isCleanShutdown(code, signal)) {
			exit(0);
			return;
		}
		exit(code ?? 1);
	});
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	startDevServer({
		spawn,
		platform: process.platform,
		on: process.on.bind(process),
		exit: process.exit,
		error: console.error,
		appRoot
	});
}
