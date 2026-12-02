import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { runLoadSmoke, timingSummary } from './load-smoke-ruleset.mjs';

function clock() {
	let value = 0;
	return () => {
		value += 10;
		return value;
	};
}

function okResponse() {
	return {
		ok: true,
		status: 200,
		headers: { get: () => null },
		arrayBuffer: async () => new ArrayBuffer(0)
	};
}

describe('timingSummary', () => {
	test('reports percentiles for one sample and for several', () => {
		assert.match(timingSummary([12]), /min 12ms/);
		assert.match(timingSummary([30, 10, 20]), /min 10ms/);
	});
});

describe('runLoadSmoke', () => {
	test('times a fresh session against the local default', async () => {
		const logs = [];
		const requests = [];
		const status = await runLoadSmoke({
			env: {},
			fetch: async (url, options) => {
				requests.push({ url, options });
				return okResponse();
			},
			rulesets: [{ id: 'a' }, { id: 'b' }],
			sampleCaseId: 'case',
			sampleRulesetId: 'sample',
			log: (message) => logs.push(message),
			warn: () => {
				throw new Error('no warning');
			},
			error: () => {
				throw new Error('no error');
			},
			now: clock()
		});
		assert.equal(status, 0);
		assert.equal(requests[0].url, 'http://localhost:8090/consultees/case/report?ruleset=sample');
		assert.deepEqual(requests[0].options.headers, {});
		assert.match(logs[0], /ruleset=sample$/);
		assert.match(logs[1], /each a fresh session/);
		assert.match(logs.at(-1), /min /);
	});

	test('rotates rulesets for a shared session and groups their timings', async () => {
		const logs = [];
		const status = await runLoadSmoke({
			env: {
				LOAD_COOKIE: 'connect.sid=abc',
				LOAD_BASE_URL: 'http://example.test/',
				LOAD_REQUESTS: '3',
				LOAD_CONCURRENCY: '2',
				LOAD_CASE_ID: 'case-2'
			},
			fetch: async () => okResponse(),
			rulesets: [{ id: 'a' }, { id: 'b' }],
			sampleCaseId: 'unused',
			sampleRulesetId: 'unused',
			log: (message) => logs.push(message),
			warn: () => {
				throw new Error('rotation needs no warning');
			},
			error: () => {
				throw new Error('no error');
			},
			now: clock()
		});
		assert.equal(status, 0);
		assert.match(logs[0], /http:\/\/example\.test\/consultees\/case-2\/report\?ruleset=a\|b/);
		assert.match(logs[1], /rotating the ruleset/);
		assert.match(logs.join('\n'), /a \(2\)/);
		assert.match(logs.join('\n'), /b \(1\)/);
	});

	test('warns when a shared session is pinned to one ruleset', async () => {
		const warnings = [];
		await runLoadSmoke({
			env: { LOAD_COOKIE: 'sid', LOAD_RULESET: 'pinned', LOAD_REQUESTS: '2', LOAD_CONCURRENCY: '1' },
			fetch: async () => okResponse(),
			rulesets: [{ id: 'only' }],
			sampleCaseId: 'case',
			sampleRulesetId: 'sample',
			log: () => undefined,
			warn: (message) => warnings.push(message),
			error: () => undefined,
			now: clock()
		});
		assert.match(warnings[0], /drop LOAD_RULESET/);

		warnings.length = 0;
		await runLoadSmoke({
			env: { LOAD_COOKIE: 'sid', LOAD_REQUESTS: '2', LOAD_CONCURRENCY: '1' },
			fetch: async () => okResponse(),
			rulesets: [{ id: 'only' }],
			sampleCaseId: 'case',
			sampleRulesetId: 'sample',
			log: () => undefined,
			warn: (message) => warnings.push(message),
			error: () => undefined,
			now: clock()
		});
		assert.match(warnings[0], /only one ruleset is configured/);
	});

	test('counts sign-in redirects, other failures, and thrown requests', async () => {
		const errors = [];
		const responses = [
			{
				ok: false,
				status: 302,
				headers: { get: () => '/auth/signin?next=' },
				arrayBuffer: async () => new ArrayBuffer(0)
			},
			{ ok: false, status: 500, headers: { get: () => '/error' }, arrayBuffer: async () => new ArrayBuffer(0) },
			{ ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) }
		];
		let status = await runLoadSmoke({
			env: { LOAD_REQUESTS: '3', LOAD_CONCURRENCY: '1', LOAD_RULESET: 'pinned' },
			fetch: async () => responses.shift(),
			rulesets: [{ id: 'a' }],
			sampleCaseId: 'case',
			sampleRulesetId: 'sample',
			log: () => undefined,
			warn: () => undefined,
			error: (message) => errors.push(message),
			now: clock()
		});
		assert.equal(status, 1);
		assert.match(errors[0], /HTTP 302 -> \/auth\/signin/);
		assert.match(errors[0], /HTTP 500 -> \/error/);
		assert.match(errors[0], /HTTP 404$/);
		assert.match(errors[1], /1 redirected to sign-in/);

		errors.length = 0;
		status = await runLoadSmoke({
			env: { LOAD_REQUESTS: '3', LOAD_CONCURRENCY: '1' },
			fetch: async () => {
				const error = new Error('socket');
				error.cause = { message: 'reset' };
				throw error;
			},
			rulesets: [{ id: 'a' }],
			sampleCaseId: 'case',
			sampleRulesetId: 'sample',
			log: () => undefined,
			warn: () => undefined,
			error: (message) => errors.push(message),
			now: clock()
		});
		assert.match(errors[0], /reset/);
		assert.equal(errors.length, 1);

		errors.length = 0;
		await runLoadSmoke({
			env: { LOAD_REQUESTS: '1', LOAD_CONCURRENCY: '1' },
			fetch: async () => {
				const error = new Error('plain');
				error.cause = {};
				throw error;
			},
			rulesets: [{ id: 'a' }],
			sampleCaseId: 'case',
			sampleRulesetId: 'sample',
			log: () => undefined,
			warn: () => undefined,
			error: (message) => errors.push(message),
			now: clock()
		});
		assert.match(errors[0], /plain/);
	});
});
