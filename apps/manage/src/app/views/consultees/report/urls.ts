/**
 * The consultee selections the report pages carry in their URLs. There's no server-side state:
 * which consultee areas the user removed (via a category's Change page) lives in the `exclude`
 * query params - each a small JSON object recording the match id it excludes and the reason it
 * was removed - and consultees added by hand live in repeated `add` params, so the check page's
 * counts, the category page's rows and the maps drawn from the same URL always agree.
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';

// Front Door's firewall (the managed rule set in infrastructure/front-door.tf) scores plain JSON in
// a query string as an injection attempt - its quotes, colons and words add up past the block
// threshold, and the request never reaches the app. So each entry travels base64url-encoded
// (`eyJ...` is how `{"` encodes); one that arrives as plain JSON, from a link made before, still reads.
const ENCODED_JSON = /^eyJ[A-Za-z0-9_-]*$/;

/** A selection entry as its URL param carries it: JSON, base64url-encoded. */
export function encodeSelectionEntry(entry: Record<string, string>): string {
	return Buffer.from(JSON.stringify(entry), 'utf8').toString('base64url');
}

/** A selection entry's JSON, from its URL param - base64url-encoded, or plain from an older link. */
export function decodeSelectionEntry(raw: string): string {
	return ENCODED_JSON.test(raw) ? Buffer.from(raw, 'base64url').toString('utf8') : raw;
}

/** Every value of a possibly-repeated query param (`?exclude=a&exclude=b` parses to an array). */
export function queryValues(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.filter((item): item is string => typeof item === 'string' && item !== '');
	}
	return typeof value === 'string' && value !== '' ? [value] : [];
}

/** A consultee removed on a category's Change page, with the reason given for removing it. */
export interface RemovedConsultee {
	/** The removed consultee's stable id, when one was available. */
	id?: string;
	/** A removal that only dropped a hand-added entry; its id must not exclude a ruleset result. */
	removedAddition?: true;
	/** The category it was removed from - the page whose Removed consultees section lists it. */
	category: string;
	name: string;
	/** Why it was removed - required by the remove form. */
	reason: string;
}

/**
 * The consultee removals on the request: each `exclude` param is a small JSON object
 * (`{"i":id,"a":"1","c":category,"n":name,"r":reason}`, with `a` only for a dropped hand-added
 * entry, base64url-encoded - see ENCODED_JSON) - one param per entry so a removal and its reason
 * can't drift out of step, and encoded JSON so any name/reason text survives a query string
 * unambiguously. A bare `exclude=<id>` value (a link predating reasons, or the static map's)
 * still excludes that match but has nothing to list in a Removed consultees section.
 * Malformed or incomplete entries are ignored rather than failing the page.
 */
export function removedConsultees(value: unknown): RemovedConsultee[] {
	return queryValues(value).flatMap((raw) => {
		const entry = parseEntry(raw);
		if (entry === undefined) {
			return [{ id: raw, category: '', name: '', reason: '' }];
		}
		return entry ? [entry] : [];
	});
}

/** A selection entry's fields - an add's and a removal's are the same. */
interface SelectionEntry {
	id?: string;
	removedAddition?: true;
	category: string;
	name: string;
	reason: string;
}

/**
 * An `add` or `exclude` param's entry: undefined when it isn't a JSON object (a bare id), null when
 * it is but has no category or name.
 */
function parseEntry(raw: string): SelectionEntry | null | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(decodeSelectionEntry(raw));
	} catch {
		return undefined;
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return undefined;
	}
	const { i, c, n, r, a } = parsed as { i?: unknown; c?: unknown; n?: unknown; r?: unknown; a?: unknown };
	if (typeof c !== 'string' || c === '' || typeof n !== 'string' || n === '') {
		return null;
	}
	return {
		...(typeof i === 'string' && i !== '' ? { id: i } : {}),
		...(a === '1' ? { removedAddition: true } : {}),
		category: c,
		name: n,
		reason: typeof r === 'string' ? r : ''
	};
}

/** The consultee_area ids of the nearby consultees added by hand (a typed name matched to one). */
export function addedMatchIds(adds: readonly AddedConsultee[]): Set<string> {
	return new Set(adds.flatMap((add) => (add.id ? [add.id] : [])));
}

/** The consultee_area ids a removal list excludes, as a Set for `has()` lookups. */
export function excludedMatchIds(removed: readonly RemovedConsultee[]): Set<string> {
	return new Set(removed.flatMap((removal) => (removal.id && !removal.removedAddition ? [removal.id] : [])));
}

/** The excluded consultee_area ids on the request - see removedConsultees for the param shapes. */
export function excludedIds(value: unknown): Set<string> {
	return excludedMatchIds(removedConsultees(value));
}

/**
 * A consultee added by hand on a category's Change page: one matched to reference data, with an
 * area to map, or a legacy name-only entry carried by an older URL.
 */
export interface AddedConsultee {
	/** The matched consultee's consultee_area id - absent for a legacy name-only addition. */
	id?: string;
	/** The ruleset category it was added under - the page and check-page count it belongs to. */
	category: string;
	name: string;
	/** Why it was identified, shown in the Identified column. */
	reason: string;
}

/**
 * The manually-added consultees on the request: each `add` param is a small JSON object
 * (`{"i":consulteeAreaId,"c":category,"n":name,"r":reason}`, base64url-encoded - see ENCODED_JSON)
 * - one param per entry so they can't drift out of step,
 * and encoded JSON so any name/reason text survives a query string unambiguously. Malformed or
 * incomplete entries are ignored rather than failing the page.
 */
export function addedConsultees(value: unknown): AddedConsultee[] {
	return queryValues(value).flatMap((raw) => parseEntry(raw) ?? []);
}

function encodeEntry(entry: SelectionEntry): string {
	// an id-only removal round-trips as the bare param it arrived as
	if (!entry.name) {
		return entry.id ?? '';
	}
	return encodeSelectionEntry({
		...(entry.id ? { i: entry.id } : {}),
		...(entry.removedAddition ? { a: '1' } : {}),
		c: entry.category,
		n: entry.name,
		r: entry.reason
	});
}

/**
 * The consultee-selection state a report URL carries: removed consultees (each excluding its
 * match, if it was one, and listed in the category page's Removed consultees section) and
 * manually-added consultees, in page order. Every report-page URL builder takes the same shape
 * so state can't be dropped by passing a link through the wrong helper.
 */
export interface ConsulteeSelection {
	removed: readonly RemovedConsultee[];
	adds: readonly AddedConsultee[];
}

/**
 * A long selection's single param: `selection=`, the removals and adds as one JSON object
 * (`{"x":[[id,category,name,reason],...],"a":[...]}`), deflated and base64url-encoded. An entry a
 * param each is about 200 characters, so a big scheme's 30 removals made a 6KB URL - past which
 * Front Door and Node refuse it. Deflated, the repeated categories and keys shrink: 100 removals
 * come to about 4KB. Short selections keep a param an entry (appendSelection), which read better.
 */
const COMPACT_PARAM = 'selection';
// the per-entry params' length past which a URL carries the compact param instead
const COMPACT_ABOVE = 1_500;
// a compact param inflates to no more than this - a crafted one can't make the app inflate gigabytes
const MAX_INFLATED_BYTES = 1_000_000;

/**
 * The longest report URL the add and remove forms will make: Front Door refuses a URL past 8KB, and
 * the static map's and download's links carry the selection too. A change that would pass it is
 * refused on its form (fitsInReportUrl) rather than leading to a page that can't load.
 */
export const MAX_REPORT_URL_LENGTH = 7_000;

/** What the add and remove forms say when the change wouldn't fit (fitsInReportUrl). */
export const TOO_MANY_CHANGES =
	"This report can't keep any more changes - shorten the reason, or create the report with the changes made so far";

/** Whether a report URL is short enough to use - see MAX_REPORT_URL_LENGTH. */
export function fitsInReportUrl(url: string): boolean {
	return url.length <= MAX_REPORT_URL_LENGTH;
}

const entryFields = (entry: SelectionEntry): string[] => [
	entry.id ?? '',
	entry.category,
	entry.name,
	entry.reason,
	entry.removedAddition ? 'add' : ''
];

export function encodeCompactSelection(selection: ConsulteeSelection): string {
	const json = JSON.stringify({ x: selection.removed.map(entryFields), a: selection.adds.map(entryFields) });
	return deflateRawSync(json, { level: 9 }).toString('base64url');
}

/** One compact entry, as its param-per-entry form reads: a removal may be a bare id. */
function compactEntry(fields: unknown, bareIdAllowed: boolean): SelectionEntry | undefined {
	if (!Array.isArray(fields) || !fields.every((field) => typeof field === 'string')) {
		return undefined;
	}
	const [id, category, name, reason = '', removedAddition] = fields as string[];
	if (category && name) {
		return {
			...(id ? { id } : {}),
			...(removedAddition === 'add' ? { removedAddition: true as const } : {}),
			category,
			name,
			reason
		};
	}
	return bareIdAllowed && id && !name ? { id, category: '', name: '', reason: '' } : undefined;
}

/** A compact `selection=` param's removals and adds - none when it can't be read. */
function decodeCompactSelection(raw: unknown): ConsulteeSelection {
	const [value] = queryValues(raw);
	if (!value) {
		return NO_SELECTION;
	}
	try {
		const json = inflateRawSync(Buffer.from(value, 'base64url'), { maxOutputLength: MAX_INFLATED_BYTES });
		const { x, a } = JSON.parse(json.toString('utf8')) as { x?: unknown; a?: unknown };
		const entries = (list: unknown, bareIdAllowed: boolean) =>
			Array.isArray(list) ? list.flatMap((fields) => compactEntry(fields, bareIdAllowed) ?? []) : [];
		return { removed: entries(x, true), adds: entries(a, false) };
	} catch {
		return NO_SELECTION;
	}
}

/**
 * The selection a report-page request's query params carry: the compact `selection=` param, and
 * `exclude=` and `add=` a param an entry - a link may have either, from before or after the change.
 */
export function consulteeSelection(query?: Record<string, unknown>): ConsulteeSelection {
	const compact = decodeCompactSelection(query?.[COMPACT_PARAM]);
	return {
		removed: [...compact.removed, ...removedConsultees(query?.exclude)],
		adds: [...compact.adds, ...addedConsultees(query?.add)]
	};
}

/** No removals and no additions - the selection the map page's links carry. */
const NO_SELECTION: ConsulteeSelection = { removed: [], adds: [] };

function appendSelection(url: string, selection: ConsulteeSelection): string {
	const params = [
		...selection.removed.map((removal) => `exclude=${encodeURIComponent(encodeEntry(removal))}`),
		...selection.adds.map((add) => `add=${encodeURIComponent(encodeEntry(add))}`)
	];
	if (params.length === 0) {
		return url;
	}
	const query = params.join('&');
	// the picker URL only carries a query string once a ruleset is chosen, so the param may need
	// to open it
	const separator = url.includes('?') ? '&' : '?';
	return query.length > COMPACT_ABOVE
		? `${url}${separator}${COMPACT_PARAM}=${encodeCompactSelection(selection)}`
		: `${url}${separator}${query}`;
}

/** A report page's URL: the case's page at `path`, its ruleset, any `params`, then the selection. */
function reportPageUrl(
	caseId: string,
	path: string,
	rulesetId: string,
	selection: ConsulteeSelection,
	params = ''
): string {
	return appendSelection(
		`/consultees/${encodeURIComponent(caseId)}/${path}?ruleset=${encodeURIComponent(rulesetId)}${params}`,
		selection
	);
}

const categoryParam = (category: string) => `&category=${encodeURIComponent(category)}`;

/**
 * The ruleset picker page - where the boundary page's "Continue" and the check page's
 * "Change"/back links lead. `rulesetId` is present only when the user has already picked a
 * ruleset (the links the check page builds) - the picker's radios are never pre-selected, so
 * the boundary page's "Continue" leads here without one.
 */
export function rulesetUrl(caseId: string, rulesetId?: string, selection: ConsulteeSelection = NO_SELECTION): string {
	let url = `/consultees/${encodeURIComponent(caseId)}/ruleset`;
	if (rulesetId) {
		url += `?ruleset=${encodeURIComponent(rulesetId)}`;
	}
	return appendSelection(url, selection);
}

/**
 * The check page's answer a "Change" link changes (`?change=`) - the project, its shapefile or the
 * ruleset. That step's page then goes back, and on, to the check page, keeping the other answers,
 * rather than on through the rest of the journey.
 */
export type ChangedStep = 'project' | 'shapefile' | 'ruleset';

/**
 * The answer being changed, the ruleset to keep and - a project change's - the check page's
 * case, so the project search's "Back to draft report" can return to it. None unless step and
 * ruleset are both in the query.
 */
export function changedStep(
	query: Record<string, unknown> = {}
): { step: ChangedStep; rulesetId: string; caseId?: string } | undefined {
	const [step] = queryValues(query.change);
	const [rulesetId] = queryValues(query.ruleset);
	const [caseId] = queryValues(query.case);
	return (step === 'project' || step === 'shapefile' || step === 'ruleset') && rulesetId
		? { step, rulesetId, ...(caseId ? { caseId } : {}) }
		: undefined;
}

/**
 * The check page's project Change link: the project search, keeping the ruleset for the project
 * picked and the check page's own case and selection - so its "Back to draft report" returns to
 * the draft without changing the project.
 */
export function changeProjectUrl(
	caseId: string,
	rulesetId: string,
	selection: ConsulteeSelection = NO_SELECTION
): string {
	const url = `/?change=project&ruleset=${encodeURIComponent(rulesetId)}`;
	return appendSelection(caseId ? `${url}&case=${encodeURIComponent(caseId)}` : url, selection);
}

/**
 * The boundary page: on through the journey, or - with `change` - changing the check page's
 * project or shapefile, keeping its ruleset and, for the shapefile, its selection.
 */
export function boundaryUrl(
	caseId: string,
	change?: { step: 'project' | 'shapefile'; rulesetId: string; caseId?: string },
	selection: ConsulteeSelection = NO_SELECTION
): string {
	const url = `/consultees/${encodeURIComponent(caseId)}`;
	if (!change) {
		return url;
	}
	// a project change keeps the check page's case too - its back link to the search keeps it
	// for "Back to draft report"
	const originCase = change.step === 'project' && change.caseId ? `&case=${encodeURIComponent(change.caseId)}` : '';
	return appendSelection(
		`${url}?change=${change.step}&ruleset=${encodeURIComponent(change.rulesetId)}${originCase}`,
		selection
	);
}

/** The check page's ruleset Change link: the picker, its back link and answer both leading back to the check page. */
export function changeRulesetUrl(
	caseId: string,
	rulesetId: string,
	selection: ConsulteeSelection = NO_SELECTION
): string {
	return appendSelection(
		`/consultees/${encodeURIComponent(caseId)}/ruleset?ruleset=${encodeURIComponent(rulesetId)}&change=ruleset`,
		selection
	);
}

/** The report check page ("Identify consultees" destination) for a boundary/ruleset/selection. */
export function reportUrl(caseId: string, rulesetId: string, selection: ConsulteeSelection = NO_SELECTION): string {
	return reportPageUrl(caseId, 'report', rulesetId, selection);
}

/** The "Report created" confirmation page the check page's Generate report leads to. */
export function reportCreatedUrl(
	caseId: string,
	rulesetId: string,
	selection: ConsulteeSelection = NO_SELECTION
): string {
	return reportPageUrl(caseId, 'report/created', rulesetId, selection);
}

/** The Report created page's download: the report's workbook and maps in a ZIP (see export/controller.ts). */
export function reportDownloadUrl(
	caseId: string,
	rulesetId: string,
	selection: ConsulteeSelection = NO_SELECTION
): string {
	return reportPageUrl(caseId, 'report/download', rulesetId, selection);
}

/** A category's Change page - the identified consultees table under the map. */
export function consulteesUrl(
	caseId: string,
	rulesetId: string,
	category: string,
	selection: ConsulteeSelection = NO_SELECTION
): string {
	return reportPageUrl(caseId, 'report/consultees', rulesetId, selection, categoryParam(category));
}

/** The "Add a consultee" page a category page's Add consultee link opens - posts back to the same URL. */
export function addConsulteeUrl(
	caseId: string,
	rulesetId: string,
	category: string,
	selection: ConsulteeSelection = NO_SELECTION
): string {
	return reportPageUrl(caseId, 'report/consultees/add', rulesetId, selection, categoryParam(category));
}

/** Where the add page's autocomplete asks for suggestions as a name is typed - it adds `&q=`. */
export function addConsulteeSuggestionsUrl(
	caseId: string,
	rulesetId: string,
	category: string,
	selection: ConsulteeSelection = NO_SELECTION
): string {
	return reportPageUrl(caseId, 'report/consultees/add/suggestions', rulesetId, selection, categoryParam(category));
}

/**
 * The consultee a Change page row's Remove link targets: a ruleset match by feature id, or a
 * hand-added consultee by its stable id, or its index for a legacy entry with no id.
 */
export type RemovalTarget = { matchId: string } | { addId: string } | { addedIndex: number };

/**
 * The "Remove consultee" page with no target yet - the category map's feature Remove links add
 * `&match=`, `&addId=` or legacy `&added=` to it, as the table rows' Remove links do.
 */
export function removeConsulteePageUrl(
	caseId: string,
	rulesetId: string,
	category: string,
	selection: ConsulteeSelection = NO_SELECTION
): string {
	return reportPageUrl(caseId, 'report/consultees/remove', rulesetId, selection, categoryParam(category));
}

/**
 * The "Remove consultee" form on a category page - posts back to the same URL with the reason.
 * Several targets (a bulk removal) ride along as repeated `match`/`addId`/`added` params.
 */
export function removeConsulteeUrl(
	caseId: string,
	rulesetId: string,
	category: string,
	target: RemovalTarget | RemovalTarget[],
	selection: ConsulteeSelection = NO_SELECTION
): string {
	const targetParam = (Array.isArray(target) ? target : [target])
		.map((t) => {
			if ('matchId' in t) return `&match=${encodeURIComponent(t.matchId)}`;
			if ('addId' in t) return `&addId=${encodeURIComponent(t.addId)}`;
			return `&added=${encodeURIComponent(String(t.addedIndex))}`;
		})
		.join('');
	return reportPageUrl(caseId, 'report/consultees/remove', rulesetId, selection, categoryParam(category) + targetParam);
}

/**
 * The bare "Remove consultee" path a category page's bulk form submits to: a GET form replaces
 * its action's query string with its fields, so ruleset, category, the selection and the
 * checked `match`/`addId`/`added` targets all travel as inputs rather than in this URL.
 */
export function bulkRemoveConsulteeUrl(caseId: string): string {
	return `/consultees/${encodeURIComponent(caseId)}/report/consultees/remove`;
}

/**
 * The selection as repeated query-param name/value pairs - for the bulk form's hidden inputs,
 * which re-encode each `exclude`/`add` entry the way appendSelection puts them in a URL.
 */
export function selectionParams(selection: ConsulteeSelection): { name: string; value: string }[] {
	return [
		...selection.removed.map((removal) => ({ name: 'exclude', value: encodeEntry(removal) })),
		...selection.adds.map((add) => ({ name: 'add', value: encodeEntry(add) }))
	];
}

/**
 * The static map for one category's visible (non-excluded) matches, with the nearby consultees
 * added by hand (`include`) drawn as identified - legacy name-only additions have no area to map.
 */
export function categoryStaticMapUrl(
	caseId: string,
	rulesetId: string,
	category: string,
	selection: ConsulteeSelection = NO_SELECTION
): string {
	let url = `/consultees/${encodeURIComponent(caseId)}/results/static-map?ruleset=${encodeURIComponent(rulesetId)}${categoryParam(category)}`;
	for (const id of excludedMatchIds(selection.removed)) {
		url += `&exclude=${encodeURIComponent(id)}`;
	}
	for (const add of selection.adds) {
		if (add.id && add.category === category) {
			url += `&include=${encodeURIComponent(add.id)}`;
		}
	}
	return url;
}
