import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lintCommitsSinceMain } from './run-commitlint.mjs';
import { importModule, runModule } from './script-process.mjs';

const scriptPath = fileURLToPath(new URL('./run-commitlint.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

describe('lintCommitsSinceMain', () => {
	test('exits quietly when the branch has no commits of its own', () => {
		for (const output of ['', '\n', ' \n']) {
			const logs = [];
			let status = -1;
			lintCommitsSinceMain({
				execSync: () => output,
				execFileSync: () => {
					throw new Error('no commitlint');
				},
				log: (message) => logs.push(message),
				exit: (code) => {
					status = code;
				}
			});
			assert.equal(status, 0);
			assert.match(logs[0], /nothing to commitlint/);
		}
	});

	test('commitlints from the parent of the first unpushed commit', () => {
		const calls = [];
		lintCommitsSinceMain({
			execSync: () => '+ abcdef\n\n+ deadbeef\n',
			execFileSync: (command, args) => {
				calls.push([command, args]);
				return 'parent-sha\n';
			},
			log: () => undefined,
			exit: () => {
				throw new Error('should not exit early');
			}
		});
		assert.deepEqual(calls[0], ['git', ['rev-parse', 'abcdef^1']]);
		assert.deepEqual(calls[1], ['npx', ['commitlint', '--from=parent-sha']]);
	});
});

describe('running as a script', () => {
	test('does nothing when imported and lints when run', () => {
		assert.equal(importModule(scriptPath, repoRoot).status, 0);
		const result = runModule(
			scriptPath,
			`mock.module('node:child_process', { namedExports: {
				execSync: () => '+ abcdef\\n',
				execFileSync: () => 'parent\\n'
			} });`,
			repoRoot
		);
		assert.equal(result.status, 0, result.stderr);
	});
});
