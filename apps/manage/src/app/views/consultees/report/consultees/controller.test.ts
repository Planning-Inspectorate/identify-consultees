import { mockLogger } from '@planning-inspectorate/core/testing';
import assert from 'node:assert';
import { describe, it, mock } from 'node:test';
import { configureNunjucks } from '../../../../nunjucks.ts';
import type { ConsulteeAreaMatchRow } from '../../../../testing/ruleset-runner-stub.ts';
import { failingRulesetRunner, rulesetRunnerReturning } from '../../../../testing/ruleset-runner-stub.ts';
import { generateRuleSetError } from '../../../errors/error-messages.ts';
import { kilometres } from '../../reasons.ts';
import { requestedRuleset } from '../../run-ruleset.ts';
import { buildReportConsulteesPage, comparableName } from './controller.ts';

// a selection entry as the app's URLs carry it - base64url-encoded JSON (see urls.ts's ENCODED_JSON)
const urlParam = (json: string) => Buffer.from(json).toString('base64url');

const realProjectId = '44444444-4444-4444-4444-444444444444';
const matchId = '55555555-5555-5555-5555-555555555555';
const otherMatchId = '66666666-6666-6666-6666-666666666666';

function realProjectRow(overrides: Record<string, unknown> = {}) {
	return {
		id: realProjectId,
		geometryType: 'Point',
		caseReference: 'EN010099',
		caseName: 'Real Test Project',
		fileName: null,
		receivedDate: null,
		acceptance: null,
		metadata: '{}',
		geometryWkt: 'POINT(-1.5 52.5)',
		...overrides
	};
}

function parishMatchRow(id = matchId, consultee = 'Little Snoring Parish Council', distanceMetres = 0) {
	return {
		reasons: [
			{ type: 'condition' as const, conditionId: 'a_bordering_community_councils_bordering_b_host_community_councils' },
			{ type: 'condition' as const, conditionId: 'b_host_parish_town_community_councils' }
		],
		id,
		geometryType: 'MultiLineString',
		consulteeCategory: 'Parish, town and community councils',
		consultee,
		region: 'East of England',
		metadata: '{}',
		geometryWkt: 'MULTILINESTRING((-1.5 52.5, -1.4 52.6))',
		distanceMetres
	};
}

// `query.add` holds the raw JSON param value (Express has already decoded it); expected URLs
// hold the encoded form
const addJson = (name: string, reason = '', category = 'Parish, town and community councils', id?: string) =>
	JSON.stringify({ ...(id ? { i: id } : {}), c: category, n: name, r: reason });
const addParam = (name: string, reason = '', category = 'Parish, town and community councils') =>
	urlParam(addJson(name, reason, category));

// rows[0] answers the project lookup; rows[1], if given, is what the ruleset matched - returned by
// the stand-in Python function (see rulesetRunnerFor), and by the database as the map's display geometry
function dbReturning(rows: unknown[][], sharedNames: string[] = []) {
	let call = 0;
	return {
		matchRows: (rows[1] ?? []) as ConsulteeAreaMatchRow[],
		$queryRaw: mock.fn(async (sql: TemplateStringsArray) => {
			// the map's search area is a query on the site alone (no table) - answer it with the site
			if (!/\bFROM\b/.test(sql.join(''))) return [{ wkt: realProjectRow().geometryWkt }];
			// the names the reference data has more than once - none, unless given
			if (sql.join('').includes('HAVING COUNT')) return sharedNames.map((name) => ({ name }));
			return rows[Math.min(call++, rows.length - 1)] ?? [];
		})
	};
}

function rulesetRunnerFor(db: unknown) {
	return rulesetRunnerReturning((db as { matchRows?: ConsulteeAreaMatchRow[] }).matchRows ?? []);
}

function handlerFor(db: unknown) {
	return buildReportConsulteesPage({
		db,
		logger: mockLogger(),
		nearbyConsulteeRadiusMetres: 20_000,
		rulesetRunner: rulesetRunnerFor(db)
	});
}

describe('report consultees change page', () => {
	it("should warn on a category's page when the site was screened against its bounding box", async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view: string, data: object) => nunjucks.render(view, data))
		};
		const db = dbReturning([[realProjectRow()]]);
		await buildReportConsulteesPage({
			db,
			logger: mockLogger(),
			nearbyConsulteeRadiusMetres: 20_000,
			rulesetRunner: mock.fn(async () => ({ consultees: [], siteScreenedAs: 'boundingBox' as const }))
		} as never)(
			{ params: { caseId: realProjectId }, query: { category: 'Parish, town and community councils' } } as never,
			mockRes as never
		);

		assert.strictEqual(mockRes.render.mock.calls[0].arguments[1].screenedBoundingBox, true);
		assert.match(mockRes.render.mock.calls[0].result as string, /outline is too detailed to screen in time/);
	});

	it('should render the category heading, map and consultee table with Remove links', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		const db = dbReturning([[realProjectRow()], [parishMatchRow()]]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: { ruleset: 'england-wales-post-20240430', category: 'Parish, town and community councils' }
			},
			mockRes
		);

		assert.strictEqual(mockRes.render.mock.calls[0].arguments[0], 'views/consultees/report/consultees/view.njk');
		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.pageHeading, 'Parish, town and community councils');
		assert.strictEqual(viewModel.pageCaption, 'Real Test Project');
		assert.strictEqual(
			viewModel.backLinkUrl,
			`/consultees/${realProjectId}/report?ruleset=england-wales-post-20240430`
		);
		assert.strictEqual(viewModel.backLinkText, 'Back to draft report');
		assert.strictEqual(viewModel.rows.length, 1);
		assert.strictEqual(viewModel.rows[0].name, 'Little Snoring Parish Council');
		// the reason the function gave, as the ruleset condition's own description
		assert.deepStrictEqual(viewModel.rows[0].identified, [
			'"A" Community Councils bordering "B" host Community Councils',
			'"B" host Parish / Town / Community Councils: intersects the site'
		]);
		assert.strictEqual(
			viewModel.rows[0].removeUrl,
			`/consultees/${realProjectId}/report/consultees/remove?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&match=${matchId}`
		);
		// the row names its map feature so the row-select plugin can link the two
		assert.strictEqual(viewModel.rows[0].select.consulteeId, matchId);
		assert.strictEqual(viewModel.removedRows.length, 0);
		assert.strictEqual(viewModel.removedOpen, false);
		// the Add a consultee link opens the add page, keeping the current selection
		assert.strictEqual(
			viewModel.addConsulteeUrl,
			`/consultees/${realProjectId}/report/consultees/add?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils`
		);
		assert.ok(viewModel.mapConfigJson.includes('FeatureCollection'));

		const html = mockRes.render.mock.calls[0].result;
		assert.match(html, /Remove/);
		assert.match(html, new RegExp(`data-consultee-id="${matchId}"`));
		assert.match(html, /href="[^"]*\/report\/consultees\/add\?[^"]*"[^>]*>\s*Add a consultee/);
		// the add form lives on its own page now - no name input or datalist here
		assert.doesNotMatch(html, /<datalist|data-consultee-autocomplete|name="name"/);
		// changes are kept as they're made - the back link returns to the check page, no save step
		assert.match(html, /Back to draft report/);
		assert.doesNotMatch(html, /Save and return/);
		// nothing has been removed - the expandable Removed consultees section doesn't render
		assert.doesNotMatch(html, /Removed consultees/);
		// the table opens sorted by distance - the Distance header carries the sorted aria-sort
		assert.match(html, /aria-sort="ascending"[^>]*>\s*Distance/);
		// multiple identified reasons render as a bullet list and one plain sort key
		assert.match(
			html,
			/<ul class="govuk-list govuk-list--bullet">\s*<li>&quot;A&quot; Community Councils bordering &quot;B&quot; host Community Councils<\/li>\s*<li>&quot;B&quot; host Parish \/ Town \/ Community Councils: intersects the site<\/li>\s*<\/ul>/
		);
		assert.match(
			html,
			/data-sort-value="&quot;A&quot; Community Councils bordering &quot;B&quot; host Community Councils&quot;B&quot; host Parish \/ Town \/ Community Councils: intersects the site"/
		);
	});

	it('should render one- and two-reason parish rows with the correct sort values', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		const oneReasonParish = {
			...parishMatchRow(matchId, 'One Reason Parish', 100),
			reasons: [{ type: 'condition' as const, conditionId: 'b_host_parish_town_community_councils' }]
		};
		const twoReasonParish = parishMatchRow(otherMatchId, 'Two Reason Parish', 200);
		await handlerFor(dbReturning([[realProjectRow()], [oneReasonParish, twoReasonParish]]))(
			{
				params: { caseId: realProjectId },
				query: { ruleset: 'england-wales-post-20240430', category: 'Parish, town and community councils' }
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.rows.length, 2);
		assert.deepStrictEqual(viewModel.rows[0].identified, [
			'"B" host Parish / Town / Community Councils: intersects the site'
		]);
		assert.deepStrictEqual(viewModel.rows[1].identified, [
			'"A" Community Councils bordering "B" host Community Councils',
			'"B" host Parish / Town / Community Councils: intersects the site'
		]);

		const html = mockRes.render.mock.calls[0].result as string;
		const tbodyIndex = html.indexOf('<tbody');
		const oneReasonNameIndex = html.indexOf('One Reason Parish', tbodyIndex);
		const oneReasonRow = html.slice(
			html.lastIndexOf('<tr', oneReasonNameIndex),
			html.indexOf('</tr>', oneReasonNameIndex) + 5
		);
		assert.match(
			oneReasonRow,
			/data-sort-value="&quot;B&quot; host Parish \/ Town \/ Community Councils: intersects the site"/
		);
		assert.match(oneReasonRow, /&quot;B&quot; host Parish \/ Town \/ Community Councils: intersects the site<br>/);
		assert.doesNotMatch(oneReasonRow, /govuk-list--bullet/);

		const twoReasonNameIndex = html.indexOf('Two Reason Parish', tbodyIndex);
		const twoReasonRow = html.slice(
			html.lastIndexOf('<tr', twoReasonNameIndex),
			html.indexOf('</tr>', twoReasonNameIndex) + 5
		);
		assert.match(
			twoReasonRow,
			/data-sort-value="&quot;A&quot; Community Councils bordering &quot;B&quot; host Community Councils&quot;B&quot; host Parish \/ Town \/ Community Councils: intersects the site"/
		);
		assert.match(
			twoReasonRow,
			/<ul class="govuk-list govuk-list--bullet">\s*<li>&quot;A&quot; Community Councils bordering &quot;B&quot; host Community Councils<\/li>\s*<li>&quot;B&quot; host Parish \/ Town \/ Community Councils: intersects the site<\/li>\s*<\/ul>/
		);
	});

	it('should flag a "Remove selected consultees" submit that ticked nothing, staying on the page', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		// the remove page sends a nothing-selected submit back here as ?error=select
		await handlerFor(dbReturning([[realProjectRow()], [parishMatchRow()]]))(
			{
				params: { caseId: realProjectId },
				query: { category: 'Parish, town and community councils', error: 'select' }
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(viewModel.errorSummary, [
			{ text: 'Choose at least one consultee', href: '#consultees-checkboxes-all' }
		]);

		const html = mockRes.render.mock.calls[0].result;
		assert.match(html, /<title>Error: /);
		assert.match(html, /There is a problem/);
		assert.match(html, /Choose at least one consultee/);
		assert.match(html, /href="#consultees-checkboxes-all"/);
	});

	it('should point the nothing-selected error at the list when none are left to tick', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		// the ruleset covers parishes but found none - no form, no checkboxes to link to
		await handlerFor(dbReturning([[realProjectRow()], []]))(
			{
				params: { caseId: realProjectId },
				query: { category: 'Parish, town and community councils', error: 'select' }
			},
			mockRes
		);
		assert.deepStrictEqual(mockRes.render.mock.calls[0].arguments[1].errorSummary, [
			{ text: 'Choose at least one consultee', href: '#consultees' }
		]);
	});

	it("should draw the category's ruleset buffers around the site on its map - none for one without", async () => {
		const ambulanceTrust = {
			...parishMatchRow(matchId, 'East of England Ambulance Service', 4_000),
			consulteeCategory: 'Ambulance trusts',
			reasons: [{ type: 'condition' as const, conditionId: 'ambulance_trusts_10km' }]
		};
		const mapFor = async (category: string, match: unknown) => {
			const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
			await handlerFor(dbReturning([[realProjectRow()], [match]]))(
				{ params: { caseId: realProjectId }, query: { ruleset: 'england-wales-post-20240430', category } },
				mockRes
			);
			return JSON.parse(mockRes.render.mock.calls[0].arguments[1].mapConfigJson);
		};
		// its conditions find it within 1km and within 10km
		const ambulance = await mapFor('Ambulance trusts', ambulanceTrust);
		assert.deepStrictEqual(
			ambulance.bufferGeojson.features.map((feature: { properties: { label: string } }) => feature.properties.label),
			['Ruleset buffer 1 km', 'Ruleset buffer 10 km']
		);
		// a parish must intersect the site - no buffer to draw
		assert.strictEqual(
			(await mapFor('Parish, town and community councils', parishMatchRow())).bufferGeojson,
			undefined
		);
	});

	it('should tell apart two listed consultees of the same name by their council area', async () => {
		const otherId = '12121212-1212-1212-1212-121212121212';
		// the second one the run found nearby - so it has its distance - and added by hand
		const base = dbReturning([
			[realProjectRow()],
			[
				parishMatchRow(),
				{
					...parishMatchRow(otherId, 'Little Snoring Parish Council', 3_000),
					reasons: [{ type: 'nearby' as const, radiusMetres: 20_000 }]
				}
			]
		]);
		const db = {
			...base,
			$queryRaw: mock.fn(async (sql: TemplateStringsArray, ...values: unknown[]) =>
				sql.join('').includes('OUTER APPLY')
					? [
							{
								id: matchId.toUpperCase(),
								region: 'East of England',
								subcategory: null,
								metadata: '{}',
								authority: 'Breckland'
							},
							{ id: otherId, region: 'East of England', subcategory: null, metadata: '{}', authority: 'North Norfolk' }
						]
					: base.$queryRaw(sql, ...(values as []))
			)
		};
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		// the identified one, and another of its name added by hand
		const add = urlParam(
			JSON.stringify({
				i: otherId,
				c: 'Parish, town and community councils',
				n: 'Little Snoring Parish Council',
				r: 'r'
			})
		);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: { ruleset: 'england-wales-post-20240430', category: 'Parish, town and community councils', add }
			},
			mockRes
		);
		assert.deepStrictEqual(
			mockRes.render.mock.calls[0].arguments[1].rows.map((row: { name: string }) => row.name),
			['Little Snoring Parish Council (Breckland)', 'Little Snoring Parish Council (North Norfolk)']
		);
		// and the map names them the same way
		const map = JSON.parse(mockRes.render.mock.calls[0].arguments[1].mapConfigJson);
		assert.deepStrictEqual(
			map.consulteeGeojson.features.map((feature: { properties: { name: string } }) => feature.properties.name).sort(),
			['Little Snoring Parish Council (Breckland)', 'Little Snoring Parish Council (North Norfolk)']
		);
	});

	it('should name which consultee one is, alone in the list, when the reference data has its name more than once', async () => {
		const matchId = parishMatchRow().id;
		const base = dbReturning([[realProjectRow()], [parishMatchRow()]], ['little snoring parish council']);
		const db = {
			...base,
			$queryRaw: mock.fn(async (sql: TemplateStringsArray, ...values: unknown[]) =>
				sql.join('').includes('OUTER APPLY')
					? [{ id: matchId, region: 'East of England', subcategory: null, metadata: '{}', authority: 'Breckland' }]
					: base.$queryRaw(sql, ...(values as []))
			)
		};
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: { ruleset: 'england-wales-post-20240430', category: 'Parish, town and community councils' }
			},
			mockRes
		);
		assert.deepStrictEqual(
			mockRes.render.mock.calls[0].arguments[1].rows.map((row: { name: string }) => row.name),
			['Little Snoring Parish Council (Breckland)']
		);
		const map = JSON.parse(mockRes.render.mock.calls[0].arguments[1].mapConfigJson);
		assert.deepStrictEqual(
			map.consulteeGeojson.features.map((feature: { properties: { name: string } }) => feature.properties.name),
			['Little Snoring Parish Council (Breckland)']
		);
	});

	it('should list every condition a consultee met, but not the nearby search', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		// the ruleset's own hospitals-within-a-buffer condition, as the page finds it, so changing its
		// buffer in the ruleset CSV doesn't need this test changing
		const hospitals = requestedRuleset(undefined)!.rules.find(
			(rule) =>
				rule.categories.includes('Hospitals operated by NHS trusts and NHS foundation trusts (England)') &&
				(rule.bufferMetres ?? 0) > 0
		)!;
		const hospitalRow = {
			...parishMatchRow(),
			consulteeCategory: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
			consultee: 'Norfolk Hospital',
			distanceMetres: 123.456,
			reasons: [
				{
					type: 'condition' as const,
					conditionId: hospitals.id
				},
				{ type: 'nearby' as const, radiusMetres: 20_000 }
			]
		};
		const db = dbReturning([[realProjectRow()], [hospitalRow]]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: { category: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)' }
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		// its distance for the Distance column: as shown, and in whole metres to sort by
		// (a non-breaking space between the number and its unit)
		assert.deepStrictEqual(viewModel.rows[0].distance, { text: '0.1\u00a0km', metres: 123 });
		assert.deepStrictEqual(viewModel.rows[0].identified, [
			`${hospitals.name}: within ${kilometres(hospitals.bufferMetres!)} of the site`
		]);
	});

	it('should give a bordering condition its own description', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const borderingRow = {
			...parishMatchRow(matchId, 'Little Snoring Parish Council', 500),
			reasons: [
				{
					type: 'condition' as const,
					conditionId: 'a_bordering_community_councils_bordering_b_host_community_councils'
				}
			]
		};
		const db = dbReturning([[realProjectRow()], [borderingRow]]);
		await handlerFor(db)(
			{ params: { caseId: realProjectId }, query: { category: 'Parish, town and community councils' } },
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(viewModel.rows[0].identified, [
			'"A" Community Councils bordering "B" host Community Councils'
		]);
	});

	it('should 404 a category only the nearby search found - it is not in the report', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		// the default ruleset (England and Wales (Post 30 April 2024)) has no Local resilience forums (Wales)
		// condition, so only the nearby search finds one
		const { geometryWkt: _noGeometry, ...forum } = {
			...parishMatchRow(),
			consulteeCategory: 'Local resilience forums (Wales)',
			consultee: 'Example Local Resilience Forum',
			distanceMetres: 4_000,
			reasons: [{ type: 'nearby' as const, radiusMetres: 20_000 }]
		};
		const db = dbReturning([[realProjectRow()], [forum]]);
		await handlerFor(db)(
			{ params: { caseId: realProjectId }, query: { category: 'Local resilience forums (Wales)' } },
			mockRes
		);

		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it("should list only identified consultees, but map the category's nearby ones too, fainter", async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const nearbyParish = {
			...parishMatchRow('88888888-8888-8888-8888-888888888888', 'Nearby Parish Council', 9_000),
			reasons: [{ type: 'nearby' as const, radiusMetres: 20_000 }]
		};
		const db = dbReturning([[realProjectRow()], [parishMatchRow(), nearbyParish]]);
		await handlerFor(db)(
			{ params: { caseId: realProjectId }, query: { category: 'Parish, town and community councils' } },
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(
			viewModel.rows.map((row: { name: string }) => row.name),
			['Little Snoring Parish Council']
		);
		const map = JSON.parse(viewModel.mapConfigJson);
		assert.deepStrictEqual(
			map.consulteeGeojson.features.map((feature: { properties: { name: string; identified: string } }) => [
				feature.properties.name,
				feature.properties.identified
			]),
			[
				['Nearby Parish Council', 'false'],
				['Little Snoring Parish Council', 'true']
			]
		);
	});

	it('should give each mapped consultee its details-panel action: a remove target, or the add page for a nearby one', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const nearbyParish = parishMatchRow('88888888-8888-8888-8888-888888888888', 'Nearby Parish Council', 9_000);
		nearbyParish.reasons = [{ type: 'nearby' as const, radiusMetres: 20_000 }];
		// a nearby-only parish added by hand - drawn as identified, removed by its stable add id
		const addedParish = parishMatchRow('99999999-9999-9999-9999-999999999999', 'Added Parish Council', 5_000);
		addedParish.reasons = [{ type: 'nearby' as const, radiusMetres: 20_000 }];
		const add = urlParam(
			JSON.stringify({
				i: '99999999-9999-9999-9999-999999999999',
				c: 'Parish, town and community councils',
				n: 'Added Parish Council',
				r: 'Bordering'
			})
		);
		const db = dbReturning([[realProjectRow()], [parishMatchRow(), nearbyParish, addedParish]]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: {
					ruleset: 'england-wales-post-20240430',
					category: 'Parish, town and community councils',
					add
				}
			},
			mockRes
		);

		const map = JSON.parse(mockRes.render.mock.calls[0].arguments[1].mapConfigJson);
		assert.strictEqual(
			map.consulteeActions.addUrl,
			`/consultees/${realProjectId}/report/consultees/add?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&add=${add}`
		);
		assert.strictEqual(
			map.consulteeActions.removeUrl,
			`/consultees/${realProjectId}/report/consultees/remove?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&add=${add}`
		);
		// nearby context has no removeTarget - its panel link is Add; a ruleset match removes by id,
		// a hand-added one by its id, as the table's Remove links do
		assert.deepStrictEqual(
			map.consulteeGeojson.features.map(
				(feature: { properties: { name: string; identified: string; removeTarget?: string } }) => [
					feature.properties.name,
					feature.properties.identified,
					feature.properties.removeTarget
				]
			),
			[
				['Nearby Parish Council', 'false', undefined],
				['Little Snoring Parish Council', 'true', `match=${matchId}`],
				['Added Parish Council', 'true', 'addId=99999999-9999-9999-9999-999999999999']
			]
		);
	});

	it('should fall back to a condition id the ruleset does not have, rather than drop the reason', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const row = { ...parishMatchRow(), reasons: [{ type: 'condition' as const, conditionId: 'retired_condition' }] };
		const db = dbReturning([[realProjectRow()], [row]]);
		await handlerFor(db)(
			{ params: { caseId: realProjectId }, query: { category: 'Parish, town and community councils' } },
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(viewModel.rows[0].identified, ['retired_condition']);
	});

	it('should hide excluded consultees from the rows and the remove links keep the rest', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning([
			[realProjectRow()],
			[parishMatchRow(), parishMatchRow(otherMatchId, 'Great Snoring Parish Council')]
		]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: { category: 'Parish, town and community councils', exclude: matchId }
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.rows.length, 1);
		assert.strictEqual(viewModel.rows[0].name, 'Great Snoring Parish Council');
		// the remaining row's remove link opens the remove page, carrying the existing exclusion forward
		assert.strictEqual(
			viewModel.rows[0].removeUrl,
			`/consultees/${realProjectId}/report/consultees/remove?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&match=${otherMatchId}&exclude=${matchId}`
		);
		assert.strictEqual(
			viewModel.backLinkUrl,
			`/consultees/${realProjectId}/report?ruleset=england-wales-post-20240430&exclude=${matchId}`
		);
	});

	it('should accept repeated exclude params and ignore blank or non-string values', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const unnamedRow = { ...parishMatchRow(otherMatchId, ''), consultee: null };
		const db = dbReturning([[realProjectRow()], [parishMatchRow(), unnamedRow]]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				// ?exclude=a&exclude=b parses to an array; blanks and non-strings are ignored
				query: { category: 'Parish, town and community councils', exclude: [matchId, '', 42] }
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.rows.length, 1);
		// a match with no consultee name still renders a usable row label
		assert.strictEqual(viewModel.rows[0].name, 'Unnamed consultee');
		// only the real exclusion is carried forward
		assert.strictEqual(
			viewModel.backLinkUrl,
			`/consultees/${realProjectId}/report?ruleset=england-wales-post-20240430&exclude=${matchId}`
		);
	});

	it('should list the category’s consultees nearest first, hand-added ones among them by name', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const firstAdd = addJson(
			'First Test Consultee',
			'Bordering landowner',
			'Parish, town and community councils',
			'77777777-7777-7777-7777-777777777777'
		);
		const secondAdd = addJson(
			'Second Test Consultee',
			'',
			'Parish, town and community councils',
			'88888888-8888-8888-8888-888888888888'
		);
		// an add recorded under a different category doesn't appear here
		const otherCategoryAdd = addJson(
			'Hospital Test Consultee',
			'r',
			'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
			'99999999-9999-9999-9999-999999999999'
		);
		const db = dbReturning([[realProjectRow()], [parishMatchRow()]]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: { category: 'Parish, town and community councils', add: [firstAdd, secondAdd, otherCategoryAdd] }
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.rows.length, 3);
		// nearest first, then by name when there's no distance to sort by:
		// 'Little Snoring Parish Council' (0.0 km), 'First Test Consultee', 'Second Test Consultee'
		assert.strictEqual(viewModel.rows[0].name, 'Little Snoring Parish Council');
		assert.deepStrictEqual(viewModel.rows[0].distance, { text: '0.0\u00a0km', metres: 0 });
		assert.strictEqual(viewModel.rows[1].name, 'First Test Consultee');
		assert.deepStrictEqual(viewModel.rows[1].identified, ['Bordering landowner']);
		// added by name, not from the run: no distance to show, so it sorts last by name
		assert.strictEqual(viewModel.rows[1].distance, undefined);
		assert.strictEqual(viewModel.rows[2].name, 'Second Test Consultee');
		assert.deepStrictEqual(viewModel.rows[2].identified, ['Manually added']);

		// a hand-added row's remove link targets the add's stable id - the adds all ride along so
		// the page can drop the right one on submit
		const addsParam = `&add=${urlParam(firstAdd)}&add=${urlParam(secondAdd)}&add=${urlParam(otherCategoryAdd)}`;
		assert.strictEqual(
			viewModel.rows[1].removeUrl,
			`/consultees/${realProjectId}/report/consultees/remove?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&addId=77777777-7777-7777-7777-777777777777${addsParam}`
		);
		assert.strictEqual(
			viewModel.rows[2].removeUrl,
			`/consultees/${realProjectId}/report/consultees/remove?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&addId=88888888-8888-8888-8888-888888888888${addsParam}`
		);
		assert.strictEqual(viewModel.rows[1].select.param, 'addId');
		assert.strictEqual(viewModel.rows[1].select.value, '77777777-7777-7777-7777-777777777777');
		assert.strictEqual(viewModel.rows[1].select.consulteeId, '77777777-7777-7777-7777-777777777777');
		assert.strictEqual(viewModel.rows[2].select.param, 'addId');
		assert.strictEqual(viewModel.rows[2].select.value, '88888888-8888-8888-8888-888888888888');
		assert.strictEqual(viewModel.rows[2].select.consulteeId, '88888888-8888-8888-8888-888888888888');
		// the adds ride along to the check page and the next add
		assert.ok(viewModel.backLinkUrl.includes(`add=${urlParam(firstAdd)}`));
		assert.ok(viewModel.addConsulteeUrl.includes(`add=${urlParam(firstAdd)}`));
		// a ruleset match's remove link keeps the adds while targeting the match
		assert.match(viewModel.rows[0].removeUrl, /match=55555555/);
		assert.ok(viewModel.rows[0].removeUrl.includes(`add=${urlParam(firstAdd)}`));
	});

	it('renders hand-added entries without ids as report-only rows', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning([[realProjectRow()], [parishMatchRow()]]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: {
					category: 'Parish, town and community councils',
					add: addJson('Hand added Consultee', 'Old link')
				}
			},
			mockRes
		);

		const [ruleset, handAdded] = mockRes.render.mock.calls[0].arguments[1].rows;
		assert.strictEqual(ruleset.name, 'Little Snoring Parish Council');
		assert.strictEqual(handAdded.name, 'Hand added Consultee');
		assert.strictEqual(
			handAdded.removeUrl,
			`/consultees/${realProjectId}/report/consultees/remove?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils&added=0&add=${addParam('Hand added Consultee', 'Old link')}`
		);
		assert.strictEqual(handAdded.select.param, 'added');
		assert.strictEqual(handAdded.select.value, '0');
		assert.strictEqual(handAdded.select.consulteeId, undefined);
	});

	it('should sort the ruleset’s matches by distance, then name', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning([
			[realProjectRow()],
			[
				// name order would put Cawood first; distance order puts the nearer Thorganby first
				parishMatchRow(matchId, 'Thorganby Parish Council'),
				parishMatchRow(otherMatchId, 'Cawood Parish Council', 5000)
			]
		]);
		await handlerFor(db)(
			{ params: { caseId: realProjectId }, query: { category: 'Parish, town and community councils' } },
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.deepStrictEqual(
			viewModel.rows.map((row: { name: string }) => row.name),
			['Thorganby Parish Council', 'Cawood Parish Council']
		);
	});

	it('should list this category’s recorded removals in the Removed consultees section, open when asked', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		// the first match was removed with a reason; a removal recorded under another category
		// and a bare-id exclusion (a link predating reasons) don't belong in this page's section
		const removal = JSON.stringify({
			i: matchId,
			c: 'Parish, town and community councils',
			n: 'Little Snoring Parish Council',
			r: 'Out of area'
		});
		const otherCategoryRemoval = JSON.stringify({
			c: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
			n: 'A Hospital',
			r: 'duplicate'
		});
		const db = dbReturning([
			[realProjectRow()],
			[parishMatchRow(), parishMatchRow(otherMatchId, 'Great Snoring Parish Council')]
		]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: {
					category: 'Parish, town and community councils',
					exclude: [removal, otherCategoryRemoval, 'id-without-reason'],
					removed: 'open'
				}
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		// the excluded match is gone from the rows; only this category's recorded removal is listed
		assert.strictEqual(viewModel.rows.length, 1);
		assert.deepStrictEqual(viewModel.removedRows, [{ name: 'Little Snoring Parish Council', reason: 'Out of area' }]);
		assert.strictEqual(viewModel.removedOpen, true);

		const html = mockRes.render.mock.calls[0].result;
		assert.match(html, /Removed consultees/);
		assert.match(html, /Out of area/);
		assert.match(html, /<details[^>]*open/);
		// the other category's removal isn't listed here (the reasonless exclusion still rides
		// along in the page's links - it just has nothing the section can list)
		assert.doesNotMatch(html, /A Hospital/);
		// but every removal rides along in the page's links
		assert.ok(viewModel.backLinkUrl.includes(`exclude=${urlParam(removal)}`));
		assert.ok(viewModel.backLinkUrl.includes(`exclude=${urlParam(otherCategoryRemoval)}`));
		assert.ok(viewModel.backLinkUrl.includes('exclude=id-without-reason'));
	});

	it("should go back to the check page with the category's changes kept", async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const firstAdd = addJson(
			'First Test Consultee',
			'Added first',
			'Parish, town and community councils',
			'77777777-7777-7777-7777-777777777777'
		);
		const newAdd = addJson(
			'Second Test Consultee',
			'Added since',
			'Parish, town and community councils',
			'88888888-8888-8888-8888-888888888888'
		);
		const otherCategoryAdd = addJson(
			'Hospital Test Consultee',
			'r',
			'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
			'99999999-9999-9999-9999-999999999999'
		);
		const removal = JSON.stringify({
			i: matchId,
			c: 'Parish, town and community councils',
			n: 'Little Snoring Parish Council',
			r: 'Since'
		});
		const db = dbReturning([[realProjectRow()], [parishMatchRow()]]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: {
					category: 'Parish, town and community councils',
					add: [firstAdd, otherCategoryAdd, newAdd],
					exclude: removal
				}
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		const report = `/consultees/${realProjectId}/report?ruleset=england-wales-post-20240430`;
		// back: the selection as it is - every removal and add, this category's and others'
		assert.strictEqual(
			viewModel.backLinkUrl,
			`${report}&exclude=${urlParam(removal)}&add=${urlParam(firstAdd)}&add=${urlParam(otherCategoryAdd)}&add=${urlParam(newAdd)}`
		);
		// the page's links carry the same selection
		assert.ok(
			viewModel.addConsulteeUrl.endsWith(
				`&add=${urlParam(firstAdd)}&add=${urlParam(otherCategoryAdd)}&add=${urlParam(newAdd)}`
			)
		);
	});

	it('should ignore malformed add params rather than fail the page', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning([[realProjectRow()], [parishMatchRow()]]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: {
					category: 'Parish, town and community councils',
					add: [
						'not-json',
						'{}',
						JSON.stringify({ c: '', n: 'empty category' }),
						addJson('', 'no name'),
						JSON.stringify({
							i: '77777777-7777-7777-7777-777777777777',
							c: 'Parish, town and community councils',
							n: 'Kept Consultee'
						}),
						42
					]
				}
			},
			mockRes
		);

		const viewModel = mockRes.render.mock.calls[0].arguments[1];
		assert.strictEqual(viewModel.rows.length, 2);
		// the match's distance sorts it first; the kept add (unmeasured) follows
		assert.strictEqual(viewModel.rows[1].name, 'Kept Consultee');
		assert.strictEqual(viewModel.rows[1].select.consulteeId, '77777777-7777-7777-7777-777777777777');
		// the dropped params aren't carried forward either
		assert.strictEqual((viewModel.backLinkUrl.match(/add=/g) ?? []).length, 1);
	});

	it('should show Nearby NSIPs while they are looked for, even with none found - and 404 it otherwise', async () => {
		const nearbyNsips = { params: { caseId: realProjectId }, query: { category: 'NSIPs' } };
		const lookedFor = { status: mock.fn(() => lookedFor), render: mock.fn() };
		// the project, then no nearby cases
		const db = dbReturning([[realProjectRow()], []]);
		await buildReportConsulteesPage({
			db,
			logger: mockLogger(),
			nearbyConsulteeRadiusMetres: 20_000,
			nearbyNsipRadiusMetres: 10_000,
			rulesetRunner: rulesetRunnerReturning([])
		} as never)(nearbyNsips as never, lookedFor as never);
		assert.strictEqual(lookedFor.status.mock.callCount(), 0);
		const [view, viewModel] = lookedFor.render.mock.calls[0].arguments as unknown as [string, { pageHeading: string }];
		assert.strictEqual(view, 'views/consultees/report/consultees/view.njk');
		// the heading spells NSIPs out, as the check page does
		assert.strictEqual(viewModel.pageHeading, 'National infrastructure projects');

		const notLookedFor = { status: mock.fn(() => notLookedFor), render: mock.fn() };
		await handlerFor(dbReturning([[realProjectRow()]]))(nearbyNsips, notLookedFor);
		assert.strictEqual(notLookedFor.status.mock.calls[0].arguments[0], 404);
	});

	it('should 404 for a category neither the ruleset covers nor the run found', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning([[realProjectRow()]]);
		await handlerFor(db)({ params: { caseId: realProjectId }, query: { category: 'Not A Category' } }, mockRes);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should 404 for a missing category', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning([[realProjectRow()]]);
		await handlerFor(db)({ params: { caseId: realProjectId }, query: {} }, mockRes);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should 404 for a present-but-unknown ruleset', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning([[realProjectRow()]]);
		await handlerFor(db)(
			{
				params: { caseId: realProjectId },
				query: { ruleset: 'not-a-real-ruleset', category: 'Parish, town and community councils' }
			},
			mockRes
		);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should 404 when caseId is missing or malformed', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const handler = handlerFor({ $queryRaw: mock.fn() });
		await handler({ params: {}, query: {} }, mockRes);
		await handler({ params: { caseId: 'not-a-uuid' }, query: {} }, mockRes);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
		assert.strictEqual(mockRes.status.mock.calls[1].arguments[0], 404);
	});

	it('should 404 for a well-formed id that matches no project', async () => {
		const mockRes = { status: mock.fn(() => mockRes), render: mock.fn() };
		const db = dbReturning([[]]);
		await handlerFor(db)(
			{ params: { caseId: realProjectId }, query: { category: 'Parish, town and community councils' } },
			mockRes
		);
		assert.strictEqual(mockRes.status.mock.calls[0].arguments[0], 404);
	});

	it('should redirect to an error page if the ruleset fails', async () => {
		const nunjucks = configureNunjucks();
		const mockRes = {
			status: mock.fn(() => mockRes),
			render: mock.fn((view, data) => nunjucks.render(view, data))
		};
		let call = 0;
		const db = {
			$queryRaw: mock.fn(async () => {
				call += 1;
				if (call === 1) return [realProjectRow()];
				throw new Error('query failed');
			})
		};
		const logger = mockLogger();
		const handler = buildReportConsulteesPage({
			db,
			logger,
			nearbyConsulteeRadiusMetres: 20_000,
			rulesetRunner: failingRulesetRunner()
		});
		await handler(
			{ params: { caseId: realProjectId }, query: { category: 'Parish, town and community councils' } },
			mockRes
		);

		assert.strictEqual(mockRes.status.mock.callCount(), 1);
		assert.deepStrictEqual(mockRes.status.mock.calls[0].arguments, [500]);
		assert.strictEqual(mockRes.render.mock.callCount(), 1);
		assert.deepStrictEqual(mockRes.render.mock.calls[0].arguments, [
			'views/errors/500.njk',
			generateRuleSetError({
				backLinkText: 'Back to draft report',
				backLinkUrl: '/consultees/44444444-4444-4444-4444-444444444444/report?ruleset=england-wales-post-20240430'
			})
		]);
	});

	it('compares names without case or extra spaces', () => {
		assert.strictEqual(comparableName('  Little   Snoring\tParish '), 'little snoring parish');
	});
});
