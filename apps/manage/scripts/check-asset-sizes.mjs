/**
 * Fail when a fingerprinted asset outgrows its size budget, or when a manifest
 * entry points at a file that is not on disk.
 *
 * The manifest only lists entry points - vendor webpack chunks etc. ride inside
 * their bundle's budget. Budgets are tripwires, not contracts: each leaves
 * roughly 50% headroom over the current size so a dependency or bundling
 * accident (a whole library pulled into one module) trips loudly, while normal
 * growth does not. Raise one deliberately, with the change justified in the PR.
 *
 * Run after `npm run build` - .static is gitignored so there is nothing to
 * check until a build has produced it.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KIB = 1024;
export const DEFAULT_BUDGET_BYTES = 40 * KIB;

// current sizes: style.css 143KB, accessible-autocomplete 54KB,
// interactive-map.css 52KB, govuk-frontend.min.js 46KB, interactive-map.js 45KB,
// everything else < 30KB
export const BUDGETS = {
	'style.css': 220 * KIB,
	'assets/js/accessible-autocomplete.min.js': 90 * KIB,
	'vendor/interactive-map/css/index.css': 80 * KIB,
	'vendor/interactive-map/js/index.js': 70 * KIB,
	'assets/js/govuk-frontend.min.js': 70 * KIB
};

/**
 * @param {Record<string, string>} assets
 * @param {{ exists: (file: string) => boolean, stat: (file: string) => { size: number } }} fsLike
 * @param {string} staticDir
 */
export function assetSizeFailures(assets, { exists, stat }, staticDir) {
	const failures = [];
	for (const [logical, hashed] of Object.entries(assets)) {
		const absolute = path.join(staticDir, hashed);
		if (!exists(absolute)) {
			failures.push(`${logical}: ${hashed} is missing from ${staticDir}`);
			continue;
		}
		const size = stat(absolute).size;
		const budget = BUDGETS[logical] ?? DEFAULT_BUDGET_BYTES;
		if (size > budget) {
			failures.push(`${logical} (${hashed}): ${(size / KIB).toFixed(1)}KB exceeds its ${budget / KIB}KB budget`);
		}
	}
	return failures;
}

/**
 * @param {{ exists: (file: string) => boolean, readFile: (file: string, encoding: string) => string, stat: (file: string) => { size: number }, manifestPath: string, staticDir: string, error?: (message: string) => void, log?: (message: string) => void }} deps
 */
export function runAssetSizeCheck({
	exists,
	readFile,
	stat,
	manifestPath,
	staticDir,
	error = console.error,
	log = console.log
}) {
	if (!exists(manifestPath)) {
		error(`No ${manifestPath} - run npm run build first.`);
		return 1;
	}

	const manifest = JSON.parse(readFile(manifestPath, 'utf8'));
	const failures = assetSizeFailures(manifest.assets, { exists, stat }, staticDir);
	if (failures.length > 0) {
		error(
			`Asset size problems:\n  ${failures.join('\n  ')}\nShrink the asset or raise its budget in scripts/check-asset-sizes.mjs deliberately.`
		);
		return 1;
	}

	log(`All ${Object.keys(manifest.assets).length} manifest assets present and within size budgets.`);
	return 0;
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const staticDir = path.join(scriptDir, '..', 'src', '.static');
const manifestPath = path.join(staticDir, 'asset-manifest.json');

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	process.exit(
		runAssetSizeCheck({
			exists: (file) => existsSync(file),
			readFile: (file, encoding) => readFileSync(file, encoding),
			stat: (file) => statSync(file),
			manifestPath,
			staticDir
		})
	);
}
