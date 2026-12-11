import { mockLogger } from '@planning-inspectorate/core/testing';
import assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import { describe, it, mock } from 'node:test';
import { configureNunjucks } from '../../../../../nunjucks.ts';
import { failingRulesetRunner, rulesetRunnerReturning } from '../../../../../testing/ruleset-runner-stub.ts';
import { consulteesUrl } from '../../urls.ts';
import {
	buildReportConsulteeAddPage,
	buildReportConsulteeAddSubmit,
	buildReportConsulteeAddSuggestions
} from './controller.ts';

// a selection entry as the app's URLs carry it - base64url-encoded JSON (see urls.ts's ENCODED_JSON)
const urlParam = (json: string) => Buffer.from(json).toString('base64url');

const realProjectId = '44444444-4444-4444-4444-444444444444';
const matchId = '55555555-5555-5555-5555-555555555555';
const nearbyId = '77777777-7777-7777-7777-777777777777';
const fartherNearbyId = '88888888-8888-8888-8888-888888888888';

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

function parishMatchRow(
	id = matchId,
	consultee = 'Little Snoring Parish Council',
	distanceMetres = 0,
	reasons = [{ type: 'condition' as const, conditionId: 'b_host_parish_town_community_councils' }]
) {
	return {
		reasons,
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

// `query.add`/`query.exclude` hold the raw param values (Express has already decoded them);
// expected URLs hold the encoded forms
const addJson = (name: string, reason = '', category = 'Parish, town and community councils', id?: string) =>
	JSON.stringify({ ...(id ? { i: id } : {}), c: category, n: name, r: reason });

const parishQuery = { ruleset: 'england-wales-post-20240430', category: 'Parish, town and community councils' };
const categoryUrl = `/consultees/${realProjectId}/report/consultees?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils`;
const addUrl = `/consultees/${realProjectId}/report/consultees/add?ruleset=england-wales-post-20240430&category=Parish%2C%20town%20and%20community%20councils`;

const nearby = [{ type: 'nearby' as const, radiusMetres: 20_000 }];
// one identified parish; two nearby-only parishes sharing a name, and one more; a nearby-only
// consultee in another category
const RUN = [
	parishMatchRow(),
	{ ...parishMatchRow(nearbyId, 'Barton', 1_250), reasons: nearby },
	{ ...parishMatchRow(fartherNearbyId, 'Barton', 4_000), reasons: nearby },
	{ ...parishMatchRow('99999999-9999-9999-9999-999999999999', 'Christleton', 7_300), reasons: nearby },
	{
		...parishMatchRow('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Nearby Hospital', 900),
		consulteeCategory: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
		reasons: nearby
	}
];

// the reference data's consultees, as the name lookup finds them (ids as SQL Server returns them)
const storedId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const STORED = [
	{
		id: storedId.toUpperCase(),
		consultee: 'Mr Smith',
		consulteeCategory: 'Parish, town and community councils',
		distanceMetres: 31_000,
		region: 'East of England'
	},
	{
		id: nearbyId.toUpperCase(),
		consultee: 'Barton',
		consulteeCategory: 'Parish, town and community councils',
		distanceMetres: 1_250,
		region: 'East of England',
		authority: 'South Cambridgeshire'
	},
	{
		id: fartherNearbyId.toUpperCase(),
		consultee: 'Barton',
		consulteeCategory: 'Parish, town and community councils',
		distanceMetres: 4_000,
		region: 'East of England',
		authority: 'Bedford'
	},
	// three parishes sharing a name, none near the site - two in the same council area
	...[
		['f1f1f1f1-0000-0000-0000-000000000001', 40_000, 'North West', 'Lancaster'],
		['f1f1f1f1-0000-0000-0000-000000000002', 40_000, 'Yorkshire and The Humber', 'North Yorkshire'],
		['f1f1f1f1-0000-0000-0000-000000000003', 95_000, 'Yorkshire and The Humber', 'North Yorkshire']
	].map(([id, distanceMetres, region, authority]) => ({
		id: String(id).toUpperCase(),
		consultee: 'Middleton',
		consulteeCategory: 'Parish, town and community councils',
		distanceMetres: Number(distanceMetres),
		region: String(region),
		authority: String(authority)
	})),
	{
		id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
		consultee: 'Banana Hospital',
		consulteeCategory: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
		distanceMetres: 5,
		region: null
	}
];

// another case, as findNearbyCases and findOtherCases return its newest shapefile
const nearbyCaseRow = (id: string, caseReference: string, caseName: string, distanceMetres: number) => ({
	id: id.toUpperCase(),
	caseReference,
	caseName,
	fileName: null,
	receivedDate: null,
	distanceMetres
});
// a case within the Nearby NSIPs distance - identified, so already listed - and one beyond it
const identifiedNsip = nearbyCaseRow(
	'dddddddd-dddd-dddd-dddd-dddddddddddd',
	'EN010200',
	'Neighbouring Solar Farm',
	2_345
);
const otherCase = nearbyCaseRow('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'EN010201', 'Undated Wind Farm', 6_000);
const NEARBY_CASES = [identifiedNsip];
const OTHER_CASES = [identifiedNsip, otherCase];

// rows[0] answers the project lookup; the ruleset run is answered by the stand-in Python
// function (see rulesetRunnerReturning) rather than a query, the Nearby NSIPs case queries by
// NEARBY_CASES (findNearbyCases, with the bounding-circle prefilter) and OTHER_CASES
// (findOtherCases), and the consultee name lookup from STORED
function dbReturning(
	rows: unknown[][],
	otherCases: unknown[] = OTHER_CASES,
	counts: { consulteeAreas?: number; caseBoundaries?: number } = {}
) {
	let call = 0;
	return {
		$queryRaw: mock.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
			const text = sql.join('');
			// a query on the site alone (no table) - answer it with the site
			if (!/\bFROM\b/.test(text)) return [realProjectRow().geometryWkt];
			if (text.includes('FROM consultee_area') && text.includes('COUNT(*) AS count')) {
				return [{ count: counts.consulteeAreas ?? 10 }];
			}
			if (text.includes('FROM case_boundary') && text.includes('COUNT(DISTINCT boundary.caseReference)')) {
				return [{ total: counts.caseBoundaries ?? 10 }];
			}
			if (text.includes('PARTITION BY caseReference')) {
				return text.includes('EnvelopeCenter') ? NEARBY_CASES : otherCases;
			}
			// each consultee's details, with a parish's council area
			if (text.includes('OUTER APPLY')) {
				// Prisma.join's lists arrive as one Sql value each
				const ids = (values as unknown[])
					.flatMap((value) =>
						value && typeof value === 'object' && 'values' in value ? (value as { values: unknown[] }).values : [value]
					)
					.map((value) => String(value).toLowerCase());
				return STORED.filter((row) => ids.includes(row.id.toLowerCase())).map((row) => ({
					id: row.id,
					region: row.region,
					subcategory: null,
					metadata: '{}',
					authority: 'authority' in row ? row.authority : null
				}));
			}
			// which names the reference data has more than once
			if (text.includes('HAVING COUNT')) {
				const [category, ...names] = (values as unknown[]).flatMap((value) =>
					value && typeof value === 'object' && 'values' in value ? (value as { values: unknown[] }).values : [value]
				) as string[];
				return names
					.filter(
						(name) =>
							STORED.filter((row) => row.consulteeCategory === category && row.consultee.toLowerCase() === name)
								.length > 1
					)
					.map((name) => ({ name }));
			}
			// the names starting with what's typed - those called exactly that first
			if (text.includes(' LIKE ')) {
				// the site and the limit come first
				const [category, , typed] = (values as string[]).slice(-3);
				return STORED.filter(
					(row) => row.consulteeCategory === category && row.consultee.toLowerCase().startsWith(typed.toLowerCase())
				)
					.sort(
						(a, b) =>
							Number(b.consultee.toLowerCase() === typed.toLowerCase()) -
							Number(a.consultee.toLowerCase() === typed.toLowerCase())
					)
					.map(({ id, consultee, distanceMetres, region }) => ({ id, consultee, distanceMetres, region }));
			}
			if (text.includes('AND consultee = ')) {
				const [category, name] = (values as string[]).slice(-2);
				return STORED.filter(
					(row) => row.consulteeCategory === category && row.consultee.toLowerCase() === name.toLowerCase()
				).map(({ id, consultee, distanceMetres, region }) => ({ id, consultee, distanceMetres, region }));
			}
			return rows[Math.min(call++, rows.length - 1)] ?? [];
		})
	};
}

const service = (
	rulesetRunner: unknown = rulesetRunnerReturning(RUN),
	counts: { consulteeAreas?: number; caseBoundaries?: number } = {}
) => ({
	db: dbReturning([[realProjectRow()]], OTHER_CASES, counts),
	logger: mockLogger(),
	nearbyConsulteeRadiusMetres: 20_000,
	rulesetRunner
});

const rendering = () => {
	const nunjucks = configureNunjucks();
	const res = {
		status: mock.fn(() => res),
		render: mock.fn((view: string, data: object) => nunjucks.render(view, data)),
		redirect: mock.fn()
	};
	return res;
};
const submit = async (body: unknown, query: Record<string, unknown> = parishQuery, rulesetRunner?: unknown) => {
	const res = rendering();
	await buildReportConsulteeAddSubmit(service(rulesetRunner) as never)(
		{ params: { caseId: realProjectId }, query, body } as never,
		res as never
	);
	return res;
};

// the Nearby NSIPs page is only offered when they're looked for - a radius over 0
const nsipMatchRow = (id: string, name: string) => ({
	id,
	consulteeCategory: 'NSIPs',
	consultee: name,
	region: null,
	distanceMetres: 0,
	reasons: [{ type: 'nearbyNsip' as const, radiusMetres: 35_000 }]
});
const nsipService = (
	rulesetRunner: unknown = rulesetRunnerReturning([
		nsipMatchRow(identifiedNsip.id, 'Neighbouring Solar Farm (EN010200)')
	]),
	counts: { consulteeAreas?: number; caseBoundaries?: number } = {}
) => ({
	...service(rulesetRunner, counts),
	nearbyNsipRadiusMetres: 35_000
});
const nsipQuery = { ruleset: 'england-wales-post-20240430', category: 'NSIPs' };
const nsipCategoryUrl = `/consultees/${realProjectId}/report/consultees?ruleset=england-wales-post-20240430&category=NSIPs`;
const submitNsip = async (body: unknown) => {
	const res = rendering();
	await buildReportConsulteeAddSubmit(nsipService() as never)(
		{ params: { caseId: realProjectId }, query: nsipQuery, body } as never,
		res as never
	);
	return res;
};

const tenParishIds = Array.from(
	{ length: 10 },
	(_, index) => `10000000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`
);
const tenNsipIds = Array.from(
	{ length: 10 },
	(_, index) => `20000000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`
);
const selectionEntry = (id: string, name: string, category: string, reason = 'r') =>
	JSON.stringify({ i: id, c: category, n: name, r: reason });

const viewModelOf = (res: ReturnType<typeof rendering>) =>
	res.render.mock.calls[0].arguments[1] as unknown as Record<string, any>;

describe('add a consultee page', () => {
	it('renders the form with the category as caption, back link, and a post back to itself', async () => {
		const res = rendering();
		await buildReportConsulteeAddPage(service() as never)(
			{ params: { caseId: realProjectId }, query: parishQuery } as never,
			res as never
		);
		assert.strictEqual(res.render.mock.calls[0].arguments[0], 'views/consultees/report/consultees/add/view.njk');
		const viewModel = viewModelOf(res);
		assert.strictEqual(viewModel.pageHeading, 'Add a consultee');
		assert.strictEqual(viewModel.pageCaption, 'Parish, town and community councils');
		assert.strictEqual(viewModel.backLinkUrl, categoryUrl);
		assert.strictEqual(viewModel.formAction, addUrl);
		assert.deepStrictEqual(viewModel.addForm, { nameValue: '', reasonValue: '' });
		assert.strictEqual(viewModel.errorSummary, undefined);

		const html = res.render.mock.calls[0].result as string;
		assert.match(html, /<form method="post" action="[^"]*\/report\/consultees\/add\?[^"]*"/);
		assert.match(html, /<input[^>]*name="name"/);
		assert.match(html, /<textarea[^>]*name="reason"/);
		assert.match(html, /Add consultee/);
		// the reviewed layout: a two-thirds column, a large (not extra-large) heading, bold labels
		assert.match(html, /govuk-grid-column-two-thirds/);
		assert.match(html, /govuk-heading-l/);
		assert.match(html, /govuk-label--m/);
	});

	const capacityCases = [
		{
			name: 'parishes: shows a notification when there are no consultees in the category',
			category: 'parishes',
			total: 0,
			identified: 0,
			added: 0,
			removed: 0,
			remainingConsulteeAreas: 0,
			showsNotification: true
		},
		{
			name: 'parishes: allows additions when 10 consultees exist but none are identified',
			category: 'parishes',
			total: 10,
			identified: 0,
			added: 0,
			removed: 0,
			remainingConsulteeAreas: 10,
			showsNotification: false
		},
		{
			name: 'parishes: shows a notification when 10 identified consultees have no selection',
			category: 'parishes',
			total: 10,
			identified: 10,
			added: 0,
			removed: 0,
			remainingConsulteeAreas: 0,
			showsNotification: true
		},
		{
			name: 'parishes: allows additions after 2 of 10 identified consultees are removed',
			category: 'parishes',
			total: 10,
			identified: 10,
			added: 0,
			removed: 2,
			remainingConsulteeAreas: 2,
			showsNotification: false
		},
		{
			name: 'parishes: shows a notification when 8 identified consultees and 2 additions fill the category',
			category: 'parishes',
			total: 10,
			identified: 8,
			added: 2,
			removed: 0,
			remainingConsulteeAreas: 0,
			showsNotification: true
		},
		{
			name: 'parishes: allows additions after 2 additions and 2 removals leave 8 listed consultees',
			category: 'parishes',
			total: 10,
			identified: 8,
			added: 2,
			removed: 2,
			remainingConsulteeAreas: 2,
			showsNotification: false
		},
		{
			name: 'Nearby NSIPs: shows a notification when there are no cases',
			category: 'NSIPs',
			total: 0,
			identified: 0,
			added: 0,
			removed: 0,
			remainingCaseReferences: 0,
			showsNotification: true
		},
		{
			name: 'Nearby NSIPs: allows additions when 10 cases exist but none are identified',
			category: 'NSIPs',
			total: 10,
			identified: 0,
			added: 0,
			removed: 0,
			remainingCaseReferences: 10,
			showsNotification: false
		},
		{
			name: 'Nearby NSIPs: shows a notification when 10 identified cases have no selection',
			category: 'NSIPs',
			total: 10,
			identified: 10,
			added: 0,
			removed: 0,
			remainingCaseReferences: 0,
			showsNotification: true
		},
		{
			name: 'Nearby NSIPs: allows additions after 2 of 10 identified cases are removed',
			category: 'NSIPs',
			total: 10,
			identified: 10,
			added: 0,
			removed: 2,
			remainingCaseReferences: 2,
			showsNotification: false
		},
		{
			name: 'Nearby NSIPs: shows a notification when 8 identified cases and 2 additions fill the category',
			category: 'NSIPs',
			total: 10,
			identified: 8,
			added: 2,
			removed: 0,
			remainingCaseReferences: 0,
			showsNotification: true
		},
		{
			name: 'Nearby NSIPs: allows additions after 2 additions and 2 removals leave 8 listed cases',
			category: 'NSIPs',
			total: 10,
			identified: 8,
			added: 2,
			removed: 2,
			remainingCaseReferences: 2,
			showsNotification: false
		}
	] as const;

	for (const testCase of capacityCases) {
		it(testCase.name, async () => {
			const isParish = testCase.category === 'parishes';
			const ids = isParish ? tenParishIds : tenNsipIds;
			const query = isParish ? parishQuery : nsipQuery;
			const run = isParish
				? ids
						.slice(0, testCase.total)
						.map((id, index) =>
							parishMatchRow(
								id,
								`Identified Parish ${index + 1}`,
								1_000 + index,
								index < testCase.identified ? undefined : nearby
							)
						)
				: ids
						.slice(0, testCase.identified)
						.map((id, index) =>
							nsipMatchRow(id, `Identified NSIP ${index + 1} (EN010${String(index + 1).padStart(3, '0')})`)
						);
			const additions = ids
				.slice(testCase.identified, testCase.identified + testCase.added)
				.map((id, index) =>
					selectionEntry(
						id,
						isParish
							? `Added Parish ${index + 1}`
							: `Added NSIP ${index + 1} (EN010${String(testCase.identified + index + 1).padStart(3, '0')})`,
						query.category
					)
				);
			const mockService = isParish
				? service(rulesetRunnerReturning(run), {
						consulteeAreas: testCase.remainingConsulteeAreas
					})
				: nsipService(rulesetRunnerReturning(run), {
						caseBoundaries: 'remainingCaseReferences' in testCase ? testCase.remainingCaseReferences : testCase.total
					});
			const handler = buildReportConsulteeAddPage(mockService as never);
			const request = {
				params: { caseId: realProjectId },
				query: {
					...query,
					...(additions.length ? { add: additions } : {}),
					...(testCase.removed ? { exclude: ids.slice(0, testCase.removed) } : {})
				}
			};
			const res = rendering();

			await handler(request as never, res as never);

			const expected = testCase.showsNotification
				? {
						titleText: 'Important',
						html: '<h3 class="govuk-notification-banner__heading">All available consultees have already been added.</h3>'
					}
				: undefined;
			assert.deepStrictEqual(viewModelOf(res).notification, expected);
		});
	}

	it('starts the name filled when a map Add link passes ?name=', async () => {
		const res = rendering();
		await buildReportConsulteeAddPage(service() as never)(
			{
				params: { caseId: realProjectId },
				query: { ...parishQuery, name: 'West Bergholt' }
			} as never,
			res as never
		);

		assert.strictEqual(viewModelOf(res).addForm.nameValue, 'West Bergholt');
		assert.match(res.render.mock.calls[0].result as string, /value="West Bergholt"/);
	});

	it("suggests each of the category's nearby consultees, nearest first - those sharing a name by distance", async () => {
		const res = rendering();
		await buildReportConsulteeAddPage(service() as never)(
			{ params: { caseId: realProjectId }, query: parishQuery } as never,
			res as never
		);

		// two parishes called Barton, each its own suggestion, told apart by its council area
		assert.deepStrictEqual(viewModelOf(res).nearbySuggestions, [
			{ name: 'Barton (South Cambridgeshire)', hint: '1.3 km from the site, East of England' },
			{ name: 'Barton (Bedford)', hint: '4.0 km from the site, East of England' },
			{ name: 'Christleton', hint: '7.3 km from the site' }
		]);
		const html = res.render.mock.calls[0].result as string;
		assert.match(html, /<input[^>]*name="name"[^>]*list="nearby-consultees"[^>]*data-consultee-autocomplete/);
		assert.match(
			html,
			/<option value="Barton \(South Cambridgeshire\)" label="1\.3 km from the site, East of England"><\/option>/
		);
		assert.match(html, /<option value="Christleton" label="7\.3 km from the site"><\/option>/);
		assert.doesNotMatch(html, /Nearby Hospital|value="Little Snoring/);
	});

	// the identified parish, removed on the category page
	const removal = {
		i: matchId,
		c: 'Parish, town and community councils',
		n: 'Little Snoring Parish Council',
		r: 'Dissolved'
	};
	const otherRemoval = {
		i: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
		c: 'Parish, town and community councils',
		n: 'Gone Parish',
		r: 'Merged'
	};
	const removedQuery = { ...parishQuery, exclude: [JSON.stringify(removal), JSON.stringify(otherRemoval)] };

	it('suggests the consultees removed from the category first, so one can be added back', async () => {
		const res = rendering();
		await buildReportConsulteeAddPage(service() as never)(
			{ params: { caseId: realProjectId }, query: removedQuery } as never,
			res as never
		);
		assert.deepStrictEqual(viewModelOf(res).nearbySuggestions, [
			{ name: 'Little Snoring Parish Council', hint: '0.0 km from the site, removed' },
			{ name: 'Barton (South Cambridgeshire)', hint: '1.3 km from the site, East of England' },
			{ name: 'Barton (Bedford)', hint: '4.0 km from the site, East of England' },
			{ name: 'Christleton', hint: '7.3 km from the site' }
		]);
		assert.match(viewModelOf(res).nameHint.text, /those near the site come first/);
	});

	it('adds a removed consultee back by undoing its removal - as the ruleset found it, not added by hand', async () => {
		const res = await submit({ name: 'little snoring parish council', reason: 'Removed by mistake' }, removedQuery);

		// its removal gone, the other kept, and nothing added by hand
		assert.strictEqual(
			res.redirect.mock.calls[0].arguments[0],
			`${consulteesUrl(realProjectId, 'england-wales-post-20240430', 'Parish, town and community councils', {
				removed: [{ id: otherRemoval.i, category: otherRemoval.c, name: otherRemoval.n, reason: otherRemoval.r }],
				adds: []
			})}#consultees`
		);
	});

	it('adds a removed consultee identified by a condition and found nearby back as ruleset-identified', async () => {
		const identifiedAndNearby = {
			...parishMatchRow(),
			reasons: [{ type: 'condition' as const, conditionId: 'b_host_parish_town_community_councils' }, ...nearby]
		};
		const runner = rulesetRunnerReturning([identifiedAndNearby, ...RUN.slice(1)]);
		const res = await submit(
			{ name: 'Little Snoring Parish Council', reason: 'Removed by mistake' },
			removedQuery,
			runner
		);

		assert.strictEqual(
			res.redirect.mock.calls[0].arguments[0],
			`${consulteesUrl(realProjectId, 'england-wales-post-20240430', 'Parish, town and community councils', {
				removed: [{ id: otherRemoval.i, category: otherRemoval.c, name: otherRemoval.n, reason: otherRemoval.r }],
				adds: []
			})}#consultees`
		);
	});

	it('does not guess that an ID-less removal matches an already identified consultee', async () => {
		const handAddedRemoval = JSON.stringify({
			c: 'Parish, town and community councils',
			n: 'Little Snoring Parish Council',
			r: 'Old report link'
		});
		const res = await submit(
			{ name: 'Little Snoring Parish Council', reason: 'Removed by mistake' },
			{ ...parishQuery, exclude: handAddedRemoval }
		);

		assert.strictEqual(res.redirect.mock.callCount(), 0);
		assert.strictEqual(
			viewModelOf(res).addForm.nameError.text,
			'Little Snoring Parish Council is already listed in Parish, town and community councils'
		);
	});

	it('adds back a removed nearby consultee and clears its recorded hand-added removal', async () => {
		const removal = JSON.stringify({
			i: nearbyId,
			c: 'Parish, town and community councils',
			n: 'Barton',
			r: 'Added in error',
			a: '1'
		});
		const res = await submit(
			{ name: 'Barton (South Cambridgeshire)', reason: 'Affected by construction' },
			{ ...parishQuery, exclude: removal }
		);

		assert.strictEqual(
			res.redirect.mock.calls[0].arguments[0],
			`${categoryUrl}&add=${urlParam(
				JSON.stringify({
					i: nearbyId,
					c: 'Parish, town and community councils',
					n: 'Barton',
					r: 'Affected by construction'
				})
			)}#consultees`
		);
	});

	it('keeps an old ID-less removal and adds a nearby-only consultee by id', async () => {
		const handAddedRemoval = JSON.stringify({
			c: 'Parish, town and community councils',
			n: 'Barton',
			r: 'Old report link'
		});
		const res = await submit(
			{ name: 'Barton (South Cambridgeshire)', reason: 'Affected by construction' },
			{ ...parishQuery, exclude: handAddedRemoval }
		);

		assert.strictEqual(
			res.redirect.mock.calls[0].arguments[0],
			`${consulteesUrl(realProjectId, 'england-wales-post-20240430', 'Parish, town and community councils', {
				removed: [
					{
						category: 'Parish, town and community councils',
						name: 'Barton',
						reason: 'Old report link'
					}
				],
				adds: [
					{
						id: nearbyId,
						category: 'Parish, town and community councils',
						name: 'Barton',
						reason: 'Affected by construction'
					}
				]
			})}#consultees`
		);
	});

	it('stops suggesting a nearby consultee once it has been added', async () => {
		const res = rendering();
		const added = JSON.stringify({ i: nearbyId, c: 'Parish, town and community councils', n: 'Barton', r: 'r' });
		await buildReportConsulteeAddPage(service() as never)(
			{ params: { caseId: realProjectId }, query: { ...parishQuery, add: added } } as never,
			res as never
		);
		// the farther Barton is still there to suggest - by its council area, as one of its name is listed
		assert.deepStrictEqual(
			viewModelOf(res).nearbySuggestions.map((suggestion: { name: string }) => suggestion.name),
			['Barton (Bedford)', 'Christleton']
		);
	});

	it('adds a typed name matching one nearby consultee by its id', async () => {
		const res = await submit({ name: '  christleton ', reason: ' Borders the site ' });

		assert.strictEqual(
			res.redirect.mock.calls[0].arguments[0],
			`${categoryUrl}&add=${urlParam(JSON.stringify({ i: '99999999-9999-9999-9999-999999999999', c: 'Parish, town and community councils', n: 'Christleton', r: 'Borders the site' }))}#consultees`
		);
	});

	it('records a nearby-only ruleset result as an addition, not as already identified', async () => {
		const res = await submit({ name: 'Barton (South Cambridgeshire)', reason: 'Affected by construction' });

		const expectedAdd = urlParam(
			JSON.stringify({
				i: nearbyId,
				c: 'Parish, town and community councils',
				n: 'Barton',
				r: 'Affected by construction'
			})
		);
		assert.strictEqual(res.redirect.mock.calls[0].arguments[0], `${categoryUrl}&add=${expectedAdd}#consultees`);
	});

	it('adds the one of a shared name its suggestion names, typed any of the ways a label reads', async () => {
		for (const [typed, id] of [
			['Barton (South Cambridgeshire)', nearbyId],
			['barton  (bedford)', fartherNearbyId],
			['Barton (Bedford, 4.0 km from the site)', fartherNearbyId],
			['Barton (1.3 km from the site)', nearbyId]
		]) {
			const res = await submit({ name: typed, reason: 'r' });
			assert.strictEqual(
				res.redirect.mock.calls[0].arguments[0],
				`${categoryUrl}&add=${urlParam(JSON.stringify({ i: id, c: 'Parish, town and community councils', n: 'Barton', r: 'r' }))}#consultees`
			);
		}
	});

	it('asks which is meant for a name several consultees share, listing them all', async () => {
		// two near the site
		const nearbyName = await submit({ name: 'barton', reason: 'r' });
		assert.strictEqual(nearbyName.redirect.mock.callCount(), 0);
		assert.strictEqual(
			viewModelOf(nearbyName).addForm.nameError.text,
			'There is more than one Barton - choose the one you mean from the list'
		);

		// three far from it, now suggested too - the two in North Yorkshire by distance as well
		const farName = await submit({ name: 'Middleton', reason: 'r' });
		assert.strictEqual(
			viewModelOf(farName).addForm.nameError.text,
			'There is more than one Middleton - choose the one you mean from the list'
		);
		assert.deepStrictEqual(
			viewModelOf(farName)
				.nearbySuggestions.filter((suggestion: { name: string }) => suggestion.name.startsWith('Middleton'))
				.map((suggestion: { name: string }) => suggestion.name),
			[
				'Middleton (Lancaster)',
				'Middleton (North Yorkshire, about 40 km from the site)',
				'Middleton (North Yorkshire, about 95 km from the site)'
			]
		);
		// and the one chosen is added - its distance is approximate, as the reference data's are
		const chosen = await submit({ name: 'Middleton (North Yorkshire, about 40 km from the site)', reason: 'r' });
		assert.strictEqual(
			chosen.redirect.mock.calls[0].arguments[0],
			`${categoryUrl}&add=${urlParam(JSON.stringify({ i: 'f1f1f1f1-0000-0000-0000-000000000002', c: 'Parish, town and community councils', n: 'Middleton', r: 'r' }))}#consultees`
		);
		// one that doesn't tell them apart - North Yorkshire has two - asks again
		const stale = await submit({ name: 'Middleton (North Yorkshire)', reason: 'r' });
		assert.match(viewModelOf(stale).addForm.nameError.text, /There is more than one Middleton/);
	});

	it('refuses a name already present as a hand-added addition without an id', async () => {
		const handAdded = JSON.stringify({
			c: 'Parish, town and community councils',
			n: 'Barton',
			r: 'Old report link'
		});
		const res = await submit({ name: 'Barton', reason: 'r' }, { ...parishQuery, add: handAdded });

		assert.strictEqual(res.redirect.mock.callCount(), 0);
		assert.strictEqual(
			viewModelOf(res).addForm.nameError.text,
			'Barton is already listed in Parish, town and community councils'
		);
	});

	it("refuses an addition that would make the report's link too long, on its form", async () => {
		const reason = randomBytes(6_000).toString('base64');
		const res = await submit({ name: 'Christleton', reason });
		assert.strictEqual(res.redirect.mock.callCount(), 0);
		assert.match(viewModelOf(res).addForm.reasonError.text, /This report can't keep any more changes/);
		assert.strictEqual(viewModelOf(res).addForm.reasonValue, reason);
	});

	it('adds another consultee of a name already listed, chosen from the list', async () => {
		const added = {
			...parishQuery,
			add: JSON.stringify({ i: nearbyId, c: 'Parish, town and community councils', n: 'Barton', r: 'r' })
		};
		// the name alone could be the one listed - so it asks
		const bare = await submit({ name: 'Barton', reason: 'r' }, added);
		assert.strictEqual(
			viewModelOf(bare).addForm.nameError.text,
			'Barton is already listed in Parish, town and community councils - to add another Barton, choose it from the list'
		);
		// the other Barton, chosen, is added after the first
		const other = await submit({ name: 'Barton (Bedford)', reason: 'r2' }, added);
		const location = other.redirect.mock.calls[0].arguments[0] as string;
		assert.ok(
			location.includes(
				urlParam(JSON.stringify({ i: fartherNearbyId, c: 'Parish, town and community councils', n: 'Barton', r: 'r2' }))
			)
		);
		// the listed one itself is never offered again
		assert.ok(
			!viewModelOf(bare).nearbySuggestions.some((suggestion: { name: string }) =>
				suggestion.name.includes('South Cambridgeshire')
			)
		);
	});

	it('adds a consultee from the reference data that is not nearby, by its id, after the earlier adds', async () => {
		const earlier = addJson(
			'First Test Consultee',
			'First reason',
			'Parish, town and community councils',
			'77777777-7777-7777-7777-777777777777'
		);
		const res = await submit(
			{ name: 'mr  smith', reason: 'Owns the access road' },
			{ ...parishQuery, exclude: matchId, add: earlier }
		);

		const location = res.redirect.mock.calls[0].arguments[0] as string;
		assert.match(location, /exclude=55555555/);
		// the stored spelling and its id, lowercase as the report's ids are
		const newAdd = urlParam(
			JSON.stringify({
				i: storedId,
				c: 'Parish, town and community councils',
				n: 'Mr Smith',
				r: 'Owns the access road'
			})
		);
		assert.ok(location.indexOf(urlParam(earlier)) > 0);
		assert.ok(location.indexOf(urlParam(earlier)) < location.indexOf(newAdd));
	});

	it("ignores saved-entry params an older link carries - there's no save step to go back to", async () => {
		const res = await submit({ name: 'christleton', reason: 'Borders the site' }, { ...parishQuery, saved: '1' });

		const location = res.redirect.mock.calls[0].arguments[0] as string;
		assert.ok(!location.includes('saved'));
		// nor does its own back link carry them on
		const page = rendering();
		await buildReportConsulteeAddPage(service() as never)(
			{ params: { caseId: realProjectId }, query: { ...parishQuery, saved: '1' } } as never,
			page as never
		);
		assert.ok(!viewModelOf(page).backLinkUrl.includes('saved'));
	});

	it('refuses a name that is not a consultee of the category, saying so above the form', async () => {
		const res = await submit({ name: 'Banana', reason: 'Looks important' });

		assert.strictEqual(res.redirect.mock.callCount(), 0);
		const viewModel = viewModelOf(res);
		assert.strictEqual(viewModel.addForm.nameError.text, 'Consultee not found');
		assert.strictEqual(viewModel.addForm.nameValue, 'Banana');
		assert.strictEqual(viewModel.addForm.reasonValue, 'Looks important');
		assert.deepStrictEqual(viewModel.errorSummary, [{ text: 'Consultee not found', href: '#consultee-name' }]);
		const html = res.render.mock.calls[0].result as string;
		assert.match(html, /There is a problem/);
		assert.match(html, /Consultee not found/);

		// a consultee of another category isn't one of this one's - and a missing reason is said too
		const otherCategory = await submit({ name: 'Banana Hospital', reason: '' });
		assert.deepStrictEqual(
			viewModelOf(otherCategory).errorSummary.map((error: { text: string }) => error.text),
			['Consultee not found', 'Enter a reason for adding this consultee']
		);
	});

	it('shows the page again with an error per missing field and the entered values', async () => {
		const res = await submit({ name: '  ', reason: '' });

		assert.strictEqual(res.redirect.mock.callCount(), 0);
		assert.strictEqual(res.status.mock.callCount(), 0);
		const viewModel = viewModelOf(res);
		assert.deepStrictEqual(viewModel.addForm, {
			nameValue: '  ',
			reasonValue: '',
			nameError: { text: 'Enter the consultee name' },
			reasonError: { text: 'Enter a reason for adding this consultee' }
		});
		assert.deepStrictEqual(viewModel.errorSummary, [
			{ text: 'Enter the consultee name', href: '#consultee-name' },
			{ text: 'Enter a reason for adding this consultee', href: '#consultee-reason' }
		]);
		const html = res.render.mock.calls[0].result as string;
		assert.match(html, /<title>\s*Error: Add a consultee/);
		assert.match(html, /There is a problem/);
		assert.match(html, /govuk-input--error/);
		assert.match(html, /govuk-textarea--error/);
	});

	it('refuses a name already listed in the category, identified or added', async () => {
		const identified = await submit({ name: 'little snoring parish council', reason: 'r' });
		assert.strictEqual(
			viewModelOf(identified).addForm.nameError.text,
			'little snoring parish council is already listed in Parish, town and community councils'
		);

		const added = await submit(
			{ name: 'Mr Smith', reason: 'r' },
			{ ...parishQuery, add: addJson('MR SMITH', 'first time', parishQuery.category, storedId) }
		);
		assert.strictEqual(
			viewModelOf(added).addForm.nameError.text,
			'Mr Smith is already listed in Parish, town and community councils'
		);
	});

	it('treats a missing or non-string name, or no body at all, as no name', async () => {
		for (const body of [{ reason: 'r' }, { name: ['a'], reason: 'r' }, undefined]) {
			const res = await submit(body);
			assert.strictEqual(viewModelOf(res).addForm.nameError.text, 'Enter the consultee name');
			assert.strictEqual(viewModelOf(res).addForm.nameValue, '');
		}
	});

	it("still adds a consultee, from the reference data, when the ruleset can't be run", async () => {
		const res = await submit({ name: 'Mr Smith', reason: 'r' }, parishQuery, failingRulesetRunner());
		assert.ok(
			(res.redirect.mock.calls[0].arguments[0] as string).endsWith(
				`&add=${urlParam(JSON.stringify({ i: storedId, c: 'Parish, town and community councils', n: 'Mr Smith', r: 'r' }))}#consultees`
			)
		);
	});

	it('404s a case, ruleset or category the category page would', async () => {
		for (const query of [
			{ ...parishQuery, ruleset: 'not-a-real-ruleset' },
			{ ...parishQuery, category: 'Not A Category' }
		]) {
			const res = await submit({ name: 'n', reason: 'r' }, query);
			assert.strictEqual(res.status.mock.calls[0].arguments[0], 404);
			assert.strictEqual(res.redirect.mock.callCount(), 0);
		}
		const res = rendering();
		await buildReportConsulteeAddSubmit(service() as never)(
			{ params: { caseId: 'not-a-uuid' }, query: parishQuery, body: {} } as never,
			res as never
		);
		assert.strictEqual(res.status.mock.calls[0].arguments[0], 404);
	});

	it('still offers suggestions as a name is typed for a consultee category with nothing nearby', async () => {
		const res = rendering();
		await buildReportConsulteeAddPage(service(rulesetRunnerReturning([parishMatchRow()])) as never)(
			{ params: { caseId: realProjectId }, query: parishQuery } as never,
			res as never
		);

		assert.deepStrictEqual(viewModelOf(res).nearbySuggestions, []);
		assert.match(viewModelOf(res).nameHint.text, /Start typing/);
		const html = res.render.mock.calls[0].result as string;
		assert.match(html, /<input[^>]*name="name"[^>]*data-consultee-autocomplete/);
		assert.match(
			html,
			new RegExp(`data-suggestions-url="/consultees/${realProjectId}/report/consultees/add/suggestions\\?ruleset=`)
		);
	});

	it('suggests the other cases on the Nearby NSIPs page, nearest first, less any already listed', async () => {
		const res = rendering();
		await buildReportConsulteeAddPage(nsipService() as never)(
			{ params: { caseId: realProjectId }, query: nsipQuery } as never,
			res as never
		);

		// the caption spells NSIPs out, as the check page does
		assert.strictEqual(viewModelOf(res).pageCaption, 'National infrastructure projects');
		// Neighbouring Solar Farm is identified by the nearby search, so already listed
		assert.deepStrictEqual(viewModelOf(res).nearbySuggestions, [
			{ name: 'Undated Wind Farm (EN010201)', hint: '6.0 km from the site' }
		]);
		const html = res.render.mock.calls[0].result as string;
		assert.match(html, /<input[^>]*name="name"[^>]*list="nearby-consultees"[^>]*data-consultee-autocomplete/);
		assert.match(html, /<option value="Undated Wind Farm \(EN010201\)"/);
		assert.match(html, /Start typing to choose a national infrastructure project/);
	});

	it('suggests a removed Nearby NSIP as removed, and adds it back by undoing its removal', async () => {
		const removedNsip = JSON.stringify({
			i: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
			c: 'NSIPs',
			n: 'Neighbouring Solar Farm (EN010200)',
			r: 'Withdrawn'
		});
		const removedNsipService = nsipService(rulesetRunnerReturning([]));
		const res = rendering();
		await buildReportConsulteeAddPage(removedNsipService as never)(
			{ params: { caseId: realProjectId }, query: { ...nsipQuery, exclude: removedNsip } } as never,
			res as never
		);
		assert.deepStrictEqual(viewModelOf(res).nearbySuggestions, [
			{ name: 'Neighbouring Solar Farm (EN010200)', hint: '2.3 km from the site, removed' },
			{ name: 'Undated Wind Farm (EN010201)', hint: '6.0 km from the site' }
		]);

		const added = rendering();
		await buildReportConsulteeAddSubmit(removedNsipService as never)(
			{
				params: { caseId: realProjectId },
				query: { ...nsipQuery, exclude: removedNsip },
				body: { name: 'Neighbouring Solar Farm', reason: 'Still active' }
			} as never,
			added as never
		);
		assert.strictEqual(added.redirect.mock.calls[0].arguments[0], `${nsipCategoryUrl}#consultees`);
	});

	it('adds a Nearby NSIP by its project name and reference, storing its shapefile id', async () => {
		const res = await submitNsip({ name: ' undated wind farm (en010201) ', reason: 'Missing from the list' });

		assert.strictEqual(
			res.redirect.mock.calls[0].arguments[0],
			`${nsipCategoryUrl}&add=${urlParam(
				JSON.stringify({
					i: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
					c: 'NSIPs',
					n: 'Undated Wind Farm (EN010201)',
					r: 'Missing from the list'
				})
			)}#consultees`
		);
	});

	it('matches a Nearby NSIP by its project name or case reference alone', async () => {
		for (const name of ['Undated Wind Farm', 'en010201']) {
			const res = await submitNsip({ name, reason: 'r' });
			assert.strictEqual(
				res.redirect.mock.calls[0].arguments[0],
				`${nsipCategoryUrl}&add=${urlParam(
					JSON.stringify({
						i: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
						c: 'NSIPs',
						n: 'Undated Wind Farm (EN010201)',
						r: 'r'
					})
				)}#consultees`
			);
		}
	});

	it('refuses a Nearby NSIP already listed, typed as it is listed', async () => {
		const res = await submitNsip({ name: 'Neighbouring Solar Farm (EN010200)', reason: 'r' });
		assert.strictEqual(
			viewModelOf(res).addForm.nameError.text,
			'Neighbouring Solar Farm (EN010200) is already listed in National infrastructure projects'
		);
	});

	it('asks only for the reason when the name is a consultee', async () => {
		const res = await submit({ name: 'Christleton', reason: ' ' });
		assert.strictEqual(viewModelOf(res).addForm.nameError, undefined);
		assert.strictEqual(viewModelOf(res).addForm.reasonError.text, 'Enter a reason for adding this consultee');
		assert.strictEqual(viewModelOf(res).addForm.nameValue, 'Christleton');
	});

	it('refuses a Nearby NSIP already listed, found by its project name alone', async () => {
		const res = await submitNsip({ name: 'Neighbouring Solar Farm', reason: 'r' });

		assert.strictEqual(res.redirect.mock.callCount(), 0);
		assert.strictEqual(
			viewModelOf(res).addForm.nameError.text,
			'Neighbouring Solar Farm (EN010200) is already listed in National infrastructure projects'
		);
	});

	it('refuses a Nearby NSIP name that is no case', async () => {
		const res = await submitNsip({ name: 'Made Up Project', reason: 'r' });

		assert.strictEqual(res.redirect.mock.callCount(), 0);
		assert.strictEqual(viewModelOf(res).addForm.nameError.text, 'Consultee not found');
	});

	it('looks the other cases up once across a submit that names one and re-renders', async () => {
		const db = dbReturning([[realProjectRow()], []]);
		const svc = {
			db,
			logger: mockLogger(),
			nearbyConsulteeRadiusMetres: 20_000,
			nearbyNsipRadiusMetres: 35_000,
			rulesetRunner: rulesetRunnerReturning([])
		};
		await buildReportConsulteeAddSubmit(svc as never)(
			{
				params: { caseId: realProjectId },
				query: nsipQuery,
				body: { name: 'Neighbouring Solar Farm', reason: 'r' }
			} as never,
			rendering() as never
		);

		// the typed name is checked against the other cases, and the re-rendered page's
		// suggestions come from them - one findOtherCases serves both
		const otherCaseQueries = db.$queryRaw.mock.calls.filter((call) => {
			const text = String(call.arguments[0].join(''));
			return text.includes('PARTITION BY caseReference') && !text.includes('EnvelopeCenter');
		});
		assert.strictEqual(otherCaseQueries.length, 1);
	});
});

describe('add a consultee suggestions, as a name is typed', () => {
	const suggest = async (query: Record<string, unknown>, svc: unknown = service()) => {
		const res = { json: mock.fn(), status: mock.fn(() => res), render: mock.fn() };
		await buildReportConsulteeAddSuggestions(svc as never)(
			{ params: { caseId: realProjectId }, query } as never,
			res as never
		);
		return res;
	};
	const suggested = (res: Awaited<ReturnType<typeof suggest>>) => res.json.mock.calls[0].arguments[0];

	it('suggests every consultee of the category whose name starts with what is typed, telling apart those that share it', async () => {
		// none near the site - before, these were only offered after submitting "Middleton"
		assert.deepStrictEqual(suggested(await suggest({ ...parishQuery, q: ' middle ' })), [
			{ name: 'Middleton (Lancaster)', hint: 'about 40 km from the site, North West' },
			{ name: 'Middleton (North Yorkshire, about 40 km from the site)', hint: 'Yorkshire and The Humber' },
			{ name: 'Middleton (North Yorkshire, about 95 km from the site)', hint: 'Yorkshire and The Humber' }
		]);
	});

	it('leaves out one already listed, and says which were removed', async () => {
		const added = JSON.stringify({ i: nearbyId, c: 'Parish, town and community councils', n: 'Barton', r: 'r' });
		const removal = JSON.stringify({
			i: fartherNearbyId,
			c: 'Parish, town and community councils',
			n: 'Barton',
			r: 'r'
		});
		// the one left is still told apart from the listed Barton
		assert.deepStrictEqual(suggested(await suggest({ ...parishQuery, q: 'Barton', add: added, exclude: removal })), [
			{ name: 'Barton (Bedford)', hint: '4.0 km from the site, East of England, removed' }
		]);
	});

	it('suggests nothing for fewer than three letters, or on the Nearby NSIPs page', async () => {
		assert.deepStrictEqual(suggested(await suggest({ ...parishQuery, q: 'mi' })), []);
		assert.deepStrictEqual(suggested(await suggest({ ...parishQuery })), []);
		assert.deepStrictEqual(suggested(await suggest({ ...nsipQuery, q: 'Undated' }, nsipService())), []);
	});

	it("is a 404 page for a category the ruleset doesn't cover, as the add page is", async () => {
		const res = await suggest({ ...parishQuery, category: 'Not A Category', q: 'Middle' });
		assert.strictEqual(res.json.mock.callCount(), 0);
		assert.deepStrictEqual(res.status.mock.calls[0]?.arguments, [404]);
	});

	it('measures distances from the simplified site, as screening does - from a detailed one, a search timed out', async () => {
		const svc = {
			...service(),
			db: dbReturning([[{ ...realProjectRow(), simplifiedGeometryWkt: 'POINT(-1.4 52.6)' }]])
		};
		await suggest({ ...parishQuery, q: 'Middle' }, svc);
		const res = rendering();
		await buildReportConsulteeAddSubmit(svc as never)(
			{ params: { caseId: realProjectId }, query: parishQuery, body: { name: 'Middleton', reason: 'r' } } as never,
			res as never
		);

		const sites = svc.db.$queryRaw.mock.calls
			.filter((call) => /consultee (?:=|LIKE) /.test(call.arguments[0].join('')))
			.map((call) => call.arguments.slice(1).find((value) => String(value).startsWith('POINT')));
		// the prefix search as it's typed, and the name lookup on submit
		assert.ok(sites.length >= 2);
		for (const site of sites) {
			assert.match(String(site), /-1\.4 52\.6/);
		}
	});
});
