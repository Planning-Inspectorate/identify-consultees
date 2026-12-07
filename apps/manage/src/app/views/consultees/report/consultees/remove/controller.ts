import type { ManageService } from '#service';
import type { Ruleset } from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import { isIdentified } from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import type { AsyncRequestHandler, AsyncRequestHandlerWithBody } from '@planning-inspectorate/core/util';
import type { Response } from 'express';
import { generateRuleSetError } from '../../../../errors/error-messages.ts';
import { describeReasons } from '../../../reasons.ts';
import { resolveCase, resolveCaseSummary } from '../../../resolve-case.ts';
import type { RulesetRunStore } from '../../../run-ruleset.ts';
import { firstQueryValue, requestedRuleset, runRulesetSafely } from '../../../run-ruleset.ts';
import { categoryDisplayName } from '../../categories.ts';
import { addedConsulteeReason, consulteeName } from '../../report-consultees.ts';
import type { ConsulteeSelection, RemovalTarget } from '../../urls.ts';
import {
	consulteeSelection,
	consulteesUrl,
	excludedMatchIds,
	fitsInReportUrl,
	queryValues,
	removeConsulteeUrl,
	TOO_MANY_CHANGES
} from '../../urls.ts';
import type { RemoveConsulteeViewModel } from './view-model.ts';

/** One consultee being removed: what to drop/exclude, and its name and why it was identified. */
interface ResolvedRemovalTarget {
	target: RemovalTarget;
	name: string;
	identified: string[];
}

interface RemoveConsulteeContext {
	caseId: string;
	ruleset: Ruleset;
	/** The category it's being removed from - the page caption, as the Add a consultee page's. */
	category: string;
	selection: ConsulteeSelection;
	/** The consultees being removed - one row of the summary table each, in param order. */
	targets: ResolvedRemovalTarget[];
	/** Whether or not the ruleset failed to run */
	failed: boolean;
}

/**
 * The case/ruleset/category and consultees a "Remove consultee" request targets: each `?match=`
 * is a ruleset match's feature id (resolved by running the ruleset - every one must be in this
 * category and not already removed), each `?addId=` an ID-bearing hand-added consultee's stable id,
 * and each `?added=` an index into the `add` params. A bulk removal from the category
 * page's checkboxes arrives the same way, just with the params repeated - or, when that page's
 * Select all box submits it (which only happens without JS, as
 * consultee-select.js strips its name), a `?select-all=` that means every listed consultee.
 * No targets at all is the bulk form's own missed selection - "Remove selected consultees" with nothing
 * ticked - so the request goes back to the category page for it to flag (`error=select`), a
 * form-validation failure rather than a missing page. Anything else - a case or ruleset that
 * isn't found, or a target that doesn't resolve - 404s. `undefined` means a response has
 * already been sent. If the ruleset fails, redirect to the service unavailable page.
 */
async function removeConsulteeContext(
	service: ManageService,
	caseId: string,
	query: Record<string, unknown>,
	res: Response,
	store?: RulesetRunStore
): Promise<RemoveConsulteeContext | undefined> {
	const ruleset = requestedRuleset(query.ruleset);
	if (!ruleset) {
		res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
		return undefined;
	}
	const category = firstQueryValue(query.category);
	const selection = consulteeSelection(query);
	const matchIds = queryValues(query.match);
	const addedIds = queryValues(query.addId);
	const addedIndexes = queryValues(query.added);
	const selectAll = queryValues(query['select-all']).length > 0;
	if (!selectAll && matchIds.length === 0 && addedIds.length === 0 && addedIndexes.length === 0) {
		res.redirect(`${consulteesUrl(caseId, ruleset.id, category, selection)}&error=select`);
		return undefined;
	}

	const targets: ResolvedRemovalTarget[] = [];
	let resolvedCaseId = caseId;

	if (matchIds.length > 0 || selectAll) {
		const project = await resolveCase(service.db, caseId);
		if (!project) {
			res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
			return undefined;
		}
		resolvedCaseId = project.id;
		const { consultees, failed } = await runRulesetSafely(service, project, ruleset, store);
		if (failed) {
			return {
				failed: true,
				caseId: resolvedCaseId,
				ruleset,
				category,
				selection,
				targets
			};
		}
		const excluded = excludedMatchIds(selection.removed);
		// select-all wants every match the category page listed: identified by a condition
		// (nearby-only consultees aren't in the report), in this category, not already removed
		const wantedMatchIds = selectAll
			? consultees
					.filter(
						(match) =>
							isIdentified(match) &&
							match.feature.properties.consulteeCategory === category &&
							!excluded.has(match.feature.id)
					)
					.map((match) => match.feature.id)
			: matchIds;
		for (const matchId of wantedMatchIds) {
			const match = consultees.find((consultee) => consultee.feature.id === matchId);
			// a stale or crafted link - every match has to be listed in this category: identified
			// by a condition (nearby-only consultees aren't in the report) and not already removed
			if (
				!match ||
				!isIdentified(match) ||
				match.feature.properties.consulteeCategory !== category ||
				excluded.has(matchId)
			) {
				res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
				return undefined;
			}
			targets.push({
				target: { matchId },
				name: consulteeName(match),
				identified: describeReasons(match, ruleset, { nearby: false })
			});
		}
	}

	if (addedIds.length > 0 || addedIndexes.length > 0 || selectAll) {
		// the match path's resolved project answers this too - the summary lookup only runs when
		// the removal is hand-added consultees alone (which also skips the ruleset run)
		const project =
			matchIds.length > 0 || selectAll ? { id: resolvedCaseId } : await resolveCaseSummary(service.db, caseId);
		if (!project) {
			res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
			return undefined;
		}
		resolvedCaseId = project.id;
		// wantedAddedIndexes handles the selectAll === true case, so skip this when selectAll is true
		const wantedAddedIds = selectAll ? [] : addedIds;
		for (const value of wantedAddedIds) {
			const add = selection.adds.find((add) => add.id?.toLowerCase() === value.toLowerCase());
			if (!add?.id || add.category !== category) {
				res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
				return undefined;
			}
			targets.push({
				target: { addId: add.id },
				name: add.name,
				identified: [addedConsulteeReason(add)]
			});
		}
		const wantedAddedIndexes = selectAll
			? selection.adds.flatMap((add, index) => (add.category === category ? [String(index)] : []))
			: addedIndexes;
		for (const value of wantedAddedIndexes) {
			// Number('') is 0, but queryValues has already dropped blank params.
			const addedIndex = Number(value);
			const add = Number.isInteger(addedIndex) ? selection.adds[addedIndex] : undefined;
			if (!add || add.category !== category) {
				res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
				return undefined;
			}
			targets.push({
				target: add.id ? { addId: add.id } : { addedIndex },
				name: add.name,
				identified: [addedConsulteeReason(add)]
			});
		}
	}

	// select-all's enumeration filters rather than 404ing, so an empty category arrives here -
	// a page that never rendered the form has nothing to remove
	if (targets.length === 0) {
		res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
		return undefined;
	}
	return {
		failed: false,
		caseId: resolvedCaseId,
		ruleset,
		category,
		selection,
		targets
	};
}

function viewModel(context: RemoveConsulteeContext, reasonValue = '', reasonError?: string): RemoveConsulteeViewModel {
	const selfUrl = removeConsulteeUrl(
		context.caseId,
		context.ruleset.id,
		context.category,
		context.targets.map(({ target }) => target),
		context.selection
	);
	return {
		pageHeading: 'Remove consultee',
		pageCaption: categoryDisplayName(context.category),
		backLinkUrl: consulteesUrl(context.caseId, context.ruleset.id, context.category, context.selection),
		formAction: selfUrl,
		consultees: context.targets.map(({ name, identified }) => ({ name, identified })),
		reasonValue,
		...(reasonError
			? {
					reasonError: { text: reasonError },
					errorSummary: [{ text: reasonError, href: '#removal-reason' }]
				}
			: {}),
		retryUrl: selfUrl
	};
}

/**
 * The "Remove consultee" form a category page row's Remove link opens: the consultee's name and
 * why it was identified, then a reason textarea. Submitting records the removal - and its
 * reason - in the URL's `exclude` params and returns to the category page, which lists it in
 * the expandable Removed consultees section.
 */
export function buildReportConsulteeRemovePage(service: ManageService): AsyncRequestHandler {
	return async (req, res) => {
		const context = await removeConsulteeContext(service, String(req.params.caseId ?? ''), req.query, res, req.session);
		if (!context) {
			return;
		}

		if (context?.failed) {
			const backLinkUrl = consulteesUrl(context.caseId, context.ruleset.id, context.category, context.selection);

			res.status(500).render('views/errors/500.njk', generateRuleSetError({ backLinkUrl }));
			return;
		}

		return res.render('views/consultees/report/consultees/remove/view.njk', viewModel(context));
	};
}

/**
 * Saves a removal. The reason is required - it's the whole point of the page - so a blank
 * submit re-renders the form with the entered value and a validation error. On success a
 * match's exclusion or a hand-added consultee's dropped `add` param joins the selection as a
 * recorded removal and the user lands back on the category page with its Removed consultees
 * section open.
 */
export function buildReportConsulteeRemoveSubmit(
	service: ManageService
): AsyncRequestHandlerWithBody<{ reason?: unknown }> {
	return async (req, res) => {
		const context = await removeConsulteeContext(service, String(req.params.caseId ?? ''), req.query, res, req.session);
		if (!context) {
			return;
		}
		const { caseId, ruleset, failed, category, selection } = context;

		if (failed) {
			const backLinkUrl = consulteesUrl(context.caseId, context.ruleset.id, context.category, context.selection);

			res.status(500).render('views/errors/500.njk', generateRuleSetError({ backLinkUrl }));

			return;
		}

		const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
		if (!reason) {
			return res.render(
				'views/consultees/report/consultees/remove/view.njk',
				viewModel(
					context,
					typeof req.body?.reason === 'string' ? req.body.reason : '',
					context.targets.length > 1
						? 'Enter a reason for removing these consultees'
						: 'Enter a reason for removing this consultee'
				)
			);
		}

		// one reason serves the whole submission - every target joins the selection as a recorded
		// removal, and each hand-added consultee's `add` param is dropped alongside it
		const removed = [
			...selection.removed,
			...context.targets.map(({ target, name }) => {
				const id = 'matchId' in target ? target.matchId : 'addId' in target ? target.addId : undefined;
				return {
					...(id ? { id } : {}),
					...('addId' in target ? { removedAddition: true as const } : {}),
					category,
					name,
					reason
				};
			})
		];
		const droppedAddIds = new Set(context.targets.flatMap(({ target }) => ('addId' in target ? [target.addId] : [])));
		const droppedAddedIndexes = new Set(
			context.targets.flatMap(({ target }) => ('addedIndex' in target ? [target.addedIndex] : []))
		);
		const adds = selection.adds.filter((add, index) =>
			add.id ? !droppedAddIds.has(add.id) : !droppedAddedIndexes.has(index)
		);
		const nextUrl = consulteesUrl(caseId, ruleset.id, category, { ...selection, removed, adds });
		if (!fitsInReportUrl(nextUrl)) {
			return res.render(
				'views/consultees/report/consultees/remove/view.njk',
				viewModel(context, reason, TOO_MANY_CHANGES)
			);
		}
		return res.redirect(`${nextUrl}&removed=open`);
	};
}
