import { mockLogger } from '@planning-inspectorate/core/testing';
import assert from 'node:assert';
import { describe, it, mock } from 'node:test';
import { configureNunjucks } from '../../../nunjucks.ts';
import { failingRulesetRunner, rulesetRunnerReturning } from '../../../testing/ruleset-runner-stub.ts';
import { buildRulesetPickerPage, buildRulesetPickerSubmit } from './controller.ts';

// a selection entry as the app's URLs carry it - base64url-encoded JSON (see urls.ts's ENCODED_JSON)
const urlParam = (json: string) => Buffer.from(json).toString('base64url');

const realProjectId = '44444444-4444-4444-4444-444444444444';

function realProjectRow() {
	return {
		id: realProjectId,
		geometryType: 'Point',
		caseReference: 'EN010099',
		caseName: 'Real Test Project',
		fileName: null,
		receivedDate: null,
		acceptance: null,
		metadata: '{}',
		geometryWkt: 'POINT(-1.5 52.5)'
	};
}

function summaryDb() {
	return { $queryRaw: mock.fn(async () => [realProjectRow()]) };
}

describe('ruleset picker page', () => {
	it('should render the ruleset radios with the already-chosen ruleset checked', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		const handler = buildRulesetPickerPage({ db: summaryDb() });
		await handler({ params: { caseId: realProjectId }, query: { ruleset: 'england-wales-post-20240430' } }, mockRes);

		assert.strictEqual(mockRes.render.mock.callCount(), 1);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[0], 'views/consultees/ruleset/view.njk');
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.pageHeading, 'Ruleset');
		assert.strictEqual(viewModel.pageCaption, 'Real Test Project');
		assert.strictEqual(viewModel.caseId, realProjectId);
		// back to the boundary page that continued here
		assert.strictEqual(viewModel.backLinkUrl, `/consultees/${realProjectId}`);
		assert.strictEqual(
			viewModel.formAction,
			`/consultees/${realProjectId}/ruleset?ruleset=england-wales-post-20240430`
		);
		assert.ok(viewModel.rulesets.length >= 1);
		const current = viewModel.rulesets.find((ruleset) => ruleset.value === 'england-wales-post-20240430');
		assert.strictEqual(current.checked, true);

		const html = mockRes.render.mock.calls[0].result;
		assert.match(html, /govuk-caption-l">\s*Real Test Project/);
		assert.match(html, /Identify consultees/);
	});

	it('should go back to the check page as it was when changing its ruleset, and post back to say so', async () => {
		const exclude = urlParam(
			'{"i":"m1","c":"Parish, town and community councils","n":"Abbey Parish","r":"Not affected"}'
		);
		const render = async (query: Record<string, unknown>) => {
			const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
			await buildRulesetPickerPage({ db: summaryDb() })({ params: { caseId: realProjectId }, query }, mockRes);
			return mockRes.render.mock.calls[0].arguments[1];
		};
		const changing = await render({ ruleset: 'england-wales-post-20240430', change: 'ruleset', exclude });
		assert.strictEqual(
			changing.backLinkUrl,
			`/consultees/${realProjectId}/report?ruleset=england-wales-post-20240430&exclude=${exclude}`
		);
		assert.strictEqual(
			changing.formAction,
			`/consultees/${realProjectId}/ruleset?ruleset=england-wales-post-20240430&change=ruleset&exclude=${exclude}`
		);
		// still the answer it has, checked
		assert.ok(
			changing.rulesets.find((ruleset: { value: string }) => ruleset.value === 'england-wales-post-20240430').checked
		);
		// a ruleset that isn't one can't be gone back to - back through the journey instead
		const unknown = await render({ ruleset: 'not-a-ruleset', change: 'ruleset' });
		assert.strictEqual(unknown.backLinkUrl, `/consultees/${realProjectId}`);
	});

	it('should not pre-select a radio when no ruleset is selected yet', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn()
		};
		const handler = buildRulesetPickerPage({ db: summaryDb() });
		await handler({ params: { caseId: realProjectId }, query: {} }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.ok(viewModel.rulesets.every((ruleset) => ruleset.checked === false));
		// nothing chosen yet - the form posts back without a ruleset param
		assert.strictEqual(viewModel.formAction, `/consultees/${realProjectId}/ruleset`);
		assert.strictEqual(viewModel.errorSummary, undefined);
	});

	it('should not pre-select a radio when the requested ruleset is unknown', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn()
		};
		const handler = buildRulesetPickerPage({ db: summaryDb() });
		await handler({ params: { caseId: realProjectId }, query: { ruleset: 'not-a-real-ruleset' } }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.ok(viewModel.rulesets.every((ruleset) => ruleset.checked === false));
	});

	it('should carry the QA failRuleset param through the form action', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn()
		};
		const handler = buildRulesetPickerPage({ db: summaryDb() });
		await handler(
			{ params: { caseId: realProjectId }, query: { ruleset: 'england-wales-post-20240430', failRuleset: 'true' } },
			mockRes
		);
		assert.strictEqual(
			mockRes.render.mock.calls[0].arguments[1].formAction,
			`/consultees/${realProjectId}/ruleset?ruleset=england-wales-post-20240430&failRuleset=true`
		);

		// on a first visit, with no other query, the param opens it
		await handler({ params: { caseId: realProjectId }, query: { failRuleset: 'true' } }, mockRes);
		assert.strictEqual(
			mockRes.render.mock.calls[1].arguments[1].formAction,
			`/consultees/${realProjectId}/ruleset?failRuleset=true`
		);
	});

	it('should carry the consultee selection through the form action', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn()
		};
		const handler = buildRulesetPickerPage({ db: summaryDb() });
		const add = JSON.stringify({
			i: '77777777-7777-7777-7777-777777777777',
			c: 'Parish, town and community councils',
			n: 'Test Consultee',
			r: 'Adjacent'
		});
		await handler(
			{
				params: { caseId: realProjectId },
				query: { ruleset: 'england-wales-post-20240430', exclude: 'abc', add }
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.ok(viewModel.formAction.includes('&exclude=abc'));
		assert.ok(viewModel.formAction.includes(`&add=${urlParam(add)}`));
	});

	it('should 404 when caseId is missing', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn()
		};
		const handler = buildRulesetPickerPage({ db: { $queryRaw: mock.fn() } });
		await handler({ params: {}, query: {} }, mockRes);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should 404 for an id that is not a well-formed UUID', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn()
		};
		const handler = buildRulesetPickerPage({ db: { $queryRaw: mock.fn() } });
		await handler({ params: { caseId: 'not-a-uuid' }, query: {} }, mockRes);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should 404 for a well-formed id that matches no project', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn()
		};
		const db = { $queryRaw: mock.fn(async () => []) };
		const handler = buildRulesetPickerPage({ db });
		await handler({ params: { caseId: realProjectId }, query: {} }, mockRes);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});
});

describe('ruleset picker submit', () => {
	it('should redirect to the check page with the chosen ruleset', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn(),
			redirect: mock.fn()
		};
		const handler = buildRulesetPickerSubmit({
			db: summaryDb(),
			logger: mockLogger(),
			rulesetRunner: rulesetRunnerReturning([])
		});
		await handler({ params: { caseId: realProjectId }, body: { ruleset: 'england-wales-post-20240430' } }, mockRes);
		assert.strictEqual(
			mockRes.redirect.mock.calls[0].arguments[0],
			`/consultees/${realProjectId}/report?ruleset=england-wales-post-20240430`
		);
	});

	it('should carry the consultee selection on to the check page', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn(),
			redirect: mock.fn()
		};
		const handler = buildRulesetPickerSubmit({
			db: summaryDb(),
			logger: mockLogger(),
			rulesetRunner: rulesetRunnerReturning([])
		});
		const add = JSON.stringify({ c: 'Parish, town and community councils', n: 'Test Consultee', r: 'Adjacent' });
		await handler(
			{
				params: { caseId: realProjectId },
				query: { exclude: 'abc', add },
				body: { ruleset: 'england-wales-post-20240430' }
			},
			mockRes
		);
		const location = mockRes.redirect.mock.calls[0].arguments[0];
		assert.ok(location.startsWith(`/consultees/${realProjectId}/report?ruleset=england-wales-post-20240430`));
		assert.ok(location.includes('&exclude=abc'));
		assert.ok(location.includes(`&add=${urlParam(add)}`));
	});

	it('should re-render the picker with a validation error when the submitted ruleset is unknown or missing', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn(),
			redirect: mock.fn()
		};
		const handler = buildRulesetPickerSubmit({ db: summaryDb() });
		await handler({ params: { caseId: realProjectId }, body: { ruleset: 'not-a-real-ruleset' } }, mockRes);

		assert.strictEqual(mockRes.render.mock.calls[0].arguments[0], 'views/consultees/ruleset/view.njk');
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(viewModel.errorSummary, [{ text: 'Select a ruleset', href: '#ruleset' }]);
		assert.deepStrictEqual(viewModel.rulesetError, { text: 'Select a ruleset' });
		assert.ok(viewModel.rulesets.every((ruleset) => ruleset.checked === false));

		// and a missing body entirely (no parser on a bare handler call)
		await handler({ params: { caseId: realProjectId } }, mockRes);
		const secondViewModel = mockRes.render.mock.calls[1].arguments[1];
		assert.deepStrictEqual(secondViewModel.errorSummary, [{ text: 'Select a ruleset', href: '#ruleset' }]);
		assert.strictEqual(mockRes.redirect.mock.callCount(), 0);
	});

	it('should re-render the picker with a ruleset failed error if the ruleset fails', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn(),
			redirect: mock.fn()
		};
		const handler = buildRulesetPickerSubmit({
			db: summaryDb(),
			logger: mockLogger(),
			rulesetRunner: failingRulesetRunner()
		});
		const add = JSON.stringify({ c: 'Parish, town and community councils', n: 'Test Consultee', r: 'Adjacent' });
		await handler(
			{
				params: { caseId: realProjectId },
				query: { exclude: 'abc', add },
				body: { ruleset: 'england-wales-post-20240430' }
			},
			mockRes
		);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[0], 'views/consultees/ruleset/view.njk');
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(viewModel.errorSummary, [
			{ text: 'The ruleset could not run, try again', href: '#ruleset' }
		]);
		assert.ok(viewModel.rulesets.every((ruleset) => ruleset.checked === false));
	});

	it('should re-render the picker with a ruleset failed error when failRuleset is given and the QA tools are on', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn(),
			redirect: mock.fn()
		};
		const runner = rulesetRunnerReturning([]);
		const handler = buildRulesetPickerSubmit({
			db: summaryDb(),
			logger: mockLogger(),
			rulesetRunner: runner,
			qaTools: true
		});
		await handler(
			{
				params: { caseId: realProjectId },
				query: { failRuleset: 'true' },
				body: { ruleset: 'england-wales-post-20240430' }
			},
			mockRes
		);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[0], 'views/consultees/ruleset/view.njk');
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(viewModel.errorSummary, [
			{ text: 'The ruleset could not run, try again', href: '#ruleset' }
		]);
		// the run never starts - nothing can rescue it from the session either
		assert.strictEqual(runner.mock.callCount(), 0);
		assert.strictEqual(mockRes.redirect.mock.callCount(), 0);
	});

	it('should run the ruleset normally with the QA tools on but no failRuleset, or the param but the tools off', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn(),
			redirect: mock.fn()
		};
		const qaRunner = rulesetRunnerReturning([]);
		await buildRulesetPickerSubmit({
			db: summaryDb(),
			logger: mockLogger(),
			rulesetRunner: qaRunner,
			qaTools: true
		})({ params: { caseId: realProjectId }, query: {}, body: { ruleset: 'england-wales-post-20240430' } }, mockRes);
		assert.strictEqual(qaRunner.mock.callCount(), 1);
		assert.strictEqual(
			mockRes.redirect.mock.calls[0].arguments[0],
			`/consultees/${realProjectId}/report?ruleset=england-wales-post-20240430`
		);

		// the param is ignored where the flag is off (Training and Prod - the partial services these
		// tests build have no qaTools, like the flag unset)
		const runner = rulesetRunnerReturning([]);
		await buildRulesetPickerSubmit({
			db: summaryDb(),
			logger: mockLogger(),
			rulesetRunner: runner
		})(
			{
				params: { caseId: realProjectId },
				query: { failRuleset: 'true' },
				body: { ruleset: 'england-wales-post-20240430' }
			},
			mockRes
		);
		assert.strictEqual(runner.mock.callCount(), 1);
		assert.strictEqual(mockRes.render.mock.callCount(), 0);
	});

	it('should keep going back to the check page through an error re-render while changing its ruleset', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn(), redirect: mock.fn() };
		await buildRulesetPickerSubmit({ db: summaryDb() })(
			{
				params: { caseId: realProjectId },
				query: { ruleset: 'england-wales-post-20240430', change: 'ruleset' },
				body: {}
			},
			mockRes
		);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(
			viewModel.backLinkUrl,
			`/consultees/${realProjectId}/report?ruleset=england-wales-post-20240430`
		);
		assert.ok(viewModel.formAction.endsWith('&change=ruleset'));
		// nothing was picked, so nothing is checked
		assert.ok(viewModel.rulesets.every((ruleset: { checked: boolean }) => ruleset.checked === false));
	});

	it('should carry the consultee selection through an error re-render', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn(),
			redirect: mock.fn()
		};
		const handler = buildRulesetPickerSubmit({ db: summaryDb() });
		await handler({ params: { caseId: realProjectId }, query: { exclude: 'abc' }, body: {} }, mockRes);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.ok(viewModel.formAction.includes('exclude=abc'));
	});

	it('should 404 when caseId is missing, malformed, or matches no project', async () => {
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn(),
			redirect: mock.fn()
		};
		const handler = buildRulesetPickerSubmit({ db: summaryDb() });
		await handler({ params: {}, body: {} }, mockRes);
		await handler({ params: { caseId: 'not-a-uuid' }, body: {} }, mockRes);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
		assert.strictEqual(mockRes.status.mock.calls[1].arguments[0], 404);

		const missingHandler = buildRulesetPickerSubmit({ db: { $queryRaw: mock.fn(async () => []) } });
		await missingHandler({ params: { caseId: realProjectId }, body: {} }, mockRes);
		assert.strictEqual(mockRes.status.mock.calls[2].arguments[0], 404);
	});
});
