import type { ConsulteeMatch, Ruleset } from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeReason, describeReasons, describeShortReasons } from './reasons.ts';

const ruleset: Ruleset = {
	id: 'r',
	name: 'R',
	rules: [
		{
			id: 'hospital',
			name: 'Hospitals',
			logicType: 'intersection',
			categories: ['Hospitals operated by NHS trusts and NHS foundation trusts (England)'],
			bufferMetres: 10_000,
			shortName: 'Hospitals'
		},
		{
			id: 'fire',
			name: 'Fire and Rescue',
			shortName: 'Fire and Rescue',
			logicType: 'intersection',
			categories: ['Fire'],
			bufferMetres: 500
		},
		{
			id: 'host',
			name: 'Host councils',
			shortName: 'B',
			logicType: 'intersection',
			categories: ['Council'],
			bufferMetres: 0
		},
		// no buffer at all means the same as 0: it must touch the site
		{ id: 'onr', name: 'ONR sites', logicType: 'intersection', categories: ['Office for Nuclear Regulation sites'] },
		{
			id: 'bordering',
			name: '"A" parishes bordering "B" host parishes',
			shortName: 'A',
			logicType: 'bordering',
			categories: ['Parish, town and community councils'],
			hostCategory: 'Parish, town and community councils'
		}
	]
};

describe('describeReason', () => {
	for (const [conditionId, expected] of [
		['hospital', 'Hospitals: within 10km of the site'],
		['fire', 'Fire and Rescue: within 0.5km of the site'],
		['host', 'Host councils: intersects the site'],
		['onr', 'ONR sites: intersects the site'],
		['bordering', '"A" parishes bordering "B" host parishes'],
		['not-in-this-ruleset', 'not-in-this-ruleset']
	]) {
		it(`describes the ${conditionId} condition`, () => {
			assert.equal(describeReason({ type: 'condition', conditionId }, ruleset), expected);
		});
	}

	it('describes the general nearby search', () => {
		assert.equal(describeReason({ type: 'nearby', radiusMetres: 20_000 }, ruleset), 'Within 20km of the site');
	});

	it('describes a Nearby NSIP by the distance it was looked for within', () => {
		assert.equal(
			describeReason({ type: 'nearbyNsip', radiusMetres: 10_000 }, ruleset),
			'Another NSIP within 10km of the site'
		);
	});
});

describe('describeShortReasons', () => {
	it('uses rule short names in reason order, joining repeated values once', () => {
		const match: ConsulteeMatch = {
			feature: { id: 'a', properties: {} },
			distanceMetres: 0,
			reasons: [
				{ type: 'condition', conditionId: 'bordering' },
				{ type: 'condition', conditionId: 'host' },
				{ type: 'condition', conditionId: 'bordering' },
				{ type: 'nearby', radiusMetres: 20_000 }
			]
		};
		assert.deepEqual(describeShortReasons(match, ruleset, { nearby: false }), ['A', 'B']);
		assert.deepEqual(describeShortReasons(match, ruleset), ['A', 'B', '']);
	});

	it('deduplicates repeated reasons', () => {
		const match: ConsulteeMatch = {
			feature: { id: 'a', properties: {} },
			distanceMetres: 0,
			reasons: [
				{ type: 'condition', conditionId: 'bordering' },
				{ type: 'condition', conditionId: 'bordering' }
			]
		};
		assert.deepEqual(describeShortReasons(match, ruleset, { nearby: false }), ['A']);
		assert.deepEqual(describeShortReasons(match, ruleset), ['A']);
	});

	it('deduplicates compact values produced by different conditions', () => {
		const match: ConsulteeMatch = {
			feature: { id: 'a', properties: {} },
			distanceMetres: 0,
			reasons: [
				{ type: 'condition', conditionId: 'bordering' },
				{ type: 'condition', conditionId: 'bordering-copy' }
			]
		};
		const rulesWithRepeatedCode: Ruleset = {
			...ruleset,
			rules: [...ruleset.rules, { ...ruleset.rules.find((rule) => rule.id === 'bordering')!, id: 'bordering-copy' }]
		};
		assert.deepEqual(describeShortReasons(match, rulesWithRepeatedCode), ['A']);
	});

	it('falls back to an empty string if there is no description', () => {
		const match = {
			feature: { id: 'a', properties: {} },
			distanceMetres: 0,
			reasons: [
				{ type: 'condition', conditionId: 'onr' },
				{ type: 'condition', conditionId: 'retired-condition' }
			]
		} as ConsulteeMatch;
		assert.deepEqual(describeShortReasons(match, ruleset), ['']);
	});
});

describe('describeReasons', () => {
	it('keeps the order the run gave and drops repeated text', () => {
		const match: ConsulteeMatch = {
			feature: { id: 'a', properties: {} },
			distanceMetres: 0,
			reasons: [
				{ type: 'condition', conditionId: 'host' },
				{ type: 'nearby', radiusMetres: 20_000 },
				{ type: 'nearby', radiusMetres: 20_000 }
			]
		};
		assert.deepEqual(describeReasons(match, ruleset), [
			'Host councils: intersects the site',
			'Within 20km of the site'
		]);
		// the report pages leave the nearby search out
		assert.deepEqual(describeReasons(match, ruleset, { nearby: false }), ['Host councils: intersects the site']);
	});
});
