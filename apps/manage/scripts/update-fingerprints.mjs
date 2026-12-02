/**
 * `npm run update-fingerprints` / `npm run check-fingerprints` (--check):
 * run the full asset build, then verify every LOCALS_ASSET_BINDINGS entry is
 * present in `src/.static/asset-manifest.json` with the fingerprinted file on
 * disk. Pages resolve hashes from that manifest at boot — there are no
 * committed hashed literals in config-middleware.ts to regenerate.
 *
 * The fingerprinted filenames are content hashes of the *built* files, so this
 * always runs the full asset build (src/util/build.ts).
 */
import { spawnSync } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAssetManifest, missingManifestBindings } from '../src/util/fingerprint-assets.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {{ spawnSync: typeof spawnSync, execPath: string, appRoot: string, argv: string[], loadAssetManifest: typeof loadAssetManifest, missingManifestBindings: typeof missingManifestBindings, access: typeof access, error?: (message: string) => void, log?: (message: string) => void }} deps
 */
export async function checkFingerprints({
	spawnSync: spawn,
	execPath,
	appRoot: root,
	argv,
	loadAssetManifest: loadManifest,
	missingManifestBindings: missingBindings,
	access: accessFile,
	error = console.error,
	log = console.log
}) {
	const staticDir = path.join(root, 'src', '.static');
	const checkOnly = argv.includes('--check');

	const build = spawn(execPath, ['src/util/build.ts'], { cwd: root, stdio: 'inherit' });
	if (build.status !== 0) {
		return build.status ?? 1;
	}

	const manifest = loadManifest(staticDir);
	const missing = await missingBindings(staticDir, manifest);
	if (missing.length) {
		error(
			`\nAsset manifest is incomplete after a fresh build — missing or on-disk-absent bindings:\n` +
				`  ${missing.join(', ')}\n` +
				'Fix the build so every LOCALS_ASSET_BINDINGS logical path is fingerprinted into asset-manifest.json.'
		);
		return 1;
	}

	try {
		await accessFile(path.join(staticDir, 'asset-manifest.json'));
	} catch {
		error('\nasset-manifest.json missing after build.');
		return 1;
	}

	if (checkOnly) {
		log('\nAsset manifest includes every bound path with files on disk — fingerprints OK.');
		return 0;
	}

	log(
		'\nAsset build complete. Pages resolve fingerprinted names from src/.static/asset-manifest.json at boot — nothing to commit for hashes.'
	);
	return 0;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	process.exit(
		await checkFingerprints({
			spawnSync,
			execPath: process.execPath,
			appRoot,
			argv: process.argv,
			loadAssetManifest,
			missingManifestBindings,
			access
		})
	);
}
