import { runBuild } from '@planning-inspectorate/core/util';
import { cp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBuildConfig } from '../app/config.ts';
import { fingerprintAndCompressStaticAssets } from './fingerprint-assets.ts';
import { emitFingerprintedStyleCss } from './minify-assets.ts';
import { copyDefraVendorEntryAssets, writeVendorCompressionSidecars } from './vendor-assets.ts';

export type BuildDeps = {
	runBuild: typeof runBuild;
	loadBuildConfig: typeof loadBuildConfig;
	emitFingerprintedStyleCss: typeof emitFingerprintedStyleCss;
	rm: typeof rm;
	mkdir: typeof mkdir;
	cp: typeof cp;
	copyDefraVendorEntryAssets: typeof copyDefraVendorEntryAssets;
	fingerprintAndCompressStaticAssets: typeof fingerprintAndCompressStaticAssets;
	writeVendorCompressionSidecars: typeof writeVendorCompressionSidecars;
	createRequire: typeof createRequire;
};

/** Copies, fingerprints and compresses the manage app's static assets. */
export async function executeBuild(deps: BuildDeps): Promise<void> {
	const require = deps.createRequire(import.meta.url);
	// resolves to <root>/node_modules/govuk-frontend/dist/govuk/all.bundle.js then maps to `<root>`
	const repoRoot = path.resolve(require.resolve('govuk-frontend'), '../../../../..');
	// resolves to <root>/node_modules/accessible-autocomplete/dist/*.js then maps to `dist`
	const accessibleAutocompleteRoot = path.resolve(require.resolve('accessible-autocomplete'), '..');

	const config = deps.loadBuildConfig();
	// Do not pass localsFile: pages resolve fingerprinted names from
	// asset-manifest.json at boot. Rewriting config-middleware.ts would create
	// a second copy of hashes in git that drifts from the manifest.
	await deps.runBuild({
		staticDir: config.staticDir,
		srcDir: config.srcDir,
		repoRoot,
		accessibleAutocompleteRoot
	});

	// Replace core's compressed style-{hash}.css with expand → hash(unminified) →
	// lightningcss minify so the style fingerprint matches the minify pipeline.
	await deps.emitFingerprintedStyleCss({
		staticDir: config.staticDir,
		srcDir: config.srcDir,
		repoRoot
	});

	const javascriptsSource = path.join(config.srcDir, 'public', 'javascripts');
	const javascriptsDestination = path.join(config.staticDir, 'javascripts');
	await deps.rm(javascriptsDestination, { recursive: true, force: true });
	await deps.mkdir(javascriptsDestination, { recursive: true });
	await deps.cp(javascriptsSource, javascriptsDestination, {
		recursive: true,
		filter: (source) => !source.endsWith('.test.js')
	});

	// Defra vendor entry points (index.js / index.css) are copied in so the
	// fingerprint pipeline renames them; webpack lazy chunks keep stable names
	// and stay on the /vendor express.static mounts
	await deps.copyDefraVendorEntryAssets(config.staticDir);

	await deps.fingerprintAndCompressStaticAssets(config.staticDir);
	// vendor lazy chunks keep stable names and stay in node_modules, so their
	// sidecars are written beside them - a package update then replaces files
	// and sidecars together and a stale variant can never be served
	await deps.writeVendorCompressionSidecars();
}

export function realBuildDeps(): BuildDeps {
	return {
		runBuild,
		loadBuildConfig,
		emitFingerprintedStyleCss,
		rm,
		mkdir,
		cp,
		copyDefraVendorEntryAssets,
		fingerprintAndCompressStaticAssets,
		writeVendorCompressionSidecars,
		createRequire
	};
}

export async function runBuildEntry(deps: BuildDeps, report: (error: unknown) => void = console.error): Promise<void> {
	try {
		await executeBuild(deps);
	} catch (error) {
		report(error);
		throw error;
	}
}

/** Resolves to the process status for an asset build, including one that fails part way through. */
export async function finishBuild(entry: () => Promise<void> = () => runBuildEntry(realBuildDeps())): Promise<number> {
	try {
		await entry();
		return 0;
	} catch (error) {
		console.error(error);
		return 1;
	}
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	process.exitCode = await finishBuild();
}
