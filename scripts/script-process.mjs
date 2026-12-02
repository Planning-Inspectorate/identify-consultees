import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * Run a module graph in a fresh Node process so an entrypoint's `isMain` block
 * counts towards this process's coverage without executing it in the test process.
 *
 * @param {string} source
 * @param {string} cwd
 * @param {typeof execFileSync} [exec]
 */
export function runInNode(source, cwd, exec = execFileSync) {
	try {
		const stdout = exec(
			process.execPath,
			['--experimental-test-module-mocks', '--experimental-strip-types', '--input-type=module', '--eval', source],
			{ encoding: 'utf8', timeout: 60_000, cwd, env: process.env }
		);
		return { status: 0, stdout, stderr: '' };
	} catch (error) {
		const failure = /** @type {{ status?: number, stdout?: string, stderr?: string }} */ (error);
		return {
			status: failure.status ?? 1,
			stdout: failure.stdout ?? '',
			stderr: failure.stderr ?? ''
		};
	}
}

/**
 * @param {string} scriptPath
 * @param {string} cwd
 */
export function importModule(scriptPath, cwd) {
	const href = pathToFileURL(scriptPath).href;
	return runInNode(`await import(${JSON.stringify(href)})`, cwd);
}

/**
 * @param {string} scriptPath
 * @param {string} prelude module-mock setup, run before the script is imported
 * @param {string} cwd
 */
export function runModule(scriptPath, prelude, cwd) {
	const href = pathToFileURL(scriptPath).href;
	return runInNode(
		`
		const { mock } = await import('node:test');
		${prelude}
		process.argv[1] = ${JSON.stringify(scriptPath)};
		await import(${JSON.stringify(href)});
		`,
		cwd
	);
}
