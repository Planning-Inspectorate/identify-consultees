import { mockLogger } from '@planning-inspectorate/core/testing';
import assert from 'node:assert';
import { describe, it, mock } from 'node:test';
import { configureNunjucks } from '../../nunjucks.ts';
import { consulteeSelection } from '../consultees/report/urls.ts';
import { buildHomePage, buildRefreshCases } from './controller.ts';

function newRow(overrides: Partial<{ id: string; caseReference: string; caseName: string }> = {}) {
	return {
		id: overrides.id ?? '11111111-1111-1111-1111-111111111111',
		geometryType: 'Point',
		caseReference: overrides.caseReference ?? 'EN010001',
		caseName: overrides.caseName ?? 'Test Wind Farm',
		fileName: null,
		receivedDate: null,
		acceptance: null,
		metadata: '{}',
		geometryWkt: 'POINT(-1.5 52.5)',
		totalCount: 1n
	};
}

function createMockDb(rows: ReturnType<typeof newRow>[] = [newRow()]) {
	return { $queryRaw: mock.fn(async () => rows) };
}

describe('home page', () => {
	it('should render without error', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb() });
		await assert.doesNotReject(() => homePage({ query: { q: 'EN01' } }, mockRes));
		assert.strictEqual(mockRes.render.mock.callCount(), 1);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[0], 'views/home/view.njk');
		assert.strictEqual(
			mockRes.render.mock.calls[0].arguments[1].pageHeading,
			'Identify consultees for a national infrastructure project'
		);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].geometries.length, 1);
	});

	it('should flag a blank search term as an error and not query the database', async () => {
		const mockRes = { render: mock.fn() };
		const db = createMockDb();
		const homePage = buildHomePage({ logger: mockLogger(), db });
		await homePage({ query: { q: '' } }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(viewModel.searchError, { text: 'Enter a search term' });
		assert.deepStrictEqual(viewModel.errorSummary, [{ text: 'Enter a search term', href: '#q' }]);
		assert.strictEqual(viewModel.geometries.length, 0);
		assert.strictEqual(viewModel.resultsTotal, 0);
		assert.strictEqual(db.$queryRaw.mock.callCount(), 0);
	});

	it('should treat a whitespace-only search term as blank', async () => {
		const mockRes = { render: mock.fn() };
		const db = createMockDb();
		const homePage = buildHomePage({ logger: mockLogger(), db });
		await homePage({ query: { q: '   ' } }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(viewModel.searchError, { text: 'Enter a search term' });
		assert.strictEqual(db.$queryRaw.mock.callCount(), 0);
	});

	it('should not flag an error when the page loads without a search param', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb() });
		await homePage({ query: {} }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.searchError, undefined);
		assert.strictEqual(viewModel.errorSummary, undefined);
	});

	it('should map real search results to the view model', async () => {
		const mockRes = { render: mock.fn() };
		const rows = [newRow({ id: 'aaaa', caseReference: 'TR010034', caseName: 'A66 Northern Trans-Pennine Project' })];
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb(rows) });
		await homePage({ query: { q: 'A66' } }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.geometries.length, 1);
		assert.strictEqual(viewModel.geometries[0].id, 'aaaa');
		assert.strictEqual(viewModel.geometries[0].reference, 'TR010034');
		assert.strictEqual(viewModel.geometries[0].caseName, 'A66 Northern Trans-Pennine Project');
		assert.strictEqual(viewModel.resultsTotal, 1);
	});

	it("should keep the check page's ruleset through the search when changing its project", async () => {
		const nunjucks = configureNunjucks();
		const render = async (query: Record<string, unknown>) => {
			const mockRes = { render: mock.fn((view, data) => nunjucks.render(view, data)) };
			// more than a page of results, so there are page links
			const rows = [{ ...newRow({ id: 'aaaa' }), totalCount: 60n }];
			await buildHomePage({ logger: mockLogger(), db: createMockDb(rows) })(query, mockRes);
			return { viewModel: mockRes.render.mock.calls[0].arguments[1], html: mockRes.render.mock.calls[0].result };
		};
		const ruleset = 'england-wales-post-20240430';
		const caseId = '99999999-9999-9999-9999-999999999999';
		const { viewModel, html } = await render({
			query: { change: 'project', ruleset, case: caseId, q: 'Wind' }
		});
		// "Back to draft report" returns to the check page the change started from, without
		// applying it - the project picked is only carried to its boundary page
		assert.strictEqual(viewModel.backLinkUrl, `/consultees/${caseId}/report?ruleset=${ruleset}`);
		assert.strictEqual(viewModel.backLinkText, 'Back to draft report');
		assert.match(html, /Back to draft report/);
		// the project picked goes to its boundary page keeping the check page's case, and from
		// there straight back to the check page
		assert.strictEqual(
			viewModel.geometries[0].href,
			`/consultees/aaaa?change=project&ruleset=${ruleset}&case=${caseId}`
		);
		assert.ok(viewModel.pagination.next.href.endsWith(`&change=project&ruleset=${ruleset}&case=${caseId}`));
		// and a new search keeps it all too
		assert.match(html, /<input type="hidden" name="change" value="project">/);
		assert.match(html, new RegExp(`<input type="hidden" name="ruleset" value="${ruleset}">`));
		assert.match(html, new RegExp(`<input type="hidden" name="case" value="${caseId}">`));

		// no case - a link not from the check page - means no draft report to go back to
		const noCase = await render({ query: { change: 'project', ruleset, q: 'Wind' } });
		assert.strictEqual(noCase.viewModel.backLinkUrl, undefined);
		assert.strictEqual(noCase.viewModel.geometries[0].href, `/consultees/aaaa?change=project&ruleset=${ruleset}`);
		assert.doesNotMatch(noCase.html, /name="case"/);

		// a plain search, or a ruleset that isn't one, is the start of the journey
		for (const query of [{}, { change: 'project', ruleset: 'not-a-ruleset' }]) {
			const plain = await render({ query });
			assert.strictEqual(plain.viewModel.geometries[0].href, '/consultees/aaaa');
			assert.strictEqual(plain.viewModel.backLinkUrl, undefined);
			assert.doesNotMatch(plain.html, /name="change"/);
		}
	});

	it("should keep the check page's consultee selection through the search when changing its project", async () => {
		const nunjucks = configureNunjucks();
		const mockRes = { render: mock.fn((view, data) => nunjucks.render(view, data)) };
		const rows = [{ ...newRow({ id: 'aaaa' }), totalCount: 60n }];
		const ruleset = 'england-wales-post-20240430';
		const caseId = '99999999-9999-9999-9999-999999999999';
		const exclude = '55555555-5555-5555-5555-555555555555';
		await buildHomePage({ logger: mockLogger(), db: createMockDb(rows) })(
			{ query: { change: 'project', ruleset, case: caseId, exclude, q: 'Wind' } },
			mockRes
		);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		const html = mockRes.render.mock.calls[0].result;

		// the removal rides to the report "Back to draft report" returns to, and to the boundary
		// page each project link opens
		assert.strictEqual(viewModel.backLinkUrl, `/consultees/${caseId}/report?ruleset=${ruleset}&exclude=${exclude}`);
		assert.strictEqual(
			viewModel.geometries[0].href,
			`/consultees/aaaa?change=project&ruleset=${ruleset}&case=${caseId}&exclude=${exclude}`
		);
		// through the search's forms and page links it travels as the single compact param -
		// and it decodes back to the same selection
		assert.ok(viewModel.pagination.next.href.includes('&selection='));
		const hidden = /<input type="hidden" name="selection" value="([^"]+)">/.exec(html)?.[1];
		assert.ok(hidden);
		assert.deepStrictEqual(consulteeSelection({ selection: hidden }), {
			removed: [{ id: exclude, category: '', name: '', reason: '' }],
			adds: []
		});
	});

	it('should map acceptance to the stage shown in the results table', async () => {
		const mockRes = { render: mock.fn() };
		const rows = [{ ...newRow(), acceptance: 'Acceptance' }];
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb(rows) });
		await homePage({ query: {} }, mockRes);

		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].geometries[0].stage, 'Acceptance');
	});

	it('should leave the stage empty when the row has no acceptance value', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb([newRow()]) });
		await homePage({ query: {} }, mockRes);

		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].geometries[0].stage, null);
	});

	it('should preserve the selected server sort in the table and pagination links', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = { render: mock.fn((view, data) => nunjucks.render(view, data)) };
		const rows = [{ ...newRow(), totalCount: 50n }];
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb(rows) });
		await homePage({ query: { q: 'wind', pageSize: '25', sort: 'stage', direction: 'descending' } }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.hasExplicitSortParams, true);
		assert.strictEqual(viewModel.pagination.next.href, '/?q=wind&pageSize=25&page=2&sort=stage&direction=descending');

		const html = mockRes.render.mock.calls[0].result;
		assert.match(html, /data-module="moj-sortable-table" data-sort-mode="server"/);
		assert.match(html, /aria-sort="none" data-sort-key="name"/);
		assert.match(html, /aria-sort="descending" data-sort-key="stage"/);
		assert.match(html, /name="sort" value="stage"/);
		assert.match(html, /name="direction" value="descending"/);
	});

	it('should report the total match count from the query, not just the page length', async () => {
		const mockRes = { render: mock.fn() };
		const rows = [{ ...newRow(), totalCount: 42n }];
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb(rows) });
		await homePage({ query: {} }, mockRes);

		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].resultsTotal, 42);
	});

	it('should show zero results when the query returns nothing', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb([]) });
		await homePage({ query: { q: 'ZZZ-NOMATCH-XXX' } }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.geometries.length, 0);
		assert.strictEqual(viewModel.resultsFrom, 0);
		assert.strictEqual(viewModel.resultsTo, 0);
		assert.strictEqual(viewModel.resultsTotal, 0);
	});

	it('should say the search is not working (not throw, nor show "no match") when the query fails', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = { render: mock.fn((view: string, data: object) => nunjucks.render(view, data)) };
		const db = {
			$queryRaw: mock.fn(async () => {
				throw new Error('db down');
			})
		};
		const homePage = buildHomePage({ logger: mockLogger(), db });
		await assert.doesNotReject(() => homePage({ query: {} }, mockRes));

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.geometries.length, 0);
		assert.strictEqual(viewModel.resultsTotal, 0);
		assert.strictEqual(viewModel.searchFailed, true);
		const html = mockRes.render.mock.calls[0].result;
		assert.match(html, /Sorry, the search is not working at the moment/);
		assert.doesNotMatch(html, /No project geometries match/);
	});

	it('should respect the requested page size', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb([newRow()]) });
		await homePage({ query: { pageSize: '50' } }, mockRes);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].pageSize, 50);
	});

	it('should default to a page size of 25 for an unrecognised value', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb([]) });
		await homePage({ query: { pageSize: '999' } }, mockRes);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].pageSize, 25);
	});

	it('should read the first value from array query params', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb([]) });
		await homePage({ query: { q: ['A66', 'ignored'], pageSize: ['50'] } }, mockRes);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.searchQuery, 'A66');
		assert.strictEqual(viewModel.pageSize, 50);
	});

	it('should ignore non-string array query values', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb([]) });
		await homePage({ query: { q: [1], pageSize: [{}] } }, mockRes);
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.searchQuery, '');
		assert.strictEqual(viewModel.pageSize, 25);
	});

	it('should not render pagination when all results fit on one page', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb([newRow()]) });
		await homePage({ query: {} }, mockRes);

		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].pagination, null);
	});

	it('should report the correct result range and pagination on a later page', async () => {
		const mockRes = { render: mock.fn() };
		const rows = [{ ...newRow(), totalCount: 50n }];
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb(rows) });
		await homePage({ query: { page: '2' } }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.page, 2);
		assert.strictEqual(viewModel.resultsFrom, 26);
		assert.strictEqual(viewModel.resultsTo, 26);
		assert.strictEqual(viewModel.resultsTotal, 50);
		// no q when nothing was searched: following a link with a blank q would be a blank search
		assert.deepStrictEqual(viewModel.pagination.previous, { href: '/?pageSize=25&page=1' });
		assert.strictEqual(viewModel.pagination.next, undefined);
		assert.strictEqual(viewModel.pagination.items.filter((item) => item.current)[0].number, 2);
	});

	it('should show the next page, not a blank-search error, when browsing every project', async () => {
		const rows = [{ ...newRow(), totalCount: 50n }];
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb(rows) });
		const first = { render: mock.fn() };
		await homePage({ query: {} }, first);
		const next = new URL(first.render.mock.calls[0].arguments[1].pagination.next.href, 'http://localhost');

		const second = { render: mock.fn() };
		await homePage({ query: Object.fromEntries(next.searchParams) }, second);

		const viewModel = second.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.errorSummary, undefined);
		assert.strictEqual(viewModel.page, 2);
	});

	it('should keep the search query and page size in pagination links', async () => {
		const mockRes = { render: mock.fn() };
		const rows = [{ ...newRow(), totalCount: 120n }];
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb(rows) });
		await homePage({ query: { q: 'wind farm', pageSize: '50', page: '2' } }, mockRes);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.pagination.previous.href, '/?q=wind+farm&pageSize=50&page=1');
		assert.strictEqual(viewModel.pagination.next.href, '/?q=wind+farm&pageSize=50&page=3');
	});

	it('should default to page 1 for an unrecognised page value', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb([newRow()]) });
		await homePage({ query: { page: 'abc' } }, mockRes);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].page, 1);
	});

	it('should default to page 1 for a zero or negative page value', async () => {
		const mockRes = { render: mock.fn() };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb([newRow()]) });
		await homePage({ query: { page: '0' } }, mockRes);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].page, 1);
	});

	it('should read the first value from an array page param', async () => {
		const mockRes = { render: mock.fn() };
		const rows = [{ ...newRow(), totalCount: 50n }];
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb(rows) });
		await homePage({ query: { page: ['2', '9'] } }, mockRes);
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].page, 2);
	});

	it('should redirect to the last page when the requested page is out of range', async () => {
		const mockRes = { render: mock.fn(), redirect: mock.fn() };
		let call = 0;
		const db = {
			$queryRaw: mock.fn(async () => {
				call += 1;
				// page 99 of 60 results returns no rows; the follow-up COUNT reports the real total
				return call === 1 ? [] : [{ total: 60n }];
			})
		};
		const homePage = buildHomePage({ logger: mockLogger(), db });
		await homePage({ query: { page: '99' } }, mockRes);

		assert.strictEqual(mockRes.render.mock.callCount(), 0);
		assert.strictEqual(mockRes.redirect.mock.calls[0].arguments[0], '/?pageSize=25&page=3');
	});

	it('should say cases are being refreshed just after Refresh cases is pressed', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = { render: mock.fn((view, data) => nunjucks.render(view, data)) };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb() });
		await homePage({ query: { q: 'EN01', refreshing: '1' } }, mockRes);

		assert.deepStrictEqual(mockRes.render.mock.calls[0].arguments[1].notification, {
			titleText: 'Important',
			html:
				'<h3 class="govuk-notification-banner__heading">Checking for new and updated projects</h3>' +
				'<p class="govuk-body">This can take a few minutes. Try searching for projects again later.</p>'
		});
		assert.match(mockRes.render.mock.calls[0].result, /Checking for new and updated projects/);
	});

	it('should offer Refresh cases, carrying the search, and not say it is under way before it is pressed', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = { render: mock.fn((view, data) => nunjucks.render(view, data)) };
		const homePage = buildHomePage({ logger: mockLogger(), db: createMockDb() });
		await homePage(
			{
				query: {
					q: 'EN01',
					change: 'project',
					ruleset: 'england-wales-post-20240430',
					case: '99999999-9999-9999-9999-999999999999',
					exclude: '55555555-5555-5555-5555-555555555555'
				}
			},
			mockRes
		);

		const html = mockRes.render.mock.calls[0].result;
		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].refreshing, undefined);
		assert.doesNotMatch(html, /Checking for new and updated projects/);
		const form = /<form method="post" action="\/refresh-cases"[\s\S]*?<\/form>/.exec(html)?.[0] ?? '';
		assert.match(form, /Check for new projects/);
		assert.match(form, /name="q" value="EN01"/);
		assert.match(form, /name="pageSize" value="25"/);
		assert.match(form, /name="change" value="project"/);
		assert.match(form, /name="ruleset" value="england-wales-post-20240430"/);
		// the case and its selection ride along too, keeping "Back to draft report" after the refresh
		assert.match(form, /name="case" value="99999999-9999-9999-9999-999999999999"/);
		assert.match(form, /name="selection" value="[^"]+"/);
	});
});

describe('refresh cases', () => {
	function newRefresh(started = true) {
		return { start: mock.fn(() => started) };
	}

	it('starts a refresh and goes back to the same search, saying so', () => {
		const logger = mockLogger();
		const refresh = newRefresh();
		const mockRes = { redirect: mock.fn() };
		buildRefreshCases({ logger }, refresh)(
			{
				body: {
					_csrf: 'token',
					q: 'EN01',
					pageSize: '50',
					change: 'project',
					ruleset: 'england-wales',
					case: 'case-id',
					selection: 'compact-selection',
					sort: 'stage',
					direction: 'descending'
				}
			},
			mockRes
		);

		assert.strictEqual(refresh.start.mock.callCount(), 1);
		assert.strictEqual(
			mockRes.redirect.mock.calls[0].arguments[0],
			'/?q=EN01&pageSize=50&change=project&ruleset=england-wales&case=case-id&selection=compact-selection&sort=stage&direction=descending&refreshing=1'
		);
		assert.strictEqual(logger.info.mock.calls[0].arguments[1], 'Refreshing cases from CBOS');
	});

	it('leaves out search fields that are blank or missing', () => {
		const mockRes = { redirect: mock.fn() };
		buildRefreshCases({ logger: mockLogger() }, newRefresh())({ body: { q: '', pageSize: ['25', '50'] } }, mockRes);
		assert.strictEqual(mockRes.redirect.mock.calls[0].arguments[0], '/?pageSize=25&refreshing=1');

		buildRefreshCases({ logger: mockLogger() }, newRefresh())({}, mockRes);
		assert.strictEqual(mockRes.redirect.mock.calls[1].arguments[0], '/?refreshing=1');
	});

	it('says the same when a refresh is already running', () => {
		const logger = mockLogger();
		const mockRes = { redirect: mock.fn() };

		buildRefreshCases({ logger }, newRefresh(false))({ body: {} }, mockRes);
		assert.strictEqual(mockRes.redirect.mock.calls[0].arguments[0], '/?refreshing=1');
		assert.strictEqual(logger.info.mock.calls[0].arguments[1], 'Cases are already being refreshed');
	});
});
