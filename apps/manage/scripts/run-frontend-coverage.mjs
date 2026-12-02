/**
 * Run manage unit tests with a hard 100% line, function and branch gate.
 *
 * This is the only place manage unit tests run in CI: the root `node --test` pass in
 * `test`/`test-coverage` deliberately lists packages and scripts rather
 * than discovering the whole tree, so these files don't run twice.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const manageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {string} root
 */
export function frontendCoverageArguments(root) {
	return [
		'--test',
		'--experimental-test-coverage',
		'--test-coverage-lines=100',
		'--test-coverage-functions=100',
		'--test-coverage-branches=100',
		`--test-coverage-include=${path.join(root, 'src/**')}`,
		`--test-coverage-include=${path.join(root, 'scripts/**/*.mjs')}`,
		`--test-coverage-include=${path.join(root, 'e2e/fixtures.ts')}`,
		`--test-coverage-exclude=${path.join(root, '**/*.test.*')}`,
		`--test-coverage-exclude=${path.join(root, 'e2e/**/*.spec.ts')}`,
		// Local screenshot helper. Gitignored, and outside the repo coverage gate.
		`--test-coverage-exclude=${path.join(root, 'scripts/csp-e2e-server.mjs')}`
	];
}

/**
 * @param {{ spawnSync?: typeof spawnSync, execPath?: string, env?: NodeJS.ProcessEnv, manageRoot?: string }} [options]
 */
export function runFrontendCoverage({
	spawnSync: spawn = spawnSync,
	execPath = process.execPath,
	env = process.env,
	manageRoot: root = manageRoot
} = {}) {
	const result = spawn(execPath, frontendCoverageArguments(root), {
		cwd: root,
		stdio: 'inherit',
		env
	});
	return result.status ?? 1;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	process.exit(runFrontendCoverage());
}
