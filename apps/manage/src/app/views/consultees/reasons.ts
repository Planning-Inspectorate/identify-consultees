import type {
	ConsulteeMatch,
	ConsulteeReason,
	Ruleset
} from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';

/** A distance as the report pages give it - `10km`, `2.5km`. */
export function kilometres(metres: number): string {
	return `${Number((metres / 1000).toFixed(2))}km`;
}

/**
 * One reason a consultee was identified, as the report pages show it: the ruleset condition it met
 * ("Hospitals: within 10km of the site", "\"B\" host District Councils: intersects the site", or a
 * bordering condition's own description), the general search ("Within 20km of the site"), or for a
 * Nearby NSIP, its distance ("Another NSIP within 10km of the site"). A condition the ruleset no
 * longer has - it can't happen within one request, but the text shouldn't vanish if it did - falls
 * back to its id.
 */
export function describeReason(reason: ConsulteeReason, ruleset: Ruleset): string {
	if (reason.type === 'nearby') {
		return `Within ${kilometres(reason.radiusMetres)} of the site`;
	}
	if (reason.type === 'nearbyNsip') {
		return `Another NSIP within ${kilometres(reason.radiusMetres)} of the site`;
	}
	const rule = ruleset.rules.find((candidate) => candidate.id === reason.conditionId);
	if (!rule) {
		return reason.conditionId;
	}
	if (rule.logicType === 'bordering') {
		return rule.name;
	}
	const bufferMetres = rule.bufferMetres ?? 0;
	return `${rule.name}: ${bufferMetres > 0 ? `within ${kilometres(bufferMetres)} of the site` : 'intersects the site'}`;
}

/**
 * Every reason a consultee was identified, in the order the run gave them, each once. The report
 * pages leave out the nearby search (`nearby: false`): the report is about what the ruleset
 * identified, and being within 20km is only context, shown on the maps.
 */
export function describeReasons(match: ConsulteeMatch, ruleset: Ruleset, options: { nearby?: boolean } = {}): string[] {
	const reasons = options.nearby === false ? match.reasons.filter((reason) => reason.type !== 'nearby') : match.reasons;
	return [...new Set(reasons.map((reason) => describeReason(reason, ruleset)))];
}

function describeShortReason(reason: ConsulteeReason, ruleset: Ruleset): string {
	if (reason.type !== 'condition') {
		return '';
	}
	return ruleset.rules.find((candidate) => candidate.id === reason.conditionId)?.shortName ?? '';
}

/**
 * Every compact reason for a report row: a parsed rule's short name, or its normal description when
 * that rule is no longer available. Regular parsed rules use their name without buffer wording.
 */
export function describeShortReasons(
	match: ConsulteeMatch,
	ruleset: Ruleset,
	options: { nearby?: boolean } = {}
): string[] {
	const reasons = options.nearby === false ? match.reasons.filter((reason) => reason.type !== 'nearby') : match.reasons;
	return [...new Set(reasons.map((reason) => describeShortReason(reason, ruleset)))];
}
