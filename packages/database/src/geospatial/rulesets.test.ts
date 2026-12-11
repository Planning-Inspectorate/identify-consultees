import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { parseReferenceDataConfig } from '../seed/reference-data.ts';
import {
	acceptedConsulteeTypes,
	buildRulesetFromCsv,
	getRuleset,
	isIdentified,
	loadRulesets,
	parseCsv,
	parseRulesetCsv,
	parseRulesetSettings,
	RULESET_SETTINGS,
	rulesetCategoryProblems,
	rulesetIdFromFileName,
	rulesetNameFromFileName,
	RULESETS,
	type RulesetSettings
} from './rulesets.ts';

// running a ruleset is the Python function's job now - see apps/function-python/intersector/test_screening.py

const HEADER = 'Group hierarchy,Group,Category,Consultee Type(s),Logic,Buffer (km)';

const SETTINGS = `
version: 1
default: b
names:
  c: Ruleset C
consulteeTypes:
  Railways:
    categories: [Railways]
  Parish Councils bordering Host Parish Councils:
    categories: ['Parish, town and community councils']
    hostCategory: 'Parish, town and community councils'
logic:
  Intersects application site: intersection
  Intersects application site buffer: buffer
  Borders host authority: bordering
categoriesAwaitingData: [Canal or inland navigation authorities]
`;

describe('parseRulesetSettings', () => {
	test('reads the default, the names, and what each wording means, keyed case- and space-insensitively', () => {
		const settings = parseRulesetSettings(SETTINGS);
		assert.equal(settings.default, 'b');
		assert.deepEqual(settings.names, { c: 'Ruleset C' });
		assert.deepEqual(
			[...settings.consulteeTypes],
			[
				['railways', { categories: ['Railways'] }],
				[
					'parish councils bordering host parish councils',
					{ categories: ['Parish, town and community councils'], hostCategory: 'Parish, town and community councils' }
				]
			]
		);
		assert.equal(settings.logic.get('intersects application site buffer'), 'buffer');
		assert.deepEqual([...settings.categoriesAwaitingData], ['Canal or inland navigation authorities']);
	});

	test('lists the accepted consultee type wordings as written, and which await data', () => {
		const settings = parseRulesetSettings(
			SETTINGS.replace(
				'consulteeTypes:\n',
				'consulteeTypes:\n  Canals  England:\n    categories: [Canal or inland navigation authorities]\n'
			)
		);
		assert.deepEqual(acceptedConsulteeTypes(settings), [
			{ wording: 'Canals  England', awaitingData: true },
			{ wording: 'Railways', awaitingData: false },
			{ wording: 'Parish Councils bordering Host Parish Councils', awaitingData: false }
		]);
		// the real settings: every wording, the ones with no data yet among them
		const real = acceptedConsulteeTypes();
		assert.ok(real.length > 30);
		// every category the rulesets name has data now - the last four came with the 2026-11-02 export
		assert.ok(real.every(({ awaitingData }) => !awaitingData));
	});

	test('a wording with no consulteeTypes entry awaits nothing', () => {
		const settings = parseRulesetSettings(SETTINGS);
		assert.deepEqual(acceptedConsulteeTypes({ ...settings, consulteeTypeWordings: ['No such wording'] }), [
			{ wording: 'No such wording', awaitingData: false }
		]);
	});

	test('treats names and categoriesAwaitingData as optional', () => {
		const settings = parseRulesetSettings(
			SETTINGS.replace(/names:\n {2}c: Ruleset C\n/, '').replace(
				'categoriesAwaitingData: [Canal or inland navigation authorities]',
				''
			)
		);
		assert.deepEqual(settings.names, {});
		assert.deepEqual([...settings.categoriesAwaitingData], []);
	});

	test('reads config/rulesets/rulesets.yaml', () => {
		assert.ok(RULESET_SETTINGS.consulteeTypes.size > 0);
	});

	for (const [title, text, message] of [
		['an empty file', '', /must be a version 1 document/],
		['another version', 'version: 2', /must be a version 1 document/],
		['an unknown top-level key', `${SETTINGS}\nname: {}`, /the document has "name"/],
		['no default', SETTINGS.replace('default: b', ''), /default must be the file name/],
		['names as a list', SETTINGS.replace(/names:\n {2}c: Ruleset C/, 'names: [c]'), /names must map file names/],
		['a blank name', SETTINGS.replace('Ruleset C', '" "'), /names.c must be a display name/],
		[
			'no consultee types',
			SETTINGS.replace(/consulteeTypes:[^]*?logic:/, 'consulteeTypes: {}\nlogic:'),
			/consulteeTypes must map/
		],
		[
			'a repeated wording',
			SETTINGS.replace('  Railways:', '  RAILWAYS:\n    categories: [Railways]\n  Railways:'),
			/consulteeTypes lists "Railways" twice/
		],
		[
			'a consultee type without settings',
			SETTINGS.replace('  Railways:\n    categories: [Railways]', '  Railways: Railway'),
			/consulteeTypes.Railways must set categories/
		],
		['a typo in a consultee type', SETTINGS.replace('    hostCategory:', '    host:'), /has "host"/],
		['no categories', SETTINGS.replace('categories: [Railways]', 'categories: []'), /Railways.categories must list/],
		[
			'a blank host category',
			SETTINGS.replace("hostCategory: 'Parish, town and community councils'", 'hostCategory: ""'),
			/hostCategory must be a consultee category/
		],
		['an unknown logic', SETTINGS.replace(': buffer', ': nearby'), /must be intersection, buffer or bordering/],
		[
			'awaiting categories as text',
			SETTINGS.replace('[Canal or inland navigation authorities]', 'Canal or inland navigation authorities'),
			/categoriesAwaitingData must list/
		]
	] as const) {
		test(`refuses ${title}, naming the setting`, () => {
			assert.throws(() => parseRulesetSettings(text), message);
		});
	}
});

describe('parseCsv', () => {
	test('splits rows and fields as Excel saves them, including quoted commas and quotes', () => {
		assert.deepEqual(parseCsv('\uFEFFa,b,c\r\n1,"two, three","say ""hi"""\r\n\r\n4,,6'), [
			['a', 'b', 'c'],
			['1', 'two, three', 'say "hi"'],
			['4', '', '6']
		]);
	});

	test('keeps a line break inside a quoted field, and a last row with no line ending', () => {
		assert.deepEqual(parseCsv('a,b\n"line one\nline two",x'), [
			['a', 'b'],
			['line one\nline two', 'x']
		]);
	});

	test('treats a lone carriage return as a row break and a trailing comma as an empty last field', () => {
		assert.deepEqual(parseCsv('a,\rb,c'), [
			['a', ''],
			['b', 'c']
		]);
		assert.deepEqual(parseCsv('a,b,'), [['a', 'b', '']]);
	});
});

describe('parseRulesetCsv', () => {
	test('maps a host authority row to its category, named with its authority letter', () => {
		const [rule] = parseRulesetCsv(
			`${HEADER}\n1,Administative boundaries,B Host Authority,Unitary Authorities,Intersects application site,0`
		);
		assert.deepEqual(rule, {
			id: 'b_host_unitary_authorities',
			name: '"B" host Unitary Authorities',
			shortName: 'B',
			// the workbook's Group, as written - the report's export tabs follow it
			group: 'Administative boundaries',
			logicType: 'intersection',
			categories: ['Unitary authorities'],
			bufferMetres: 0,
			// the workbook's "B Host Authority" - the maps draw its consultees as hosts
			authorityRole: 'host'
		});
	});

	test('maps a bordering row to its categories and host, quoting the host letter in its name', () => {
		const [rule] = parseRulesetCsv(
			`${HEADER}\n1,Administative boundaries,D Bordering Authority,"County Councils, Unitary Authorities, National Parks & Broads bordering C Host County Councils",Borders host authority,0`
		);
		assert.deepEqual(rule, {
			id: 'd_bordering_county_councils_unitary_authorities_national_parks_broads_bordering_c_host_county_councils',
			name: '"D" County Councils, Unitary Authorities, National Parks & Broads bordering "C" host County Councils',
			shortName: 'D',
			group: 'Administative boundaries',
			logicType: 'bordering',
			categories: [
				'County councils (upper-tier authorities)',
				'Unitary authorities',
				'National Parks UK (England)',
				'National Parks UK (Wales)'
			],
			hostCategory: 'County councils (upper-tier authorities)',
			authorityRole: 'bordering'
		});
	});

	test('stores the applicable A-D letter as each authority rule short name, or an empty string if its not a letter', () => {
		const rules = parseRulesetCsv(
			[
				HEADER,
				'1,Administative boundaries,A Bordering Authority,Community Councils bordering B Host Community Councils,Borders host authority,0',
				'1,Administative boundaries,B Host Authority,Parish / Town / Community Councils,Intersects application site,0',
				'1,Administative boundaries,D Bordering Authority,"County Councils, Unitary Authorities, National Parks & Broads bordering C Host County Councils",Borders host authority,0',
				'1,Administative boundaries,C Host Authority,County Councils (Upper Tier Authorities),Intersects application site,0',
				'1,Administative boundaries,Greater London Authority,Greater London Authority,Intersects application site buffer,35',
				'1,Administative boundaries,a Bordering Authority,"District Councils, Unitary Authorities, National Parks & Broads bordering B Host District Councils",Borders host authority,0'
			].join('\n')
		);
		assert.deepEqual(
			rules.map((rule) => rule.shortName),
			['A', 'B', 'D', 'C', '', 'A']
		);
	});

	test('takes a buffer in km, keeps a row the same buffer and type apart, and reads a blank buffer as 0', () => {
		const rules = parseRulesetCsv(
			[
				HEADER,
				'2,Public bodies,,Ambulance Trusts,Intersects application site buffer,1',
				'2,Public bodies,,Ambulance Trusts,Intersects application site buffer,10',
				'5,Other,,cheshire  BRINE area,intersects application site,',
				// and a row simply short of the column, which reads the missing cell as blank too
				'4,Transport,,Railways,Intersects application site'
			].join('\n')
		);
		assert.deepEqual(
			rules.map((rule) => [rule.id, rule.name, rule.bufferMetres, rule.categories]),
			[
				['ambulance_trusts_1km', 'Ambulance Trusts', 1000, ['Ambulance trusts']],
				['ambulance_trusts_10km', 'Ambulance Trusts', 10000, ['Ambulance trusts']],
				// matched case- and space-insensitively, named as written
				['cheshire_brine_area', 'cheshire  BRINE area', 0, ['Cheshire brine subsidence district']],
				['railways', 'Railways', 0, ['Railways']]
			]
		);
		assert.deepEqual(
			rules.map((rule) => rule.shortName),
			['', '', '', '']
		);
	});

	const invalid: [string, string, RegExp][] = [
		[
			'an unknown consultee type',
			'2,Public bodies,,Space Agencies,Intersects application site,0',
			/Unknown consultee type in ruleset row 2 .* add it to consulteeTypes in config\/rulesets\/rulesets.yaml/
		],
		[
			'an unknown logic',
			'2,Public bodies,,Ambulance Trusts,Near the site,0',
			/Unknown logic "Near the site" .* add it to logic/
		],
		[
			'a buffer that is not a number',
			'2,Public bodies,,Ambulance Trusts,Intersects application site buffer,ten',
			/must be a number/
		],
		[
			'a negative buffer',
			'2,Public bodies,,Ambulance Trusts,Intersects application site buffer,-1',
			/must be a number/
		],
		[
			'a buffer without the buffer logic',
			'2,Public bodies,,Ambulance Trusts,Intersects application site,5',
			/Only a buffer logic can have a buffer/
		],
		[
			'a bordering row with no host',
			'2,Public bodies,,Ambulance Trusts,Borders host authority,0',
			/needs a host authority/
		],
		[
			'two rows that would share an id',
			'2,Public bodies,,Ambulance Trusts,Intersects application site buffer,1\n2,Public bodies,,Ambulance Trusts,Intersects application site buffer,1',
			/both be condition "ambulance_trusts_1km"/
		]
	];
	for (const [name, rows, error] of invalid) {
		test(`throws, naming the row, on ${name}`, () => {
			assert.throws(() => parseRulesetCsv(`${HEADER}\n${rows}`), error);
		});
	}

	test('throws on a CSV missing an expected column, or with no header at all', () => {
		assert.throws(() => parseRulesetCsv('Group,Category\n1,2'), /missing expected column "Group hierarchy"/);
		assert.throws(() => parseRulesetCsv(''), /missing expected column/);
	});
});

describe('buildRulesetFromCsv', () => {
	test('wraps every row of a ruleset CSV as one ruleset', () => {
		const ruleset = buildRulesetFromCsv(
			'test-ruleset',
			'Test ruleset',
			`${HEADER}\n4,Transport,,Railways,Intersects application site buffer,10\n2,Public bodies,,Hospitals operated by NHS Trusts and NHS Foundation Trusts (England),Intersects application site buffer,10`
		);
		assert.equal(ruleset.id, 'test-ruleset');
		assert.equal(ruleset.name, 'Test ruleset');
		assert.deepEqual(
			ruleset.rules.map((rule) => rule.categories),
			[['Railways'], ['Hospitals operated by NHS trusts and NHS foundation trusts (England)']]
		);
	});
});

describe('ruleset names from file names', () => {
	test('the id is the file name, kebab-cased, without the _ruleset.csv suffix', () => {
		assert.equal(rulesetIdFromFileName('england_wales_post_20240430_ruleset.csv'), 'england-wales-post-20240430');
		assert.equal(rulesetIdFromFileName('Offshore_Wind_ruleset.csv'), 'offshore-wind');
	});

	test('the display name capitalises words, keeps joining words lower case and writes out dates', () => {
		assert.equal(
			rulesetNameFromFileName('england_wales_post_20240430_ruleset.csv'),
			'England Wales post 30 April 2024'
		);
		assert.equal(
			rulesetNameFromFileName('england_and_wales_pre_20240430_ruleset.csv'),
			'England and Wales pre 30 April 2024'
		);
		// a leading joining word is still capitalised, and an impossible date is left as it is
		assert.equal(rulesetNameFromFileName('post_20241301_ruleset.csv'), 'Post 20241301');
		// so is a date-shaped word whose day is out of range (April has no 32nd)
		assert.equal(rulesetNameFromFileName('wales_20240432_ruleset.csv'), 'Wales 20240432');
	});
});

describe('loadRulesets', () => {
	const row = '4,Transport,,Railways,Intersects application site buffer,10';

	function withRulesets(files: string[], run: (dir: string) => void) {
		const dir = mkdtempSync(path.join(tmpdir(), 'rulesets-'));
		try {
			for (const file of files) {
				writeFileSync(path.join(dir, file), `${HEADER}\n${row}\n`);
			}
			run(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const settings = (overrides: Partial<RulesetSettings>): RulesetSettings => ({
		...parseRulesetSettings(SETTINGS),
		names: {},
		...overrides
	});

	test('loads every *_ruleset.csv in file-name order, named from the file, and ignores other files', () => {
		withRulesets(['wales_ruleset.csv', 'england_post_20240430_ruleset.csv', 'notes.csv'], (dir) => {
			assert.deepEqual(
				loadRulesets(dir, settings({ default: 'england_post_20240430' })).map((ruleset) => [
					ruleset.id,
					ruleset.name,
					ruleset.rules.length
				]),
				[
					['england-post-20240430', 'England post 30 April 2024', 1],
					['wales', 'Wales', 1]
				]
			);
		});
	});

	test('puts the default ruleset first, wherever its file sorts, and names any the settings name', () => {
		withRulesets(['a_ruleset.csv', 'b_ruleset.csv', 'c_ruleset.csv'], (dir) => {
			assert.deepEqual(
				loadRulesets(dir, parseRulesetSettings(SETTINGS)).map((ruleset) => [ruleset.id, ruleset.name]),
				[
					['b', 'B'],
					['a', 'A'],
					['c', 'Ruleset C']
				]
			);
		});
	});

	test("refuses a default or a name for a file that isn't there, naming it", () => {
		withRulesets(['a_ruleset.csv', 'b_ruleset.csv'], (dir) => {
			assert.throws(
				() => loadRulesets(dir, settings({ default: 'missing' })),
				/rulesets.yaml: default names "missing", but there's no missing_ruleset.csv - use one of a, b/
			);
			assert.throws(
				() => loadRulesets(dir, settings({ default: 'a', names: { c: 'Ruleset C' } })),
				/names.c names "c", but there's no c_ruleset.csv/
			);
		});
	});

	test('refuses two rulesets with the same name', () => {
		withRulesets(['a_ruleset.csv', 'b_ruleset.csv'], (dir) => {
			assert.throws(
				() => loadRulesets(dir, settings({ default: 'a', names: { b: 'A' } })),
				/two rulesets would both be named "A"/
			);
		});
	});

	test('names the file a bad row is in', () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'rulesets-'));
		try {
			writeFileSync(path.join(dir, 'a_ruleset.csv'), `${HEADER}\n${row}\n`);
			writeFileSync(path.join(dir, 'b_ruleset.csv'), `${HEADER}\n${row.replace('Intersects', 'Intersect')}\n`);
			assert.throws(
				() => loadRulesets(dir, settings({ default: 'a' })),
				/^Error: b_ruleset.csv: Unknown logic "Intersect application site buffer" in ruleset row 2 \("Railways"\)/
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('fails loudly rather than starting with no rulesets', () => {
		withRulesets([], (dir) => {
			assert.throws(() => loadRulesets(dir), /No ruleset exports/);
		});
	});
});

describe('isIdentified', () => {
	test('is true when any condition matched, false when only the nearby search found it', () => {
		assert.equal(
			isIdentified({
				reasons: [
					{ type: 'nearby', radiusMetres: 20000 },
					{ type: 'condition', conditionId: 'railways_10km' }
				]
			}),
			true
		);
		assert.equal(isIdentified({ reasons: [{ type: 'nearby', radiusMetres: 20000 }] }), false);
	});

	test('is true for a Nearby NSIP - another case near the site is report content', () => {
		assert.equal(isIdentified({ reasons: [{ type: 'nearbyNsip', radiusMetres: 10000 }] }), true);
	});
});

describe('rulesets registry', () => {
	// checks only what holds for whichever rulesets are saved, so adding, removing or renaming one
	// in config/rulesets needs no change here - loadRulesets's own tests pin the loading rules
	test('loads one ruleset for each *_ruleset.csv in config/rulesets, the default first', () => {
		const files = readdirSync(path.join(import.meta.dirname, '../../../../config/rulesets')).filter((file) =>
			file.endsWith('_ruleset.csv')
		);
		assert.deepEqual(RULESETS.map((ruleset) => ruleset.id).sort(), files.map(rulesetIdFromFileName).sort());
		assert.equal(RULESETS[0].id, rulesetIdFromFileName(`${RULESET_SETTINGS.default}_ruleset.csv`));
		for (const ruleset of RULESETS) {
			assert.ok(ruleset.name.trim(), `${ruleset.id} has no name`);
			assert.ok(ruleset.rules.length > 0, `${ruleset.id} has no conditions`);
		}
	});

	test('every condition matches a category the reference data has, or one deliberately awaiting data', () => {
		// from config/reference-data.yaml, so a new dataset needs no change here
		assert.deepEqual(rulesetCategoryProblems(), []);
	});

	test('names each condition matching a category with no data, and each stale category awaiting data', () => {
		const reference = parseReferenceDataConfig(`version: 1
datasets:
  PAR_EW: Parish, town and community councils
  OWF_EW: { category: Offshore wind export cables and sites, subcategories: { Export Cables: Offshore wind export cables and sites } }
groups:
  Administrative boundaries: ['Parish, town and community councils', Canal or inland navigation authorities, Railways]
  Energy: [Offshore wind export cables and sites]
`);
		const rule = (name: string, categories: string[], hostCategory?: string) => ({
			id: name,
			name,
			group: 'Other',
			logicType: 'intersection' as const,
			categories,
			...(hostCategory ? { hostCategory } : {})
		});
		const rulesets = [
			{
				id: 'a',
				name: 'Ruleset A',
				rules: [
					rule('Parishes', ['Parish, town and community councils']),
					// a subcategory's category has data too
					rule('Cables', ['Offshore wind export cables and sites']),
					rule('Canals', ['Canal or inland navigation authorities']),
					rule(
						'Bordering',
						['Parish, town and community councils'],
						'Hospitals operated by NHS trusts and NHS foundation trusts (England)'
					),
					rule('Rail', ['Railways'])
				]
			}
		];
		const settings = {
			...RULESET_SETTINGS,
			categoriesAwaitingData: new Set([
				'Canal or inland navigation authorities',
				'Parish, town and community councils',
				'Dock and harbour authorities'
			])
		};
		assert.deepEqual(rulesetCategoryProblems(rulesets, settings, reference), [
			'Ruleset A, Bordering: matches Hospitals operated by NHS trusts and NHS foundation trusts (England), which no dataset in reference-data.yaml loads as - add its dataset there, or list it under categoriesAwaitingData in rulesets.yaml',
			'Ruleset A, Rail: matches Railways, which no dataset in reference-data.yaml loads as - add its dataset there, or list it under categoriesAwaitingData in rulesets.yaml',
			'rulesets.yaml: categoriesAwaitingData lists Parish, town and community councils, which has data now - take it out',
			'rulesets.yaml: categoriesAwaitingData lists Dock and harbour authorities, which no ruleset names - take it out'
		]);
	});

	test("every condition id fits the screening function's 200-character limit", () => {
		const longest = Math.max(...RULESETS.flatMap((ruleset) => ruleset.rules.map((rule) => rule.id.length)));
		assert.ok(longest <= 200, `longest condition id is ${longest} characters`);
	});

	test('getRuleset finds each ruleset by id and returns undefined for an unknown one', () => {
		for (const ruleset of RULESETS) {
			assert.equal(getRuleset(ruleset.id), ruleset);
		}
		assert.equal(getRuleset('not-a-real-ruleset'), undefined);
	});
});
