import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { executeBuild, finishBuild, realBuildDeps, runBuildEntry, type BuildDeps } from './build.ts';

const buildPath = fileURLToPath(new URL('./build.ts', import.meta.url));
const manageRoot = fileURLToPath(new URL('../..', import.meta.url));

function deps(
	overrides: Partial<BuildDeps> = {}
): BuildDeps & { calls: string[]; filter?: (source: string) => boolean } {
	const calls: string[] = [];
	const record = (name: string) => async () => {
		calls.push(name);
	};
	const built: BuildDeps & { calls: string[]; filter?: (source: string) => boolean } = {
		calls,
		runBuild: async (options) => {
			calls.push(`runBuild ${options.repoRoot} ${options.accessibleAutocompleteRoot}`);
		},
		loadBuildConfig: () => ({ staticDir: '/static', srcDir: '/src' }) as ReturnType<BuildDeps['loadBuildConfig']>,
		emitFingerprintedStyleCss: record('style'),
		rm: record('rm'),
		mkdir: record('mkdir'),
		cp: async (_source, _destination, options) => {
			calls.push('cp');
			built.filter = options.filter;
		},
		copyDefraVendorEntryAssets: record('vendor'),
		fingerprintAndCompressStaticAssets: record('fingerprint'),
		writeVendorCompressionSidecars: record('sidecars'),
		createRequire: (() => ({
			resolve: (id: string) =>
				id === 'govuk-frontend'
					? '/modules/govuk-frontend/dist/govuk/all.bundle.js'
					: '/modules/accessible-autocomplete/dist/autocomplete.min.js'
		})) as BuildDeps['createRequire'],
		...overrides
	};
	return built;
}

describe('executeBuild', () => {
	test('runs the asset pipeline and skips test files when copying scripts', async () => {
		const collaborators = deps();
		await executeBuild(collaborators);
		assert.deepEqual(collaborators.calls, [
			`runBuild ${path.resolve('/modules/govuk-frontend/dist/govuk/all.bundle.js', '../../../../..')} ${path.resolve('/modules/accessible-autocomplete/dist/autocomplete.min.js', '..')}`,
			'style',
			'rm',
			'mkdir',
			'cp',
			'vendor',
			'fingerprint',
			'sidecars'
		]);
		assert.equal(collaborators.filter?.('map.js'), true);
		assert.equal(collaborators.filter?.('map.test.js'), false);
	});
});

describe('runBuildEntry', () => {
	test('reports a failed build and rethrows it', async () => {
		const failure = new Error('asset build failed');
		const reported: unknown[] = [];
		await assert.rejects(
			runBuildEntry(
				deps({
					runBuild: async () => {
						throw failure;
					}
				}),
				(error) => reported.push(error)
			),
			failure
		);
		assert.deepEqual(reported, [failure]);
		await runBuildEntry(deps());
	});
});

describe('realBuildDeps', () => {
	test('points at the production build collaborators', async () => {
		const collaborators = realBuildDeps();
		assert.equal(typeof collaborators.runBuild, 'function');
		assert.equal(typeof collaborators.createRequire, 'function');
		assert.equal(typeof collaborators.cp, 'function');
		assert.equal(await finishBuild(async () => undefined), 0);
		assert.equal(
			await finishBuild(async () => {
				throw new Error('build stopped');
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
				`await import(${JSON.stringify(pathToFileURL(buildPath).href)})`
			],
			{ cwd: manageRoot, encoding: 'utf8' }
		);
		assert.equal(stdout, '');
	});

	test('stops when the asset build reports a failure', () => {
		const harness = `
			const { mock } = await import('node:test');
			const real = await import('@planning-inspectorate/core/util');
			mock.module('@planning-inspectorate/core/util', {
				namedExports: { ...real, runBuild: async () => { throw new Error('build stopped'); } }
			});
			process.argv[1] = ${JSON.stringify(buildPath)};
			try {
				await import(${JSON.stringify(pathToFileURL(buildPath).href)});
			} catch (error) {
				console.error(error);
				process.exitCode = 1;
			}
		`;
		assert.throws(
			() =>
				execFileSync(
					process.execPath,
					['--experimental-test-module-mocks', '--experimental-strip-types', '--input-type=module', '--eval', harness],
					{ cwd: manageRoot, encoding: 'utf8', timeout: 60_000 }
				),
			/build stopped/
		);
	});
});
