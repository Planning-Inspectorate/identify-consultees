import type { ConsulteeMatch, Ruleset } from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { categorySettings, parseReportConfig } from '../../../../report-config.ts';
import { NEARBY_NSIPS } from '../../nearby-nsips.ts';
import type { ConsulteeAreaRecord, ReportExport } from './workbook.ts';
import {
	buildReportSheets,
	exportedMetadata,
	GROUP_TABS,
	nearestBufferKm,
	parseMetadata,
	reportFileName,
	tabForCategory,
	tabForMatch,
	ukClockTime
} from './workbook.ts';

const ruleset: Ruleset = {
	id: 'test-ruleset',
	name: 'Test ruleset',
	rules: [
		{
			id: 'b_host_parish',
			name: '"B" host Parish Councils',
			shortName: 'B',
			group: 'Administative boundaries',
			logicType: 'intersection',
			categories: ['Parish, town and community councils'],
			bufferMetres: 0
		},
		{
			id: 'hospitals_10km',
			name: 'Hospitals',
			shortName: 'Hospitals',
			group: 'Public bodies',
			logicType: 'intersection',
			categories: ['Hospitals operated by NHS trusts and NHS foundation trusts (England)'],
			bufferMetres: 10_000
		},
		{
			id: 'odd',
			name: 'Odd',
			shortName: 'Odd',
			group: 'Unheard of',
			logicType: 'intersection',
			categories: ['Odd'],
			bufferMetres: 0
		}
	]
};

function match(
	id: string,
	category: string,
	consultee: string,
	conditionId: string,
	distanceMetres = 1234.5
): ConsulteeMatch {
	return {
		feature: { id, properties: { consulteeCategory: category, consultee, region: 'Feature region' } },
		distanceMetres,
		reasons: [{ type: 'condition', conditionId }]
	} as ConsulteeMatch;
}

function record(id: string, overrides: Partial<ConsulteeAreaRecord> = {}): ConsulteeAreaRecord {
	return {
		id,
		geometryType: 'Polygon',
		sourceId: null,
		consulteeCategory: 'Parish, town and community councils',
		consulteeGroup: null,
		consulteeSubcategory: null,
		consulteeSubcategoryDescription: null,
		consultee: 'Stored name',
		region: 'East',
		metadata: '{"FID":1}',
		lastUpdated: new Date('2026-10-01T09:00:00Z'),
		...overrides
	};
}

function report(overrides: Partial<ReportExport> = {}): ReportExport {
	return {
		caseName: 'Test Solar Farm',
		caseReference: 'EN010001',
		boundaryFileName: 'site.geojson',
		boundaryReceivedDate: new Date('2026-07-06T00:00:00Z'),
		ruleset,
		generatedAt: new Date('2026-10-13T14:00:00Z'),
		identified: [],
		records: new Map(),
		added: [],
		removed: [],
		...overrides
	};
}

// the workbook as these tests build it: the same columns on every tab, every metadata attribute
const TEST_CONFIG = parseReportConfig(`
version: 2
defaults:
  columns: [consultee, category, group, subcategory, subcategoryDescription, region, whyIdentified, source]
  metadata: all
  mapKm: 10
`);

function sheetsOf(exported: ReportExport, config = TEST_CONFIG) {
	return buildReportSheets(exported, config);
}

// a cell's value, whether written bare or as a cell object
const valueOf = (cell: unknown) => (cell && typeof cell === 'object' && 'value' in cell ? cell.value : cell);
const rowValues = (row: unknown[]) => row.map(valueOf);
function categorySheet(sheets: ReturnType<typeof buildReportSheets>, category: string) {
	const entry = sheets[0].data.map(rowValues).find((row) => row[1] === category);
	assert.ok(entry, `No worksheet for ${category}`);
	const sheet = sheets.find((candidate) => candidate.sheet === entry[0]);
	assert.ok(sheet);
	return sheet;
}

describe('report workbook', () => {
	it('writes names and reasons opening like a formula as literal strings, unchanged', () => {
		// a shared string is never evaluated as a formula, however it opens - and prefixing a '
		// would show in the cell, since quotePrefix (the "treat as text" marker) is a cell style,
		// not part of the value. So values go in exactly as the data holds them
		const sneaky = match('x', 'Parish, town and community councils', '=cmd|"/c calc"!A0', 'b_host_parish');
		const sheets = sheetsOf(
			report({
				identified: [sneaky],
				added: [{ id: 'y', category: 'NSIPs', name: '+SUM(1)', reason: '\t=evil()' }]
			})
		);
		const values = sheets.flatMap((sheet) => sheet.data.flatMap((row) => row.map(valueOf)));
		assert.ok(values.includes('=cmd|"/c calc"!A0'));
		assert.ok(values.includes('+SUM(1)'));
		assert.ok(values.includes('\t=evil()'));
	});

	it('exports joined short names and context-dependent headings, falling back to full reasons', () => {
		const config = parseReportConfig(`
version: 2
defaults:
  columns: [whyIdentified, whyIdentifiedShort]
  metadata: none
  mapKm: 10
`);
		const withBordering: Ruleset = {
			...ruleset,
			rules: [
				...ruleset.rules,
				{
					id: 'a_bordering_parish',
					name: '"A" parishes bordering "B" host parishes',
					shortName: 'A',
					group: 'Administative boundaries',
					logicType: 'bordering',
					categories: ['Parish, town and community councils'],
					hostCategory: 'Parish, town and community councils'
				}
			]
		};
		const adminMatch = {
			...match('a', 'Parish, town and community councils', 'Abbey', 'a_bordering_parish'),
			reasons: [
				{ type: 'condition' as const, conditionId: 'a_bordering_parish' },
				{ type: 'condition' as const, conditionId: 'b_host_parish' },
				{ type: 'condition' as const, conditionId: 'retired-condition' }
			]
		};
		const sheets = buildReportSheets(
			report({
				ruleset: withBordering,
				identified: [
					adminMatch,
					match(
						'h',
						'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
						'General Hospital',
						'hospitals_10km'
					)
				],
				// A manually added row has no parsed rule, so its short value remains its full reason.
				added: [
					{
						category: 'Parish, town and community councils',
						name: 'Beckham',
						reason: 'Chosen by the user'
					}
				],
				removed: [
					{
						removedAddition: true,
						category: 'Parish, town and community councils',
						name: 'Celyn',
						reason: 'No longer needed'
					}
				]
			}),
			config
		);
		const admin = categorySheet(sheets, 'Parish, town and community councils');
		assert.deepEqual(rowValues(admin.data[0]), ['Why identified', 'Why identified reason code']);
		assert.deepEqual(rowValues(admin.data[1]), [
			'"A" parishes bordering "B" host parishes\n"B" host Parish Councils: intersects the site\nretired-condition',
			'A, B'
		]);
		const added = admin.data.find((row) => rowValues(row)[0] === 'Chosen by the user');
		assert.ok(added);
		assert.deepEqual(rowValues(added), ['Chosen by the user', '']);
		const removed = admin.data.find((row) => rowValues(row)[0] === 'Manually added');
		assert.ok(removed);
		assert.deepEqual(rowValues(removed), ['Manually added', '']);
		assert.deepEqual(
			admin.columns.map((column) => column.width),
			[60, 36]
		);

		const hospitals = categorySheet(sheets, 'Hospitals operated by NHS trusts and NHS foundation trusts (England)');
		assert.deepEqual(rowValues(hospitals.data[0]), ['Why identified', 'Why identified']);
		assert.deepEqual(rowValues(hospitals.data[1]), ['Hospitals: within 10km of the site', 'Hospitals']);
	});

	it("puts a match on its first condition's group tab, matching either spelling of the first group", () => {
		assert.equal(
			tabForMatch(match('a', 'Parish, town and community councils', 'X', 'b_host_parish'), ruleset),
			'Administrative boundaries'
		);
		assert.equal(
			tabForMatch(
				match('a', 'Hospitals operated by NHS trusts and NHS foundation trusts (England)', 'X', 'hospitals_10km'),
				ruleset
			),
			'Public bodies'
		);
		// an unknown group, a retired condition, or only a nearby reason all go on Other
		assert.equal(tabForMatch(match('a', 'Odd', 'X', 'odd'), ruleset), 'Other');
		assert.equal(tabForMatch(match('a', 'Odd', 'X', 'retired'), ruleset), 'Other');
		const nearbyOnly = {
			...match('a', 'Odd', 'X', 'odd'),
			reasons: [{ type: 'nearby' as const, radiusMetres: 20_000 }]
		};
		assert.equal(tabForMatch(nearbyOnly, ruleset), 'Other');
	});

	it("puts a hand-added consultee on its category's group tab, else Other", () => {
		assert.equal(
			tabForCategory('Hospitals operated by NHS trusts and NHS foundation trusts (England)', ruleset),
			'Public bodies'
		);
		assert.equal(tabForCategory('Landowner', ruleset), 'Other');
	});

	it('puts Nearby NSIPs on their own tab, found or added by hand', () => {
		const nearbyNsip = {
			...match('n', NEARBY_NSIPS, 'Neighbouring Solar Farm (EN010200)', 'odd'),
			reasons: [{ type: 'nearbyNsip' as const, radiusMetres: 10_000 }]
		};
		assert.equal(tabForMatch(nearbyNsip, ruleset), NEARBY_NSIPS);
		assert.equal(tabForCategory(NEARBY_NSIPS, ruleset), NEARBY_NSIPS);
	});

	it('omits empty category tabs', () => {
		const sheets = sheetsOf(report());
		assert.deepStrictEqual(
			sheets.map((sheet) => sheet.sheet),
			['Summary']
		);
		assert.deepStrictEqual(GROUP_TABS.at(-1), NEARBY_NSIPS);
	});

	it("names a category's worksheet as config/report.yaml's sheet says, and indexes its full name", () => {
		const long = 'Ambulance trusts';
		const config = parseReportConfig(`
version: 2
defaults:
  columns: [consultee, category]
  metadata: none
  mapKm: 10
tabs:
  Public bodies:
    categories:
      ${long}: { sheet: Ambulance }
`);
		const sheets = sheetsOf(report({ added: [{ category: long, name: 'One', reason: '' }] }), config);
		assert.equal(categorySheet(sheets, long).sheet, 'Ambulance');
		// the Summary's index still names the category in full
		assert.ok(sheets[0].data.map(rowValues).some((row) => row[0] === 'Ambulance' && row[1] === long));
	});

	it('creates distinct valid category sheets, including removals, and indexes their full names', () => {
		const first = 'A very long category name with / invalid characters one';
		const second = 'A very long category name with / invalid characters two';
		const sheets = sheetsOf(
			report({
				added: [
					{ category: first, name: 'One', reason: '' },
					{ category: second, name: 'Two', reason: '' },
					{ category: 'summary', name: 'Three', reason: '' }
				],
				removed: [{ category: 'Removed only', name: 'Four', reason: 'Removed' }]
			})
		);
		assert.equal(sheets.length, 5);
		assert.equal(new Set(sheets.map(({ sheet }) => sheet.toLowerCase())).size, 5);
		assert.ok(sheets.every(({ sheet }) => sheet.length <= 31 && !/[\\/*?:[\]]/.test(sheet)));
		assert.notEqual(categorySheet(sheets, first).sheet, categorySheet(sheets, second).sheet);
		assert.equal(categorySheet(sheets, 'summary').sheet, 'summary (2)');
		assert.equal(categorySheet(sheets, 'Removed only').data.length, 2);
		const index = sheets[0].data.map(rowValues);
		assert.deepStrictEqual(
			index.find((row) => row[1] === 'Removed only'),
			['Removed only', 'Removed only', 0]
		);
	});

	it('makes valid worksheet names for empty, control-character and apostrophe-only categories', () => {
		const sheets = sheetsOf(
			report({
				added: [
					{ category: '', name: 'Uncategorised', reason: '' },
					{ category: "'''", name: 'Apostrophes', reason: '' },
					{ category: 'Council\u0001area', name: 'Control character', reason: '' }
				]
			})
		);
		assert.equal(categorySheet(sheets, 'No category').sheet, 'No category');
		assert.equal(categorySheet(sheets, "'''").sheet, 'No category (2)');
		assert.equal(categorySheet(sheets, 'Council\u0001area').sheet, 'Council-area');
	});

	it("lists each Nearby NSIP with its case's details from its record, and counts them in the Summary", () => {
		const nearbyNsip = {
			...match('n', NEARBY_NSIPS, 'Neighbouring Solar Farm (EN010200)', 'odd', 2_345),
			reasons: [{ type: 'nearbyNsip' as const, radiusMetres: 10_000 }]
		};
		const sheets = sheetsOf(
			report({
				identified: [nearbyNsip],
				records: new Map([
					[
						'n',
						record('n', {
							consulteeCategory: NEARBY_NSIPS,
							consulteeGroup: NEARBY_NSIPS,
							consultee: 'Neighbouring Solar Farm (EN010200)',
							region: null,
							metadata: JSON.stringify({ 'Case reference': 'EN010200', 'Distance (km)': 2.35 })
						})
					]
				])
			})
		);
		const tab = sheets.find((sheet) => sheet.sheet === NEARBY_NSIPS)!;
		const header = rowValues(tab.data[0]);
		const row = rowValues(tab.data[1]);
		assert.equal(row[header.indexOf('Consultee')], 'Neighbouring Solar Farm (EN010200)');
		assert.equal(row[header.indexOf('Category')], NEARBY_NSIPS);
		assert.equal(row[header.indexOf('Why identified')], 'Another NSIP within 10km of the site');
		assert.equal(row[header.indexOf('Case reference')], 'EN010200');
		assert.equal(row[header.indexOf('Distance (km)')], 2.35);
		const summary = sheets[0].data.map(rowValues);
		assert.deepStrictEqual(
			summary.find((cells) => cells[0] === NEARBY_NSIPS && cells.length === 2),
			[NEARBY_NSIPS, 1]
		);
	});

	it('warns on the Summary when the run screened the bounding box rather than the outline', () => {
		const screenedAgainst = (sheets: ReturnType<typeof buildReportSheets>) =>
			sheets[0].data.map(rowValues).find((cells) => cells[0] === 'Screened against')?.[1];
		assert.strictEqual(screenedAgainst(sheetsOf(report())), undefined);
		assert.match(
			String(screenedAgainst(sheetsOf(report({ siteScreenedAs: 'boundingBox' })))),
			/^The site's bounding box - its outline was too detailed to screen in time/
		);
	});

	it('lists each consultee with its stored columns, sorted by category then name', () => {
		const sheets = sheetsOf(
			report({
				identified: [
					match('b', 'Parish, town and community councils', 'Zeal Parish Council', 'b_host_parish'),
					match('a', 'Parish, town and community councils', 'Abbey Parish Council', 'b_host_parish', 5),
					match(
						'h',
						'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
						'General Hospital',
						'hospitals_10km'
					)
				],
				records: new Map([
					[
						'a',
						record('a', {
							consultee: 'Abbey Parish Council',
							region: 'Stored region',
							consulteeGroup: 'Local Authorities',
							consulteeSubcategory: 'Town Council',
							consulteeSubcategoryDescription: 'A parish with a town council'
						})
					],
					[
						'h',
						record('h', {
							consulteeCategory: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
							consultee: 'General Hospital'
						})
					]
				]),
				added: [{ category: 'Parish, town and community councils', name: 'Added Parish', reason: '' }]
			})
		);
		const admin = categorySheet(sheets, 'Parish, town and community councils');
		// who and what kind, where, why and where from - then the source data's own attributes
		assert.deepStrictEqual(rowValues(admin.data[0]), [
			'Consultee',
			'Category',
			'Group',
			'Subcategory',
			'Subcategory description',
			'Region',
			'Why identified',
			'Source',
			'FID'
		]);
		assert.deepStrictEqual(admin.data.slice(1).map(rowValues), [
			// the stored row's values win over the run's
			[
				'Abbey Parish Council',
				'Parish, town and community councils',
				'Local Authorities',
				'Town Council',
				'A parish with a town council',
				'Stored region',
				'"B" host Parish Councils: intersects the site',
				'Test ruleset ruleset',
				1
			],
			// added by hand, with the default reason
			[
				'Added Parish',
				'Parish, town and community councils',
				null,
				null,
				null,
				null,
				'Manually added',
				'Manually added',
				null
			],
			// no stored row (deleted mid-request) - the run's values, and no metadata
			[
				'Zeal Parish Council',
				'Parish, town and community councils',
				null,
				null,
				null,
				'Feature region',
				'"B" host Parish Councils: intersects the site',
				'Test ruleset ruleset',
				null
			]
		]);
		// a number in the metadata stays a number
		assert.deepStrictEqual(admin.data[1][8], { type: Number, value: 1 });

		const publicBodies = categorySheet(sheets, 'Hospitals operated by NHS trusts and NHS foundation trusts (England)');
		assert.equal(publicBodies.data.length, 2);
	});

	it('lists removed consultees greyed on their tabs, after those in the report, with why - but counts only those in', () => {
		const removedMatch = match('r', 'Parish, town and community councils', 'Removed Parish', 'b_host_parish');
		const sheets = sheetsOf(
			report({
				identified: [match('a', 'Parish, town and community councils', 'Zeal Parish Council', 'b_host_parish')],
				records: new Map([['r', record('r', { consultee: 'Removed Parish', region: 'Stored region' })]]),
				added: [{ category: 'Parish, town and community councils', name: 'Added Parish', reason: 'Asked' }],
				removed: [
					// a ruleset match, as the run found it
					{
						id: 'r',
						category: 'Parish, town and community councils',
						name: 'Removed Parish',
						reason: 'Dissolved',
						match: removedMatch
					},
					// a hand-added one removed again, and a ruleset match the run no longer finds
					{
						id: 'h',
						removedAddition: true,
						category: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
						name: 'Gone Hospital',
						reason: 'Closed'
					},
					{ id: 'x', category: 'Parish, town and community councils', name: 'Absent Parish', reason: 'Merged' }
				]
			})
		);
		const admin = categorySheet(sheets, 'Parish, town and community councils');
		const [header, ...rows] = admin.data;
		const column = (name: string) => rowValues(header).indexOf(name);
		assert.deepStrictEqual(
			rows.map((row) => [row[column('Consultee')], row[column('Why identified')], row[column('Source')]].map(valueOf)),
			[
				// those in the report first, by name - then those removed from it, by name
				['Added Parish', 'Asked', 'Manually added'],
				['Zeal Parish Council', '"B" host Parish Councils: intersects the site', 'Test ruleset ruleset'],
				['Absent Parish', 'Identified by the ruleset', 'Removed: Merged'],
				['Removed Parish', '"B" host Parish Councils: intersects the site', 'Removed: Dissolved']
			]
		);
		// a removed one's row is greyed - its stored values still filled in - and an empty cell stays empty
		const removedRow = rows[3];
		assert.equal(valueOf(removedRow[column('Region')]), 'Stored region');
		for (const cell of removedRow) {
			assert.ok(cell === null || (cell as { textColor?: string }).textColor === '#505A5F');
		}
		assert.equal((rows[1][column('Consultee')] as { textColor?: string }).textColor, undefined);
		const publicBodies = categorySheet(sheets, 'Hospitals operated by NHS trusts and NHS foundation trusts (England)');
		assert.deepStrictEqual(
			publicBodies.data
				.slice(1)
				.map((row) => [row[column('Consultee')], row[column('Why identified')], row[column('Source')]].map(valueOf)),
			[['Gone Hospital', 'Manually added', 'Removed: Closed']]
		);

		// the Summary counts the two in the report, not the three removed - which it still lists
		const summary = sheets.find((sheet) => sheet.sheet === 'Summary')!.data.map(rowValues);
		assert.deepStrictEqual(
			summary.find((row) => row[0] === 'Administrative boundaries - Total'),
			['Administrative boundaries - Total', 2]
		);
		assert.deepStrictEqual(
			summary.find((row) => row[0] === 'Public bodies - Total'),
			['Public bodies - Total', 0]
		);
		assert.deepStrictEqual(
			summary.find((row) => row[0] === 'Removed'),
			['Removed', 3]
		);
	});

	it('lists a removed Nearby NSIP on its tab, found by the run or added by hand', () => {
		const nsip = {
			feature: { id: 'n', properties: { consulteeCategory: NEARBY_NSIPS, consultee: 'Other Wind Farm (EN010002)' } },
			distanceMetres: 2_000,
			reasons: [{ type: 'nearbyNsip', radiusMetres: 35_000 }]
		} as ConsulteeMatch;
		const sheets = sheetsOf(
			report({
				removed: [
					{ id: 'n', category: NEARBY_NSIPS, name: 'Other Wind Farm (EN010002)', reason: 'Withdrawn', match: nsip },
					{
						id: 's',
						removedAddition: true,
						category: NEARBY_NSIPS,
						name: 'Added Solar (EN010003)',
						reason: 'Not relevant'
					}
				]
			})
		);
		const nsips = sheets.find((sheet) => sheet.sheet === NEARBY_NSIPS)!;
		const [header, ...rows] = nsips.data;
		const values = rows.map((row) =>
			Object.fromEntries(rowValues(header).map((name, index) => [name, valueOf(row[index])]))
		);
		assert.deepStrictEqual(
			values.map((row) => [row.Reference, row.Name, row['Why identified'], row['Distance (km)'], row.Source]),
			[
				['EN010003', 'Added Solar', 'Manually added', null, 'Removed: Not relevant'],
				['EN010002', 'Other Wind Farm', 'Another NSIP within 35km of the site', 2, 'Removed: Withdrawn']
			]
		);
	});

	it("spreads each tab's metadata into a column per attribute, blank where a consultee lacks one", () => {
		const sheets = sheetsOf(
			report({
				identified: [
					match('a', 'Parish, town and community councils', 'Abbey', 'b_host_parish'),
					match('b', 'Parish, town and community councils', 'Barton', 'b_host_parish'),
					match('c', 'Parish, town and community councils', 'Christleton', 'b_host_parish'),
					match('d', 'Parish, town and community councils', 'Dodleston', 'b_host_parish'),
					match(
						'h',
						'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
						'General Hospital',
						'hospitals_10km'
					)
				],
				records: new Map([
					['a', record('a', { metadata: '{"PARNCP":"Abbey","FID":7,"open":true,"area":{"ha":12}}' })],
					['b', record('b', { metadata: '{"FID":8,"PARNCP":null,"note":""}' })],
					// a list of values as text, and not JSON at all kept whole
					['c', record('c', { metadata: '[1,2]' })],
					['d', record('d', { metadata: 'not json' })],
					[
						'h',
						record('h', {
							consulteeCategory: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
							metadata: '{"ODS":"RX1"}'
						})
					]
				])
			})
		);
		const admin = categorySheet(sheets, 'Parish, town and community councils');
		// after the 8 fixed columns, a column per attribute - a nested one under its dotted name
		assert.deepStrictEqual(rowValues(admin.data[0]).slice(8), ['PARNCP', 'FID', 'open', 'area.ha', 'note', 'Metadata']);
		assert.deepStrictEqual(
			admin.data.slice(1).map((row) => rowValues(row).slice(8)),
			[
				['Abbey', 7, true, 12, null, null],
				[null, 8, null, null, null, null],
				[null, null, null, null, null, '1, 2'],
				[null, null, null, null, null, 'not json']
			]
		);
		// numbers and true/false keep their types
		assert.deepStrictEqual(admin.data[1][9], { type: Number, value: 7 });
		assert.deepStrictEqual(admin.data[1][10], { type: Boolean, value: true });
		// a column per attribute, sized to its name
		assert.deepStrictEqual(
			admin.columns.slice(8).map((column) => column.width),
			[12, 12, 12, 12, 12, 12]
		);

		// another tab has its own data's attributes
		const publicBodies = categorySheet(sheets, 'Hospitals operated by NHS trusts and NHS foundation trusts (England)');
		assert.deepStrictEqual(rowValues(publicBodies.data[0]).slice(8), ['ODS']);
		assert.deepStrictEqual(rowValues(publicBodies.data[1]).slice(8), ['RX1']);
	});

	it('reads metadata as plain values - nested, held as text, or listed - never as JSON', () => {
		assert.deepStrictEqual(
			parseMetadata(
				JSON.stringify({
					CODE: 'NEW_FOREST_E_NAT_PARK',
					area: { ha: 12, survey: { year: 2024 } },
					// an earlier export's attributes, nested as text
					meta_json: '{"NAME":"New Forest"}',
					tags: ['a', null, '', 'b'],
					parts: [{ n: 1 }, { n: 2, kind: { name: 'cable' } }],
					note: '{not json',
					empty: []
				})
			),
			{
				CODE: 'NEW_FOREST_E_NAT_PARK',
				'area.ha': 12,
				'area.survey.year': 2024,
				'meta_json.NAME': 'New Forest',
				tags: 'a, b',
				parts: 'n: 1, n: 2; kind.name: cable',
				note: '{not json',
				empty: ''
			}
		);
		// a JSON value that isn't an object, a list of them, and nothing at all
		assert.deepStrictEqual(parseMetadata('"text"'), { Metadata: '"text"' });
		assert.deepStrictEqual(parseMetadata('[{"a":1}]'), { Metadata: 'a: 1' });
		assert.deepStrictEqual(parseMetadata(undefined), {});
	});

	it("summarises the report: its details, each tab's total and labelled lines, then additions and removals", () => {
		const config = parseReportConfig(`
version: 2
defaults: { columns: [consultee], metadata: none, mapKm: 10 }
tabs:
  Administrative boundaries:
    categories:
      Parish, town and community councils: { summary: 'Parish, Town and Community Councils' }
      District councils (lower-tier authorities): { summary: District Councils }
  Public bodies:
    categories:
      Ambulance trusts: { summary: { 1: Ambulance Trusts (1km buffer), 10: Ambulance Trusts (10km buffer) } }
      Internal drainage boards (England): { summary: Internal Drainage Boards }
      Internal drainage boards (Wales): { summary: Internal Drainage Boards }
  NSIPs:
    categories:
      NSIPs: { summary: National infrastructure projects }
`);
		const withDrainage: Ruleset = {
			...ruleset,
			rules: [
				...ruleset.rules,
				{
					id: 'idb',
					name: 'Drainage',
					group: 'Public bodies',
					logicType: 'intersection',
					categories: ['Internal drainage boards (England)', 'Internal drainage boards (Wales)'],
					bufferMetres: 0
				},
				...[1_000, 10_000].map((bufferMetres) => ({
					id: `ambulance_${bufferMetres}`,
					name: 'Ambulance Trusts',
					group: 'Public bodies',
					logicType: 'intersection' as const,
					categories: ['Ambulance trusts'],
					bufferMetres
				}))
			]
		};
		// within 1km meets both conditions - counted on the nearest; the other within 10km only
		const nearAmbulance = {
			...match('n1', 'Ambulance trusts', 'Near Trust', 'ambulance_1000'),
			reasons: [
				{ type: 'condition' as const, conditionId: 'ambulance_10000' },
				{ type: 'condition' as const, conditionId: 'ambulance_1000' }
			]
		};
		const uncategorised = { ...match('u', 'x', 'Unknown', 'odd'), feature: { id: 'u', properties: {} } };
		const sheets = sheetsOf(
			report({
				ruleset: withDrainage,
				identified: [
					nearAmbulance,
					match('n2', 'Ambulance trusts', 'Far Trust', 'ambulance_10000'),
					match('a', 'Parish, town and community councils', 'Abbey', 'b_host_parish'),
					match('z', 'Parish, town and community councils', 'Zeal', 'b_host_parish'),
					match('b', 'Internal drainage boards (England)', 'Board', 'idb'),
					match('d', 'Internal drainage boards (Wales)', 'District', 'idb'),
					match('o', 'Odd', 'Oddity', 'odd'),
					uncategorised as ConsulteeMatch,
					{
						...match('n', NEARBY_NSIPS, 'Neighbouring Solar Farm (EN010200)', 'odd'),
						reasons: [{ type: 'nearbyNsip', radiusMetres: 35_000 }]
					}
				],
				added: [
					{
						category: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
						name: 'Added Hospital',
						reason: 'Asked to be consulted'
					},
					{ category: 'Ambulance trusts', name: 'Added Trust', reason: 'Covers the access road' },
					{ category: NEARBY_NSIPS, name: 'Far Highway (TR010099)', reason: 'Shares the access road' }
				],
				removed: [
					{ id: 'r', category: 'Parish, town and community councils', name: 'Removed Parish', reason: 'Dissolved' }
				],
				accountInfo: { name: 'Test Name 146' }
			}),
			config
		);
		const summary = sheets[0].data;
		const values = summary.map(rowValues);
		const at = (label: string) => values.findIndex((cells) => cells[0] === label);

		assert.deepStrictEqual(values.slice(0, 10), [
			['Consultee report'],
			[],
			['Project', 'Test Solar Farm'],
			['Case reference', 'EN010001'],
			['Boundary file', 'site.geojson'],
			['Boundary received', '6 July 2026'],
			['Ruleset', 'Test ruleset'],
			// 14:00 UTC is 15:00 in the UK in October
			['Report generated date', new Date('2026-10-13T15:00:00Z')],
			['Report generated by', 'Test Name 146'],
			[]
		]);
		assert.deepStrictEqual(summary[7][1], {
			type: Date,
			value: new Date('2026-10-13T15:00:00Z'),
			format: 'd mmmm yyyy hh:mm'
		});
		// each tab's total, then its lines - labelled ones in order, shown at 0, then the rest by name
		// - a category split by buffer counted on each consultee's nearest, one added by hand on its own
		assert.deepStrictEqual(values.slice(at('Group'), at('Identified by the ruleset') + 1), [
			['Group', 'Consultees'],
			['Administrative boundaries - Total', 2],
			['Parish, Town and Community Councils', 2],
			['District Councils', 0],
			['Public bodies - Total', 6],
			['Ambulance Trusts (1km buffer)', 1],
			['Ambulance Trusts (10km buffer)', 1],
			['Internal Drainage Boards', 2],
			['Ambulance trusts', 1],
			['Hospitals operated by NHS trusts and NHS foundation trusts (England)', 1],
			['Energy - Total', 0],
			['Transport - Total', 0],
			['Other - Total', 2],
			['No category', 1],
			['Odd', 1],
			['NSIPs - Total', 2],
			['National infrastructure projects', 2],
			[],
			['Total', 12],
			[],
			['Identified by the ruleset', 9]
		]);
		assert.deepStrictEqual(summary[at('Parish, Town and Community Councils')][0], {
			value: 'Parish, Town and Community Councils',
			indent: 1
		});
		assert.deepStrictEqual(summary[at('Public bodies - Total')][1], { type: Number, value: 6, fontWeight: 'bold' });
		// Nearby NSIPs are summarised like the other groups
		assert.deepStrictEqual(summary[at('National infrastructure projects')][0], {
			value: 'National infrastructure projects',
			indent: 1
		});
		assert.deepStrictEqual(values.slice(at('Manually added')), [
			['Manually added', 3],
			['Removed', 1],
			[],
			['Added consultees'],
			['Consultee', 'Category', 'Reason'],
			[
				'Added Hospital',
				'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
				'Asked to be consulted'
			],
			['Added Trust', 'Ambulance trusts', 'Covers the access road'],
			['Far Highway (TR010099)', NEARBY_NSIPS, 'Shares the access road'],
			[],
			['Removed consultees'],
			['Consultee', 'Category', 'Reason'],
			// the NSIPs are counted above, and listed on their own tab - not listed here
			['Removed Parish', 'Parish, town and community councils', 'Dissolved']
		]);
	});

	it('summarises the report: dealing with edge cases', () => {
		const config = parseReportConfig(`
version: 2
defaults: { columns: [consultee], metadata: none, mapKm: 10 }
tabs:
  Administrative boundaries:
    categories:
      Parish, town and community councils: { summary: 'Parish, Town and Community Councils' }
      District councils (lower-tier authorities): { summary: District Councils }
  Public bodies:
    categories:
      Ambulance trusts: { summary: { 1: Ambulance Trusts (1km buffer), 10: Ambulance Trusts (10km buffer) } }
      Internal drainage boards (England): { summary: Internal Drainage Boards }
      Internal drainage boards (Wales): { summary: Internal Drainage Boards }
  NSIPs:
    categories:
      NSIPs: { summary: National infrastructure projects }
`);
		const sheets = sheetsOf(
			report({
				ruleset,
				identified: [],
				added: [],
				removed: []
			}),
			config
		);
		const summary = sheets[0].data;
		const values = summary.map(rowValues);
		const at = (label: string) => values.findIndex((cells) => cells[0] === label);

		assert.deepStrictEqual(values.slice(0, 10), [
			['Consultee report'],
			[],
			['Project', 'Test Solar Farm'],
			['Case reference', 'EN010001'],
			['Boundary file', 'site.geojson'],
			['Boundary received', '6 July 2026'],
			['Ruleset', 'Test ruleset'],
			// 14:00 UTC is 15:00 in the UK in October
			['Report generated date', new Date('2026-10-13T15:00:00Z')],
			['Report generated by', ''],
			[]
		]);

		assert.deepStrictEqual(summary[8][1], {
			value: '',
			backgroundColor: '#FFDD00',
			borderStyle: 'thin',
			borderColor: '#0B0C0C'
		});

		assert.deepStrictEqual(summary[7][1], {
			type: Date,
			value: new Date('2026-10-13T15:00:00Z'),
			format: 'd mmmm yyyy hh:mm'
		});

		// each tab's total, then its lines - labelled ones in order, shown at 0, then the rest by name
		// - a category split by buffer counted on each consultee's nearest, one added by hand on its own
		assert.deepStrictEqual(values.slice(at('Group'), at('Identified by the ruleset') + 1), [
			['Group', 'Consultees'],
			['Administrative boundaries - Total', 0],
			['Parish, Town and Community Councils', 0],
			['District Councils', 0],
			['Public bodies - Total', 0],
			['Ambulance Trusts (1km buffer)', 0],
			['Ambulance Trusts (10km buffer)', 0],
			['Internal Drainage Boards', 0],
			['Energy - Total', 0],
			['Transport - Total', 0],
			['Other - Total', 0],
			['NSIPs - Total', 0],
			['National infrastructure projects', 0],
			[],
			['Total', 0],
			[],
			['Identified by the ruleset', 0]
		]);
		assert.deepStrictEqual(summary[at('Parish, Town and Community Councils')][0], {
			value: 'Parish, Town and Community Councils',
			indent: 1
		});
		assert.deepStrictEqual(summary[at('Public bodies - Total')][1], { type: Number, value: 0, fontWeight: 'bold' });
		// Nearby NSIPs are summarised like the other groups
		assert.deepStrictEqual(summary[at('National infrastructure projects')][0], {
			value: 'National infrastructure projects',
			indent: 1
		});
		assert.deepStrictEqual(values.slice(at('Manually added')), [
			['Manually added', 0],
			['Removed', 0],
			[],
			['Added consultees'],
			['Consultee', 'Category', 'Reason'],
			[],
			['Removed consultees'],
			// none found: a count of 0 above, and no empty NSIP table
			['Consultee', 'Category', 'Reason']
		]);
	});

	it("gives the NSIPs tab GIS-255's columns, and the Summary only their count", () => {
		const nsip = {
			feature: { id: 'n', properties: { consulteeCategory: NEARBY_NSIPS, consultee: 'Other Wind Farm (EN010002)' } },
			distanceMetres: 12_345,
			reasons: [{ type: 'nearbyNsip', radiusMetres: 35_000 }]
		} as ConsulteeMatch;
		const added = { id: 'h', category: NEARBY_NSIPS, name: 'Far Highway (TR010099)', reason: '' };
		const sheets = buildReportSheets(
			report({
				identified: [nsip],
				added: [added],
				records: new Map([['n', { metadata: JSON.stringify({ Stage: 'Pre-application' }) } as ConsulteeAreaRecord]])
			})
		);
		const nsips = sheets.find((sheet) => sheet.sheet === NEARBY_NSIPS)!.data.map(rowValues);
		assert.deepStrictEqual(nsips, [
			['Reference', 'Name', 'Type', 'Sub-type', 'Stage', 'Why identified', 'Distance (km)'],
			['TR010099', 'Far Highway', 'Transport', 'Highways', null, 'Manually added', null],
			[
				'EN010002',
				'Other Wind Farm',
				'Energy',
				'Generating Stations',
				'Pre-application',
				'Another NSIP within 35km of the site',
				12.35
			]
		]);
		const summary = sheets[0].data.map(rowValues);
		assert.ok(summary.some((cells) => cells[0] === 'National infrastructure projects' && cells[1] === 2));
		assert.ok(!summary.some((cells) => cells[0] === 'List of National infrastructure projects'));
	});

	it('lists a Nearby NSIP without a name as blanks, rather than leaving it out', () => {
		const unnamed = {
			feature: { id: 'n', properties: { consulteeCategory: NEARBY_NSIPS, consultee: null } },
			distanceMetres: 100,
			reasons: [{ type: 'nearbyNsip', radiusMetres: 10_000 }]
		} as unknown as ConsulteeMatch;
		const nsips = sheetsOf(report({ identified: [unnamed] })).find((sheet) => sheet.sheet === NEARBY_NSIPS)!;
		const [header, row] = nsips.data.map(rowValues);
		const values = Object.fromEntries(header.map((name, index) => [name, row[index]]));
		assert.deepStrictEqual(
			[
				values.Reference,
				values.Name,
				values.Type,
				values['Sub-type'],
				values['Why identified'],
				values['Distance (km)']
			],
			[null, null, null, null, 'Another NSIP within 10km of the site', 0.1]
		);
	});

	it("finds a consultee's nearest buffer from the conditions that found it - none without a buffer condition", () => {
		const rules: Ruleset = {
			...ruleset,
			rules: [
				...ruleset.rules,
				{ id: 'touching', name: 'Touching', group: 'Other', logicType: 'intersection', categories: ['Odd'] },
				{
					id: 'bordering',
					name: 'Bordering',
					group: 'Other',
					logicType: 'bordering',
					categories: ['Odd'],
					hostCategory: 'Odd'
				}
			]
		};
		const found = (...conditionIds: string[]) =>
			({
				...match('x', 'Odd', 'X', 'odd'),
				reasons: conditionIds.map((conditionId) => ({ type: 'condition', conditionId }))
			}) as ConsulteeMatch;
		assert.equal(nearestBufferKm(found('hospitals_10km', 'b_host_parish'), rules), 0);
		assert.equal(nearestBufferKm(found('hospitals_10km'), rules), 10);
		// a condition with no buffer set must touch the site
		assert.equal(nearestBufferKm(found('touching'), rules), 0);
		assert.equal(nearestBufferKm(found('bordering', 'retired'), rules), undefined);
		assert.equal(
			nearestBufferKm({ ...found(), reasons: [{ type: 'nearby', radiusMetres: 20_000 }] } as ConsulteeMatch, rules),
			undefined
		);
	});

	it('writes times as a clock in the UK shows them, in summer and winter', () => {
		assert.deepStrictEqual(ukClockTime(new Date('2026-07-01T08:35:20Z')), new Date('2026-07-01T09:35:20Z'));
		assert.deepStrictEqual(ukClockTime(new Date('2026-12-01T09:35:00Z')), new Date('2026-12-01T09:35:00Z'));
		// past midnight in the UK, still the day before in UTC
		assert.deepStrictEqual(ukClockTime(new Date('2026-06-30T23:30:00Z')), new Date('2026-07-01T00:30:00Z'));
	});

	it('leaves details it does not have blank, and lists no additions or removals when there are none', () => {
		const summary = sheetsOf(report({ boundaryFileName: null, boundaryReceivedDate: null }))[0].data.map(rowValues);
		const row = (label: string) => summary.find((cells) => cells[0] === label);
		assert.deepStrictEqual(row('Boundary file'), ['Boundary file', null]);
		assert.deepStrictEqual(row('Boundary received'), ['Boundary received', null]);
		// always left to fill in
		assert.deepStrictEqual(row('Report generated by'), ['Report generated by', '']);
		assert.deepStrictEqual(summary.slice(-5), [
			['Added consultees'],
			['Consultee', 'Category', 'Reason'],
			[],
			['Removed consultees'],
			['Consultee', 'Category', 'Reason']
		]);
	});

	it('gives a consultee added by hand its stored region and metadata', () => {
		const admin = categorySheet(
			sheetsOf(
				report({
					records: new Map([['p', record('p', { region: 'Stored region' })]]),
					added: [
						{
							id: 'p',
							category: 'Parish, town and community councils',
							name: 'Picked Parish',
							reason: 'Borders the site'
						}
					]
				})
			),
			'Parish, town and community councils'
		);
		assert.deepStrictEqual(rowValues(admin.data[1]), [
			'Picked Parish',
			'Parish, town and community councils',
			null,
			null,
			null,
			'Stored region',
			'Borders the site',
			'Manually added',
			1
		]);
	});

	it('leaves cells blank for a consultee with no name, category or region anywhere', () => {
		const unnamed = {
			feature: { id: 'u', properties: { consulteeCategory: null, consultee: null, region: null } },
			distanceMetres: null,
			reasons: [{ type: 'condition', conditionId: 'b_host_parish' }]
		} as unknown as ConsulteeMatch;
		const admin = categorySheet(sheetsOf(report({ identified: [unnamed] })), 'No category');
		assert.deepStrictEqual(rowValues(admin.data[1]), [
			null,
			null,
			null,
			null,
			null,
			null,
			'"B" host Parish Councils: intersects the site',
			'Test ruleset ruleset'
		]);
	});

	it('names the file by reference, ruleset and date, without characters file systems reject', () => {
		assert.equal(reportFileName(report()), 'EN010001 Test ruleset consultees 2026-10-13.xlsx');
		// the ZIP holding the workbook and the maps
		assert.equal(reportFileName(report(), 'zip'), 'EN010001 Test ruleset consultee report 2026-10-13.zip');
		assert.equal(
			reportFileName(report({ caseReference: 'EN/01:02' })),
			'EN-01-02 Test ruleset consultees 2026-10-13.xlsx'
		);
	});

	it("builds each tab from config/report.yaml's own columns and metadata", () => {
		const generator = {
			...match('g', 'Electricity generators with compulsory purchase order powers', 'Solar Farm', 'odd', 2_500),
			reasons: [{ type: 'condition' as const, conditionId: 'generators' }]
		};
		const withGenerators: Ruleset = {
			...ruleset,
			rules: [
				...ruleset.rules,
				{
					id: 'generators',
					name: 'Electricity generators',
					group: 'Energy',
					logicType: 'intersection',
					categories: ['Electricity generators with compulsory purchase order powers'],
					bufferMetres: 10_000
				}
			]
		};
		const sheets = buildReportSheets(
			report({
				ruleset: withGenerators,
				identified: [generator, match('a', 'Parish, town and community councils', 'Abbey', 'b_host_parish')],
				records: new Map([
					[
						'g',
						record('g', {
							consultee: 'Solar Farm',
							consulteeCategory: 'Electricity generators with compulsory purchase order powers',
							consulteeSubcategory: 'Solar',
							metadata: JSON.stringify({ NAME: 'Solar Farm (England)', PRIMARY_TYPE: 'Solar', LAT: '51.3' })
						})
					],
					[
						'a',
						record('a', { consultee: 'Abbey', metadata: JSON.stringify({ CODE: 'E04000001', NAME: 'Abbey', FID: 7 }) })
					]
				])
			})
		);
		const energy = categorySheet(sheets, 'Electricity generators with compulsory purchase order powers');
		// the attributes come from config/report.yaml as it stands, so adding or removing one there
		// doesn't need this test changing - it checks the tab follows the config, not what's in it
		const listed = categorySettings('Electricity generators with compulsory purchase order powers').metadata;
		assert.ok(Array.isArray(listed) && listed.some(({ attribute }) => attribute === 'PRIMARY_TYPE'));
		const headings = [...new Set(listed.map(({ heading }) => heading))];
		assert.deepStrictEqual(rowValues(energy.data[0]), [
			'ID',
			'Consultee',
			'Category',
			'Subcategory',
			'Subcategory description',
			'Distance from site (km)',
			'Why identified',
			'Source',
			// every attribute the category lists, blank where this consultee has none
			...headings
		]);
		const primaryType = listed.find(({ attribute }) => attribute === 'PRIMARY_TYPE')!.heading;
		assert.deepStrictEqual(
			rowValues(energy.data[1]).slice(-headings.length),
			headings.map((heading) => (heading === primaryType ? 'Solar' : null))
		);
		const admin = categorySheet(sheets, 'Parish, town and community councils');
		// only the attributes listed - CODE, not NAME (the Consultee column already has it) or FID
		assert.deepStrictEqual(rowValues(admin.data[0]), [
			'ID',
			'Consultee',
			'Category',
			'Why identified',
			'Why identified reason code',
			'Source',
			'External code'
		]);
		assert.deepStrictEqual(rowValues(admin.data[1]).slice(-1), ['E04000001']);
		// no tab shows a consultee's region
		assert.ok(sheets.slice(1).every((sheet) => !rowValues(sheet.data[0]).includes('Region')));
	});

	it('omits the unwanted public body and energy metadata and normalises transport booleans', () => {
		const harbour = 'Dock and harbour authorities';
		const police = 'Police and crime commissioners';
		const landscape = 'National Landscapes - areas of outstanding natural beauty (England)';
		const generator = 'Electricity generators with compulsory purchase order powers';
		const categories = [harbour, police, landscape, generator];
		const withRules: Ruleset = {
			...ruleset,
			rules: [
				...ruleset.rules,
				...categories.map((category, index) => ({
					id: `rule-${index}`,
					name: category,
					group: index === 0 ? 'Transport' : index === 3 ? 'Energy' : 'Public bodies',
					logicType: 'intersection' as const,
					categories: [category]
				}))
			]
		};
		const sheets = buildReportSheets(
			report({
				ruleset: withRules,
				identified: categories.map((category, index) => match(`${index}`, category, category, `rule-${index}`)),
				records: new Map(
					categories.map((category, index) => [
						`${index}`,
						record(`${index}`, {
							consulteeCategory: category,
							metadata: JSON.stringify({
								MAJOR_PORT: 'TRUE',
								STATUTORY_HARBOUR_AUTHORITY: false,
								COMPETENT_HARBOUR_AUTHORITY: 'false',
								PFA22CD: 'E1',
								PFA22NM: 'Police force',
								CODE: 'A1',
								NAT_ENG_CODE: 'NE1',
								INSTALLED_CAPACITY_MW: 123,
								COMMISSIONED_DATE: '2020',
								DUKES_REFERENCE: 'D1'
							})
						})
					])
				)
			})
		);
		const transport = categorySheet(sheets, harbour);
		const transportHeaders = rowValues(transport.data[0]);
		const transportValues = rowValues(transport.data[1]);
		assert.deepStrictEqual(
			['Major port', 'Statutory harbour authority', 'Competent harbour authority'].map(
				(name) => transportValues[transportHeaders.indexOf(name)]
			),
			['True', 'False', 'False']
		);
		for (const [category, forbidden] of [
			[police, ['Police force area']],
			[landscape, ['Natural England code']],
			[generator, ['Capacity (MW)', 'Commissioned', 'DUKES reference']]
		] as const) {
			const headers = rowValues(categorySheet(sheets, category).data[0]);
			assert.ok(forbidden.every((heading) => !headers.includes(heading)));
		}
	});

	it('has the columns config/report.yaml lists for its tab, in its order - any of the stored ones', () => {
		const config = parseReportConfig(
			[
				'version: 2',
				'defaults:',
				'  columns: [lastUpdated, consultee, distanceKm, consulteeAreaId, geometryType, sourceId, group, subcategory, subcategoryDescription, source]',
				'  metadata: none',
				'  mapKm: 10'
			].join('\n')
		);
		const admin = categorySheet(
			sheetsOf(
				report({
					identified: [match('a', 'Parish, town and community councils', 'Abbey', 'b_host_parish', 2500)],
					records: new Map([
						[
							'a',
							record('a', {
								consultee: 'Abbey',
								sourceId: 'local_authorities_PAR_EW_00001',
								consulteeGroup: 'Local Authorities',
								consulteeSubcategory: 'Active',
								consulteeSubcategoryDescription: 'Railway line in use'
							})
						]
					]),
					// one the run found, with its distance; one added by name alone
					added: [
						{
							id: 'p',
							category: 'Parish, town and community councils',
							name: 'Picked',
							reason: 'r',
							distanceMetres: 1000
						},
						{ category: 'Parish, town and community councils', name: 'Typed', reason: 'r' }
					]
				}),
				config
			),
			'Parish, town and community councils'
		);
		assert.deepStrictEqual(rowValues(admin.data[0]), [
			'Last updated',
			'Consultee',
			'Distance from site (km)',
			'Consultee area id',
			'Geometry type',
			'ID',
			'Group',
			'Subcategory',
			'Subcategory description',
			'Source'
		]);
		assert.deepStrictEqual(admin.data.slice(1).map(rowValues), [
			[
				new Date('2026-10-01T09:00:00Z'),
				'Abbey',
				2.5,
				'a',
				'Polygon',
				'local_authorities_PAR_EW_00001',
				'Local Authorities',
				'Active',
				'Railway line in use',
				'Test ruleset ruleset'
			],
			[null, 'Picked', 1, 'p', null, null, null, null, null, 'Manually added'],
			[null, 'Typed', null, null, null, null, null, null, null, 'Manually added']
		]);
		assert.deepStrictEqual(
			admin.columns.map((column) => column.width),
			[18, 36, 12, 38, 16, 30, 22, 22, 40, 36]
		);
	});

	it("exports each category's metadata as config/report.yaml sets - shared headings share a column", () => {
		const config = parseReportConfig(
			[
				'version: 2',
				'defaults: { columns: [consultee], metadata: all, mapKm: 10 }',
				'tabs:',
				'  Administrative boundaries:',
				'    categories:',
				'      Parish, town and community councils: { metadata: { PARNCP23CD: ONS code, PARNCP23NM: Name } }',
				'      Unitary authorities: { metadata: { LAD24CD: ONS code } }',
				'  Public bodies:',
				'    categories:',
				'      Hospitals operated by NHS trusts and NHS foundation trusts (England): { metadata: none }'
			].join('\n')
		);
		const withUnitaries: Ruleset = {
			...ruleset,
			rules: [
				...ruleset.rules,
				{
					id: 'b_host_ua',
					name: '"B" host Unitary Authorities',
					group: 'Administative boundaries',
					logicType: 'intersection',
					categories: ['Unitary authorities'],
					bufferMetres: 0
				}
			]
		};
		const sheets = sheetsOf(
			report({
				ruleset: withUnitaries,
				identified: [
					match('p', 'Parish, town and community councils', 'Abbey', 'b_host_parish'),
					match('u', 'Unitary authorities', 'Cheshire West', 'b_host_ua'),
					match(
						'h',
						'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
						'General Hospital',
						'hospitals_10km'
					)
				],
				records: new Map([
					[
						'p',
						record('p', { consultee: 'Abbey', metadata: '{"PARNCP23CD":"E04000001","PARNCP23NM":"Abbey","FID":1}' })
					],
					[
						'u',
						record('u', {
							consultee: 'Cheshire West',
							consulteeCategory: 'Unitary authorities',
							metadata: '{"LAD24CD":"E06000050"}'
						})
					],
					[
						'h',
						record('h', {
							consulteeCategory: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
							metadata: '{"ODS":"RX1"}'
						})
					]
				])
			}),
			config
		);
		const admin = categorySheet(sheets, 'Parish, town and community councils');
		// the listed attributes only, under their headings
		assert.deepStrictEqual(rowValues(admin.data[0]), ['Consultee', 'ONS code', 'Name']);
		assert.deepStrictEqual(admin.data.slice(1).map(rowValues), [['Abbey', 'E04000001', 'Abbey']]);
		const unitaries = categorySheet(sheets, 'Unitary authorities');
		assert.deepStrictEqual(unitaries.data.map(rowValues), [
			['Consultee', 'ONS code'],
			['Cheshire West', 'E06000050']
		]);
		// none - no metadata columns at all
		const publicBodies = categorySheet(sheets, 'Hospitals operated by NHS trusts and NHS foundation trusts (England)');
		assert.deepStrictEqual(rowValues(publicBodies.data[0]), ['Consultee']);
	});

	it('fills a shared heading from the first listed attribute with a value', () => {
		const selection = [
			{ attribute: 'NAME_W', heading: 'Name' },
			{ attribute: 'NAME', heading: 'Name' },
			{ attribute: 'MISSING', heading: 'Code' }
		];
		assert.deepStrictEqual(
			[...exportedMetadata({ NAME_W: '', NAME: 'Abbey' }, selection)],
			[
				['Name', 'Abbey'],
				['Code', undefined]
			]
		);
		assert.deepStrictEqual([...exportedMetadata({ NAME_W: 'Abaty', NAME: 'Abbey' }, selection)][0], ['Name', 'Abaty']);
	});
});
