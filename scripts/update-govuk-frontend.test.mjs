import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { importModule, runModule } from './script-process.mjs';
import { updateGovukFrontend } from './update-govuk-frontend.mjs';

const scriptPath = fileURLToPath(new URL('./update-govuk-frontend.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function packageJson({ installed, override, raw }) {
	const body = {
		dependencies: installed === undefined ? {} : { 'govuk-frontend': installed },
		overrides: override === undefined ? {} : { '@defra/interactive-map': { 'govuk-frontend': override } }
	};
	return raw ?? JSON.stringify(body);
}

describe('updateGovukFrontend', () => {
	test('notes a missing override and a missing install', () => {
		const logs = [];
		const commands = [];
		updateGovukFrontend({
			execFileSync: (_command, args) => {
				commands.push(args);
				return '6.6.0\n';
			},
			readFileSync: () => packageJson({}),
			writeFileSync: () => {
				throw new Error('no write');
			},
			log: (message) => logs.push(message)
		});
		assert.match(logs[0], /\(not installed\) -> 6\.6\.0/);
		assert.match(logs[1], /nothing to sync/);
		assert.deepEqual(commands.at(-1), ['run', 'build', '--workspace', 'identify-consultees-manage']);
	});

	test('leaves an override that already matches', () => {
		const logs = [];
		updateGovukFrontend({
			execFileSync: () => '6.6.0',
			readFileSync: () => packageJson({ installed: '^6.6.0', override: '^6.6.0' }),
			writeFileSync: () => {
				throw new Error('no write');
			},
			log: (message) => logs.push(message)
		});
		assert.match(logs[1], /already \^6\.6\.0/);
	});

	test('rewrites a stale override and refuses a package.json it cannot edit', () => {
		const writes = [];
		const commands = [];
		let reads = 0;
		updateGovukFrontend({
			execFileSync: (_command, args) => {
				commands.push(args);
				if (args[0] === 'view') return '6.7.0';
				return '';
			},
			readFileSync: () => {
				reads += 1;
				if (reads < 4) return packageJson({ installed: '^6.7.0', override: '^6.6.0' });
				return '{\n  "dependencies": { "govuk-frontend": "^6.7.0" },\n  "overrides": { "@defra/interactive-map": { "govuk-frontend": "^6.6.0" } }\n}\n';
			},
			writeFileSync: (_file, contents) => writes.push(contents),
			log: () => undefined
		});
		assert.match(writes[0], /\^6\.7\.0/);
		assert.ok(commands.some((args) => args.length === 1 && args[0] === 'install'));

		let failingReads = 0;
		assert.throws(
			() =>
				updateGovukFrontend({
					execFileSync: () => '6.7.0',
					readFileSync: () => {
						failingReads += 1;
						if (failingReads < 4) return packageJson({ installed: '^6.7.0', override: '^1.0.0' });
						return '{"dependencies":{"govuk-frontend":"^6.7.0"}}';
					},
					writeFileSync: () => {
						throw new Error('should not write');
					},
					log: () => undefined
				}),
			/could not update/
		);
	});
});

describe('running as a script', () => {
	test('does nothing when imported and updates through mocked npm', () => {
		assert.equal(importModule(scriptPath, repoRoot).status, 0);
		const result = runModule(
			scriptPath,
			`mock.module('node:child_process', { namedExports: { execFileSync: () => '6.6.0\\n' } });
			mock.module('node:fs', { namedExports: {
				readFileSync: () => '{"dependencies":{"govuk-frontend":"^6.6.0"}}',
				writeFileSync: () => {}
			} });`,
			repoRoot
		);
		assert.equal(result.status, 0, result.stderr);
	});
});
