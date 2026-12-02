import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { importModule, runInNode, runModule } from './script-process.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

describe('runInNode', () => {
	test('returns stdout when the process exits 0', () => {
		const result = runInNode('console.log("hello")', repoRoot, () => 'hello\n');
		assert.equal(result.status, 0);
		assert.equal(result.stdout, 'hello\n');
		assert.equal(result.stderr, '');
	});

	test('returns the child status and output when the process fails', () => {
		const result = runInNode('nope', repoRoot, () => {
			const error = new Error('failed');
			error.status = 4;
			error.stdout = 'out';
			error.stderr = 'err';
			throw error;
		});
		assert.equal(result.status, 4);
		assert.equal(result.stdout, 'out');
		assert.equal(result.stderr, 'err');
	});

	test('uses status 1 and empty output when the failure carries neither', () => {
		const result = runInNode('nope', repoRoot, () => {
			throw new Error('bare');
		});
		assert.equal(result.status, 1);
		assert.equal(result.stdout, '');
		assert.equal(result.stderr, '');
	});

	test('spawns node when no runner is injected', () => {
		const result = runInNode('console.log("spawned")', repoRoot);
		assert.equal(result.status, 0);
		assert.match(result.stdout, /spawned/);
	});
});

describe('importModule and runModule', () => {
	test('imports a module without treating it as the process entry, and runs it when asked', () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'script-process-'));
		const scriptPath = path.join(dir, 'entry.mjs');
		writeFileSync(scriptPath, 'console.log(process.argv[1] ?? "imported");\n');

		const imported = importModule(scriptPath, dir);
		assert.equal(imported.status, 0);
		assert.match(imported.stdout, /imported/);

		const ran = runModule(scriptPath, '', dir);
		assert.equal(ran.status, 0);
		assert.match(ran.stdout, /entry\.mjs/);
	});
});
