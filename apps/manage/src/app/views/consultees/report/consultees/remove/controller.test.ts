import { mockLogger } from '@planning-inspectorate/core/testing';
import assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import { describe, it, mock } from 'node:test';
import { configureNunjucks } from '../../../../../nunjucks.ts';
import type { ConsulteeAreaMatchRow } from '../../../../../testing/ruleset-runner-stub.ts';
import { failingRulesetRunner, rulesetRunnerReturning } from '../../../../../testing/ruleset-runner-stub.ts';
import { generateRuleSetError } from '../../../../errors/error-messages.ts';
import { buildReportConsulteeRemovePage, buildReportConsulteeRemoveSubmit } from './controller.ts';

// a selection entry as the app's URLs carry it - base64url-encoded JSON (see urls.ts's ENCODED_JSON)
const urlParam = (json: string) => Buffer.from(json).toString('base64url');

const realProjectId = '44444444-4444-4444-4444-444444444444';
const matchId = '55555555-5555-5555-5555-555555555555';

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

function summaryRow() {
	return {
		id: realProjectId,
		caseReference: 'EN010099',
		caseName: 'Real Test Project',
		receivedDate: null,
		acceptance: null
	};
}

function parishMatchRow(id = matchId, consultee = 'Little Snoring Parish Council') {
	return {
		reasons: [{ type: 'condition' as const, conditionId: 'b_host_parish_town_community_councils' }],
		id,
		geometryType: 'MultiLineString',
		consulteeCategory: 'Parish, town and community councils',
		consultee,
		region: 'East of England',
		metadata: '{}',
		geometryWkt: 'MULTILINESTRING((-1.5 52.5, -1.4 52.6))',
		distanceMetres: 0
	};
}

// `query.add`/`query.exclude` hold the raw param values (Express has already decoded them);
// expected URLs hold the encoded forms
const addJson = (name: string, reason = '', category = 'Parish, town and community councils', id?: string) =>
	JSON.stringify({ ...(id ? { i: id } : {}), c: category, n: name, r: reason });
const manualAddId = '77777777-7777-7777-7777-777777777777';
const removalJson = (
	name: string,
	reason: string,
	id?: string,
	category = 'Parish, town and community councils',
	removedAddition = false
) =>
	JSON.stringify({
		...(id ? { i: id } : {}),
		...(removedAddition ? { a: '1' } : {}),
		c: category,
		n: name,
		r: reason
	});

const parishQuery = { ruleset: 'england-wales-post-20240430', category: 'Parish, town and community councils' };

// rows[0] answers the project lookup; matchRows, if given, is what the ruleset matched - the
// added-consultee path only reads the summary, so dbFor covers it
function dbReturning(rows: unknown[][], matchRows: ConsulteeAreaMatchRow[] = []) {
	let call = 0;
	return {
		matchRows,
		$queryRaw: mock.fn(async () => rows[Math.min(call++, rows.length - 1)] ?? [])
	};
}

function service(db: unknown) {
	return {
		db,
		logger: mockLogger(),
		nearbyConsulteeRadiusMetres: 20_000,
		rulesetRunner: rulesetRunnerReturning((db as { matchRows?: ConsulteeAreaMatchRow[] }).matchRows ?? [])
	};
}

const removePage = (db: unknown) => buildReportConsulteeRemovePage(service(db));
const removeSubmit = (db: unknown) => buildReportConsulteeRemoveSubmit(service(db));

describe('report consultee remove page', () => {
	it('should render the remove-consultee form for a ruleset match target', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		const db = dbReturning([[realProjectRow()]], [parishMatchRow()]);
		await removePage(db)({ params: { caseId: realProjectId }, query: { ...parishQuery, match: matchId } }, mockRes);

		assert.strictEqual(mockRes.render.mock.calls[0].arguments[0], 'views/consultees/report/consultees/remove/view.njk');
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.pageHeading, 'Remove consultee');
		// captioned with its category, as the Add a consultee page is
		assert.strictEqual(viewModel.pageCaption, 'Parish, town and community councils');
		assert.strictEqual(viewModel.consultees.length, 1);
		assert.strictEqual(viewModel.consultees[0].name, 'Little Snoring Parish Council');
		assert.deepStrictEqual(viewModel.consultees[0].identified, [
			'"B" host Parish / Town / Community Councils: intersects the site'
		]);
		assert.strictEqual(
			viewModel.backLinkUrl,
			`/consultees/${realProjectId}/report/consultees?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils`
		);
		assert.strictEqual(
			viewModel.formAction,
			`/consultees/${realProjectId}/report/consultees/remove?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&match=${matchId}`
		);
		assert.strictEqual(viewModel.reasonValue, '');
		assert.strictEqual(viewModel.errorSummary, undefined);

		const html = mockRes.render.mock.calls[0].result;
		assert.match(html, /Remove consultee/);
		assert.match(html, /Little Snoring Parish Council/);
		assert.match(html, /Reason for removing/);
		assert.match(html, /<textarea[^>]*name="reason"/);
		// the reviewed layout: a two-thirds column, a large (not extra-large) heading, a bold label
		assert.match(html, /govuk-grid-column-two-thirds/);
		assert.match(html, /govuk-heading-l/);
		assert.match(html, /govuk-label--m/);
	});

	it('should fall back to the default ruleset when none is given', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		await removePage(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			{ params: { caseId: realProjectId }, query: { category: 'Parish, town and community councils', match: matchId } },
			mockRes
		);
		assert.strictEqual(mockRes.status.mock.callCount(), 0);
		assert.match(mockRes.render.mock.calls[0].arguments[1].formAction, /ruleset=england-wales-post-20240430/);
	});

	it('should render the form for a hand-added consultee target without running the ruleset', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const rulesetRunner = rulesetRunnerReturning([]);
		const db = { $queryRaw: mock.fn(async () => [summaryRow()]) };
		const handler = buildReportConsulteeRemovePage({ ...service(db), rulesetRunner });
		await handler(
			{
				params: { caseId: realProjectId },
				query: {
					...parishQuery,
					add: addJson('Manual Consultee', 'Adjacent landowner', undefined, manualAddId),
					addId: manualAddId
				}
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.consultees[0].name, 'Manual Consultee');
		assert.deepStrictEqual(viewModel.consultees[0].identified, ['Adjacent landowner']);
		assert.match(viewModel.formAction, /addId=77777777-7777-7777-7777-777777777777/);
		assert.strictEqual(rulesetRunner.mock.callCount(), 0);
	});

	it('should spell out NSIPs in the caption, as the add page does', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = { $queryRaw: mock.fn(async () => [summaryRow()]) };
		await removePage(db)(
			{
				params: { caseId: realProjectId },
				query: {
					...parishQuery,
					category: 'NSIPs',
					add: addJson('Neighbouring Solar Farm (EN010200)', 'r', 'NSIPs', manualAddId),
					addId: manualAddId
				}
			},
			mockRes
		);

		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].pageCaption, 'National infrastructure projects');
	});

	it('should render every selected consultee for a bulk removal', async () => {
		const secondMatchId = '66666666-6666-6666-6666-666666666666';
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		const db = dbReturning(
			[[realProjectRow()]],
			[parishMatchRow(), parishMatchRow(secondMatchId, 'Great Snoring Parish Council')]
		);
		await removePage(db)(
			{
				params: { caseId: realProjectId },
				query: {
					...parishQuery,
					match: [matchId, secondMatchId],
					addId: manualAddId,
					add: addJson('Manual Consultee', 'Adjacent landowner', undefined, manualAddId)
				}
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		// the page reads the same as a single removal - the table lists everyone it removes
		assert.strictEqual(viewModel.pageHeading, 'Remove consultee');
		assert.deepEqual(
			viewModel.consultees.map((consultee: { name: string }) => consultee.name),
			['Little Snoring Parish Council', 'Great Snoring Parish Council', 'Manual Consultee']
		);
		// the post target keeps every target param so the submit removes them all
		assert.match(
			viewModel.formAction,
			/match=55555555-5555-5555-5555-555555555555&match=66666666-6666-6666-6666-666666666666&addId=77777777-7777-7777-7777-777777777777/
		);

		const html = mockRes.render.mock.calls[0].result;
		assert.doesNotMatch(html, /Remove consultees/);
		assert.match(html, /Little Snoring Parish Council/);
		assert.match(html, /Great Snoring Parish Council/);
		assert.match(html, /Manual Consultee/);
	});

	it('should 404 a bulk removal when any one target does not resolve', async () => {
		const secondMatchId = '66666666-6666-6666-6666-666666666666';
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		await removePage(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			{ params: { caseId: realProjectId }, query: { ...parishQuery, match: [matchId, secondMatchId] } },
			mockRes
		);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should target every listed consultee for a no-JS select all', async () => {
		const secondMatchId = '66666666-6666-6666-6666-666666666666';
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning(
			[[realProjectRow()]],
			[
				parishMatchRow(),
				parishMatchRow(secondMatchId, 'Great Snoring Parish Council'),
				// not listed on the category page, so not targeted: a nearby-only find
				// (never in the report) and a match in another category
				{
					...parishMatchRow('77777777-7777-7777-7777-777777777777'),
					reasons: [{ type: 'nearby', radiusMetres: 20_000 }]
				},
				{ ...parishMatchRow('88888888-8888-8888-8888-888888888888'), consulteeCategory: 'Hospital' }
			]
		);
		await removePage(db)(
			{
				params: { caseId: realProjectId },
				query: {
					...parishQuery,
					'select-all': 'true',
					add: [
						addJson('Handed-Added Manual Consultee'),
						addJson('Manual Consultee', '', undefined, manualAddId),
						addJson('Other Consultee', '', 'Hospital', '88888888-8888-8888-8888-888888888888')
					]
				}
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.pageHeading, 'Remove consultee');
		assert.deepEqual(
			viewModel.consultees.map((consultee: { name: string }) => consultee.name),
			[
				'Little Snoring Parish Council',
				'Great Snoring Parish Council',
				'Handed-Added Manual Consultee',
				'Manual Consultee'
			]
		);
		// the param is consumed at the boundary - the post target re-lists the targets explicitly
		assert.match(
			viewModel.formAction,
			/match=55555555-5555-5555-5555-555555555555&match=66666666-6666-6666-6666-666666666666&added=0&addId=77777777-7777-7777-7777-777777777777/
		);
		assert.doesNotMatch(viewModel.formAction, /select-all|88888888-8888-8888-8888-888888888888/);
	});

	it('should target an added consultee only once when select all and its row checkbox submit, as a non-JS form submit would receive', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		await removePage(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			{
				params: { caseId: realProjectId },
				query: {
					...parishQuery,
					'select-all': 'true',
					addId: manualAddId,
					add: addJson('Manual Consultee', 'Adjacent landowner', undefined, manualAddId)
				}
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepEqual(
			viewModel.consultees.map((consultee: { name: string }) => consultee.name),
			['Little Snoring Parish Council', 'Manual Consultee']
		);
		assert.strictEqual(viewModel.formAction.match(new RegExp(`addId=${manualAddId}`, 'g'))?.length, 1);
	});

	it('should ignore explicit targets when select all is true, for the non-JS form submit', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		await removePage(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			{
				params: { caseId: realProjectId },
				query: {
					...parishQuery,
					'select-all': 'true',
					match: '99999999-9999-9999-9999-999999999999',
					addId: '99999999-9999-9999-9999-999999999999',
					added: '99',
					add: addJson('Manual Consultee')
				}
			},
			mockRes
		);

		assert.strictEqual(mockRes.status.mock.callCount(), 0);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepEqual(
			viewModel.consultees.map((consultee: { name: string }) => consultee.name),
			['Little Snoring Parish Council', 'Manual Consultee']
		);
		assert.match(viewModel.formAction, new RegExp(`match=${matchId}&added=0`));
		assert.doesNotMatch(viewModel.formAction, /99999999|added=99/);
	});

	it('should target only the consultees still listed for a select all', async () => {
		const secondMatchId = '66666666-6666-6666-6666-666666666666';
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning(
			[[realProjectRow()]],
			[parishMatchRow(), parishMatchRow(secondMatchId, 'Great Snoring Parish Council')]
		);
		await removePage(db)(
			{
				params: { caseId: realProjectId },
				query: { ...parishQuery, 'select-all': 'true', exclude: matchId }
			},
			mockRes
		);
		// the earlier removal is skipped, not an error - the page lists what remains
		assert.deepEqual(
			mockRes.render.mock.calls[0].arguments[1].consultees.map((consultee: { name: string }) => consultee.name),
			['Great Snoring Parish Council']
		);
	});

	it('should 404 a select all when nothing is still listed to remove', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning([[realProjectRow()]], [parishMatchRow()]);
		await removePage(db)(
			{
				params: { caseId: realProjectId },
				query: { ...parishQuery, 'select-all': 'true', exclude: matchId }
			},
			mockRes
		);
		// the one listed consultee is already removed, so nothing is listed to remove
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should send "Remove selected consultees" with nothing ticked back to the category page to be flagged', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn(), redirect: mock.fn() };
		const db = dbReturning([[realProjectRow()]], [parishMatchRow()]);
		await removePage(db)({ params: { caseId: realProjectId }, query: parishQuery }, mockRes);

		// not a missing page - a form-validation failure the category page flags (error=select)
		assert.strictEqual(mockRes.status.mock.callCount(), 0);
		assert.strictEqual(
			mockRes.redirect.mock.calls[0].arguments[0],
			`/consultees/${realProjectId}/report/consultees?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&error=select`
		);

		// the changes made so far ride back with it
		const mockResKept = {
			status: mock.fn(() => mockResKept),
			render: mock.fn(),
			redirect: mock.fn()
		};
		const kept = addJson('Manual Consultee', '', undefined, manualAddId);
		await removePage(db)(
			{
				params: { caseId: realProjectId },
				query: { ...parishQuery, add: kept, exclude: matchId }
			},
			mockResKept
		);
		const location = mockResKept.redirect.mock.calls[0].arguments[0];
		assert.ok(location.includes(`add=${urlParam(kept)}`));
		assert.ok(location.includes(`exclude=${matchId}`));
		assert.ok(location.endsWith('&error=select'));
	});

	it('should resolve a handed-added ID-less addition by its added index', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn(), redirect: mock.fn() };
		const handAdded = addJson('Hand Added Consultee', 'Old link');
		await removePage(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			{
				params: { caseId: realProjectId },
				query: { ...parishQuery, add: handAdded, added: '0' }
			},
			mockRes
		);

		assert.strictEqual(mockRes.status.mock.callCount(), 0);
		assert.strictEqual(mockRes.redirect.mock.callCount(), 0);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.consultees[0].name, 'Hand Added Consultee');
		assert.match(viewModel.formAction, /added=0/);
	});

	it('should resolve an ID-bearing hand-added added index to its stable id target', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn(), redirect: mock.fn() };
		await removePage(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			{
				params: { caseId: realProjectId },
				query: {
					...parishQuery,
					add: addJson('Manual Consultee', 'Old link', undefined, manualAddId),
					added: '0'
				}
			},
			mockRes
		);

		assert.strictEqual(mockRes.redirect.mock.callCount(), 0);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.match(viewModel.formAction, /addId=77777777-7777-7777-7777-777777777777/);
		assert.doesNotMatch(viewModel.formAction, /added=0/);
	});

	for (const [title, query] of [
		['an unknown match id', { ...parishQuery, match: '99999999-9999-9999-9999-999999999999' }],
		['a match already removed', { ...parishQuery, match: matchId, exclude: matchId }],
		[
			'a match in another category',
			{
				...parishQuery,
				category: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
				match: matchId
			}
		],
		[
			'an unknown added id',
			{
				...parishQuery,
				add: addJson('Manual Consultee', '', undefined, manualAddId),
				addId: '99999999-9999-9999-9999-999999999999'
			}
		],
		[
			'an added consultee in another category',
			{
				...parishQuery,
				add: addJson('Other', 'r', 'Hospitals operated by NHS trusts and NHS foundation trusts (England)', manualAddId),
				addId: manualAddId
			}
		],
		['a missing added index', { ...parishQuery, added: '0' }],
		['a non-numeric added index', { ...parishQuery, add: addJson('Manual Consultee'), added: 'abc' }],
		['an out-of-range added index', { ...parishQuery, add: addJson('Manual Consultee'), added: '5' }],
		['an unknown ruleset', { ...parishQuery, ruleset: 'not-a-real-ruleset', match: matchId }]
	] as const) {
		it(`should 404 for ${title}`, async () => {
			const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
			await removePage(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
				{ params: { caseId: realProjectId }, query },
				mockRes
			);
			assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
		});
	}

	it('should 404 for a consultee only the nearby search found - it is not in the report', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const nearbyOnly = { ...parishMatchRow(), reasons: [{ type: 'nearby' as const, radiusMetres: 20_000 }] };
		await removePage(dbReturning([[realProjectRow()]], [nearbyOnly]))(
			{ params: { caseId: realProjectId }, query: { ...parishQuery, match: matchId } },
			mockRes
		);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should 404 when caseId is missing, malformed or matches no project', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const handler = removePage(dbReturning([[realProjectRow()]], [parishMatchRow()]));
		await handler({ params: {}, query: { ...parishQuery, match: matchId } }, mockRes);
		await handler({ params: { caseId: 'not-a-uuid' }, query: { ...parishQuery, match: matchId } }, mockRes);
		await removePage(dbReturning([[]], [parishMatchRow()]))(
			{ params: { caseId: realProjectId }, query: { ...parishQuery, match: matchId } },
			mockRes
		);
		assert.strictEqual(mockRes.status.mock.callCount(), 3);
		for (const call of mockRes.status.mock.calls) {
			assert.strictEqual(call.arguments[0], 404);
		}
	});

	it('should 404 for an added-consultee target when the project is not found', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		await removePage(dbReturning([[]]))(
			{
				params: { caseId: realProjectId },
				query: {
					...parishQuery,
					add: addJson('Manual Consultee', '', undefined, manualAddId),
					addId: manualAddId
				}
			},
			mockRes
		);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should redirect to the service failure page if ruleset fails when a match target cannot be resolved', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		const logger = mockLogger();
		const handler = buildReportConsulteeRemovePage({
			db: dbReturning([[realProjectRow()]]),
			logger,
			nearbyConsulteeRadiusMetres: 20_000,
			rulesetRunner: failingRulesetRunner()
		});
		await handler({ params: { caseId: realProjectId }, query: { ...parishQuery, match: matchId } }, mockRes);

		assert.strictEqual(logger.error.mock.callCount(), 1);
		assert.strictEqual(mockRes.status.mock.callCount(), 1);
		assert.deepStrictEqual(mockRes.status.mock.calls[0].arguments, [500]);
		assert.strictEqual(mockRes.render.mock.callCount(), 1);
		assert.deepStrictEqual(mockRes.render.mock.calls[0].arguments, [
			'views/errors/500.njk',
			generateRuleSetError({
				backLinkUrl:
					'/consultees/44444444-4444-4444-4444-444444444444/report/consultees?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils'
			})
		]);
	});
});

describe('report consultee remove submit', () => {
	it("refuses a removal that would make the report's link too long, on its form", async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data)),
			redirect: mock.fn()
		};
		// random text, which no compression shrinks
		const reason = randomBytes(6_000).toString('base64');
		await removeSubmit(dbReturning([[realProjectRow()]], [parishMatchRow()]))(request({ body: { reason } }), mockRes);

		assert.strictEqual(mockRes.redirect.mock.callCount(), 0);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.match(viewModel.reasonError.text, /This report can't keep any more changes/);
		assert.strictEqual(viewModel.reasonValue, reason);
	});

	const request = (overrides: Record<string, unknown> = {}) => ({
		params: { caseId: realProjectId },
		query: { ...parishQuery, match: matchId },
		body: { reason: 'Outside the search area' },
		...overrides
	});

	it('should record the removal with its reason and return to the category page', async () => {
		const mockRes = { redirect: mock.fn(), render: mock.fn(), status: mock.fn(() => mockRes) };
		await removeSubmit(dbReturning([[realProjectRow()]], [parishMatchRow()]))(request(), mockRes);

		const location = mockRes.redirect.mock.calls[0].arguments[0];
		assert.strictEqual(
			location,
			`/consultees/${realProjectId}/report/consultees?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&exclude=${urlParam(
				removalJson('Little Snoring Parish Council', 'Outside the search area', matchId)
			)}&removed=open`
		);
	});

	it("should ignore saved-entry params an older link carries - there's no save step to go back to", async () => {
		const mockRes = { redirect: mock.fn(), render: mock.fn(), status: mock.fn(() => mockRes) };
		const savedAdd = addJson('Saved Consultee', 'Saved before');
		await removeSubmit(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			request({ query: { ...parishQuery, match: matchId, saved: '1', savedAdd } }),
			mockRes
		);

		const location = mockRes.redirect.mock.calls[0].arguments[0];
		assert.ok(!location.includes('saved'));
		assert.ok(location.endsWith('&removed=open'));
	});

	it('should drop a hand-added consultee’s add param and record the removal', async () => {
		const mockRes = { redirect: mock.fn(), render: mock.fn(), status: mock.fn(() => mockRes) };
		const kept = addJson('Kept Consultee', 'Still borders', undefined, '88888888-8888-8888-8888-888888888888');
		const db = { $queryRaw: mock.fn(async () => [summaryRow()]) };
		const removedAdd = addJson('Manual Consultee');
		await removeSubmit(db)(
			request({
				query: { ...parishQuery, add: [removedAdd, kept], added: '0' },
				body: { reason: 'Added in error' }
			}),
			mockRes
		);

		const location = mockRes.redirect.mock.calls[0].arguments[0];
		// the removal is recorded (with no match id to exclude) and only the kept add remains
		assert.ok(location.includes(`exclude=${urlParam(removalJson('Manual Consultee', 'Added in error'))}`));
		assert.strictEqual(location.includes(urlParam(removedAdd)), false);
		assert.ok(location.includes(`add=${urlParam(kept)}`));
	});

	it('should not exclude a nearby run result when removing its hand-added entry', async () => {
		const mockRes = { redirect: mock.fn(), render: mock.fn(), status: mock.fn(() => mockRes) };
		const nearbyId = '77777777-7777-7777-7777-777777777777';
		const nearbyAdd = JSON.stringify({
			i: nearbyId,
			c: 'Parish, town and community councils',
			n: 'Nearby Parish Council',
			r: 'Borders the site'
		});
		const db = dbReturning(
			[[realProjectRow()]],
			[
				{
					...parishMatchRow(nearbyId, 'Nearby Parish Council'),
					reasons: [{ type: 'nearby' as const, radiusMetres: 20_000 }]
				}
			]
		);

		await removeSubmit(db)(
			request({
				query: { ...parishQuery, add: nearbyAdd, addId: nearbyId },
				body: { reason: 'Added in error' }
			}),
			mockRes
		);

		const location = mockRes.redirect.mock.calls[0].arguments[0];
		assert.ok(
			location.includes(
				`exclude=${urlParam(removalJson('Nearby Parish Council', 'Added in error', nearbyId, undefined, true))}`
			)
		);
		assert.strictEqual(
			location.includes(urlParam(removalJson('Nearby Parish Council', 'Added in error', nearbyId))),
			false
		);
		assert.strictEqual(location.includes(urlParam(nearbyAdd)), false);
	});

	it('should keep earlier removals and adds so any number can be removed one at a time', async () => {
		const mockRes = { redirect: mock.fn(), render: mock.fn(), status: mock.fn(() => mockRes) };
		const earlierRemoval = removalJson('Earlier Consultee', 'Duplicate entry');
		const existingAdd = addJson('Added Consultee', 'Landowner', undefined, '88888888-8888-8888-8888-888888888888');
		await removeSubmit(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			request({ query: { ...parishQuery, match: matchId, exclude: earlierRemoval, add: existingAdd } }),
			mockRes
		);

		const location = mockRes.redirect.mock.calls[0].arguments[0];
		assert.ok(location.includes(`exclude=${urlParam(earlierRemoval)}`));
		assert.ok(
			location.includes(
				`exclude=${urlParam(removalJson('Little Snoring Parish Council', 'Outside the search area', matchId))}`
			)
		);
		assert.ok(location.includes(`add=${urlParam(existingAdd)}`));
	});

	it('should remove every selected consultee in one submit, dropping their adds', async () => {
		const secondMatchId = '66666666-6666-6666-6666-666666666666';
		const mockRes = { redirect: mock.fn(), render: mock.fn(), status: mock.fn(() => mockRes) };
		const db = {
			matchRows: [parishMatchRow(), parishMatchRow(secondMatchId, 'Great Snoring Parish Council')],
			$queryRaw: mock.fn(async () => [realProjectRow()])
		};
		const kept = addJson('Kept Consultee', 'Still borders', undefined, '88888888-8888-8888-8888-888888888888');
		const removedAdd = addJson('Manual Consultee', 'Adjacent landowner', undefined, manualAddId);
		await buildReportConsulteeRemoveSubmit(service(db))(
			request({
				query: {
					...parishQuery,
					match: [matchId, secondMatchId],
					addId: manualAddId,
					add: [kept, removedAdd]
				}
			}),
			mockRes
		);

		const location = mockRes.redirect.mock.calls[0].arguments[0];
		for (const [name, id] of [
			['Little Snoring Parish Council', matchId],
			['Great Snoring Parish Council', secondMatchId]
		] as const) {
			assert.ok(location.includes(`exclude=${urlParam(removalJson(name, 'Outside the search area', id))}`));
		}
		// the added consultee's removal is recorded and its add param dropped; the kept one stays
		assert.ok(
			location.includes(
				`exclude=${urlParam(removalJson('Manual Consultee', 'Outside the search area', manualAddId, undefined, true))}`
			)
		);
		assert.ok(location.includes(`add=${urlParam(kept)}`));
		assert.strictEqual(location.includes(urlParam(removedAdd)), false);
		assert.ok(location.endsWith('&removed=open'));
	});

	it('should remove every listed consultee for a no-JS select all', async () => {
		const secondMatchId = '66666666-6666-6666-6666-666666666666';
		const mockRes = { redirect: mock.fn(), render: mock.fn(), status: mock.fn(() => mockRes) };
		const db = {
			matchRows: [parishMatchRow(), parishMatchRow(secondMatchId, 'Great Snoring Parish Council')],
			$queryRaw: mock.fn(async () => [realProjectRow()])
		};
		const kept = addJson('Kept Consultee', 'Still borders', 'Hospital', '88888888-8888-8888-8888-888888888888');
		const removedAdd = addJson('Manual Consultee', 'Adjacent landowner', undefined, manualAddId);
		await buildReportConsulteeRemoveSubmit(service(db))(
			request({
				query: {
					...parishQuery,
					'select-all': 'true',
					add: [removedAdd, kept]
				}
			}),
			mockRes
		);

		const location = mockRes.redirect.mock.calls[0].arguments[0];
		for (const [name, id] of [
			['Little Snoring Parish Council', matchId],
			['Great Snoring Parish Council', secondMatchId]
		] as const) {
			assert.ok(location.includes(`exclude=${urlParam(removalJson(name, 'Outside the search area', id))}`));
		}
		// the added consultee's removal is recorded and its add param dropped; the
		// other category's add isn't a target, so it survives
		assert.ok(
			location.includes(
				`exclude=${urlParam(removalJson('Manual Consultee', 'Outside the search area', manualAddId, undefined, true))}`
			)
		);
		assert.ok(location.includes(`add=${urlParam(kept)}`));
		assert.strictEqual(location.includes(urlParam(removedAdd)), false);
		assert.ok(location.endsWith('&removed=open'));
	});

	it('should ask for one reason for the whole bulk removal', async () => {
		const secondMatchId = '66666666-6666-6666-6666-666666666666';
		const mockRes = { render: mock.fn(), redirect: mock.fn(), status: mock.fn(() => mockRes) };
		const db = dbReturning(
			[[realProjectRow()]],
			[parishMatchRow(), parishMatchRow(secondMatchId, 'Great Snoring Parish Council')]
		);
		await removeSubmit(db)(
			request({
				query: { ...parishQuery, match: [matchId, secondMatchId] },
				body: { reason: ' ' }
			}),
			mockRes
		);
		assert.strictEqual(mockRes.redirect.mock.callCount(), 0);
		assert.strictEqual(
			mockRes.render.mock.calls[0].arguments[1].reasonError.text,
			'Enter a reason for removing these consultees'
		);
	});

	it('should re-render the form with an error when the reason is blank', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data)),
			redirect: mock.fn()
		};
		await removeSubmit(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			request({ body: { reason: '   ' } }),
			mockRes
		);

		assert.strictEqual(mockRes.redirect.mock.callCount(), 0);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.reasonError.text, 'Enter a reason for removing this consultee');
		assert.strictEqual(viewModel.reasonValue, '   ');
		assert.strictEqual(viewModel.errorSummary[0].href, '#removal-reason');

		const html = mockRes.render.mock.calls[0].result;
		assert.match(html, /There is a problem/);
		assert.match(html, /Enter a reason for removing this consultee(?!\.)/);
		assert.match(html, /govuk-textarea--error/);
	});

	it('should reject a missing or non-string reason the same way', async () => {
		const mockRes = { render: mock.fn(), redirect: mock.fn(), status: mock.fn(() => mockRes) };
		await removeSubmit(dbReturning([[realProjectRow()]], [parishMatchRow()]))(request({ body: {} }), mockRes);
		assert.strictEqual(
			mockRes.render.mock.calls[0].arguments[1].reasonError.text,
			'Enter a reason for removing this consultee'
		);

		const mockResNoBody = { render: mock.fn(), redirect: mock.fn(), status: mock.fn(() => mockResNoBody) };
		await removeSubmit(dbReturning([[realProjectRow()]], [parishMatchRow()]))(
			request({ body: undefined }),
			mockResNoBody
		);
		assert.strictEqual(
			mockResNoBody.render.mock.calls[0].arguments[1].reasonError.text,
			'Enter a reason for removing this consultee'
		);
	});

	it('should redirect to the service error when the ruleset fails', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data)),
			redirect: mock.fn()
		};
		const submit = buildReportConsulteeRemoveSubmit({
			db: dbReturning([[realProjectRow()]]),
			logger: mockLogger(),
			nearbyConsulteeRadiusMetres: 20_000,
			rulesetRunner: failingRulesetRunner()
		});
		await submit(request(), mockRes);

		assert.strictEqual(mockRes.redirect.mock.callCount(), 0);
		assert.deepStrictEqual(mockRes.render.mock.calls[0].arguments, [
			'views/errors/500.njk',
			generateRuleSetError({
				backLinkUrl:
					'/consultees/44444444-4444-4444-4444-444444444444/report/consultees?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils'
			})
		]);
	});

	it('should answer a no-target submit the way the GET does - back to the category page', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn(), redirect: mock.fn() };
		await removeSubmit(dbReturning([[realProjectRow()]], [parishMatchRow()]))(request({ query: parishQuery }), mockRes);
		assert.strictEqual(mockRes.status.mock.callCount(), 0);
		assert.strictEqual(
			mockRes.redirect.mock.calls[0].arguments[0],
			`/consultees/${realProjectId}/report/consultees?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&error=select`
		);
	});

	it('should 404 for a request the GET would not render', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn(), redirect: mock.fn() };
		const submit = removeSubmit(dbReturning([[realProjectRow()]], [parishMatchRow()]));
		await submit(request({ params: {} }), mockRes);
		await submit(request({ params: { caseId: 'not-a-uuid' } }), mockRes);
		await submit(request({ query: { ...parishQuery, match: '99999999-9999-9999-9999-999999999999' } }), mockRes);
		assert.strictEqual(mockRes.status.mock.callCount(), 3);
		for (const call of mockRes.status.mock.calls) {
			assert.strictEqual(call.arguments[0], 404);
		}
		assert.strictEqual(mockRes.redirect.mock.callCount(), 0);
	});
});
