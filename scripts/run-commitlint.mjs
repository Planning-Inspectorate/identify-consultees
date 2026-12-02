#!/usr/bin/env node
/**
 * Lint commits on this branch since it diverged from origin/main.
 * Kept out of package.json so IDE npm task detection is not confused by nested $(...).
 */
import { execFileSync, execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @param {{ execSync: typeof execSync, execFileSync: typeof execFileSync, log?: (message: string) => void, exit?: (code: number) => void }} deps
 */
export function lintCommitsSinceMain({ execSync: run, execFileSync: runFile, log = console.log, exit = process.exit }) {
	const cherryLine = run('git cherry origin/main', { encoding: 'utf8' })
		.trim()
		.split('\n')
		.find((line) => line.length > 0);

	if (!cherryLine) {
		log('No commits ahead of origin/main; nothing to commitlint.');
		exit(0);
		return;
	}

	const firstSha = cherryLine.slice(2).trim();
	const from = runFile('git', ['rev-parse', `${firstSha}^1`], { encoding: 'utf8' }).trim();
	runFile('npx', ['commitlint', `--from=${from}`], { stdio: 'inherit' });
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	lintCommitsSinceMain({ execSync, execFileSync });
}
