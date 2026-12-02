/**
 * `npm run check-config`: checks every file in config/ as the app will load it, and says what's
 * wrong - see src/app/config-check.ts. Exits 1 if anything is.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkConfig } from '../src/app/config-check.ts';

/**
 * @param {{ file: string, problems: string[] }[]} results
 * @param {(message: string) => void} [log]
 */
export function reportConfigCheck(results, log = console.log) {
	for (const { file, problems } of results) {
		log(`${problems.length === 0 ? '✔' : '✖'} config/${file}`);
		for (const problem of problems) {
			log(`    ${problem}`);
		}
	}
	const failed = results.filter(({ problems }) => problems.length > 0).length;
	log(failed === 0 ? '\nThe config is valid.' : `\n${failed} of ${results.length} need putting right.`);
	return failed === 0 ? 0 : 1;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	process.exitCode = reportConfigCheck(await checkConfig());
}
