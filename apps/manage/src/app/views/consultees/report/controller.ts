import type { ManageService } from '#service';
import type { ConsulteeMatch, Ruleset } from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import { isIdentified } from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import type { AsyncRequestHandler } from '@planning-inspectorate/core/util';
import { generateRuleSetError } from '../../errors/error-messages.ts';
import { NEARBY_NSIPS } from '../nearby-nsips.ts';
import { resolveCase } from '../resolve-case.ts';
import { firstQueryValue, requestedRuleset, runRulesetSafely } from '../run-ruleset.ts';
import { categoryDisplayName, reportCategories } from './categories.ts';
import { buildReportZip, formatFileSize, rememberedReportZip, rememberReportZip } from './export/report-zip.ts';
import { GROUP_TABS, tabForCategory } from './export/workbook.ts';
import { consulteeName } from './report-consultees.ts';
import type { ConsulteeSelection } from './urls.ts';
import {
	boundaryUrl,
	changeProjectUrl,
	changeRulesetUrl,
	consulteeSelection,
	consulteesUrl,
	excludedMatchIds,
	reportCreatedUrl,
	reportDownloadUrl,
	reportUrl,
	rulesetUrl
} from './urls.ts';
import type {
	ConsulteeGroup,
	IdentifiedConsultee,
	ReportCheckViewModel,
	ReportCreatedViewModel
} from './view-model.ts';

function insertInOrder<T>(array: T[], item: T, compare: (a: T, b: T) => number): T[] {
	const index = array.findIndex((existing) => compare(item, existing) < 0);
	if (index === -1) {
		array.push(item);
	} else {
		array.splice(index, 0, item);
	}
	return array;
}

/**
 * Every category the ruleset covers, in the order its rules name them, then any other category its
 * conditions identified consultees in (see reportCategories), then Nearby NSIPs when they're looked
 * for (`nearbyNsips`) - found or not, as a covered category is - bucketed into the export workbook's
 * group tabs (export/workbook.ts's tabForCategory) so the page's sections match the report. The
 * NSIPs section comes first, where the workbook's tab is last: the other projects near the site are
 * the first thing a case officer checks.
 * Consultees only the nearby search found aren't counted: they're map context, not report
 * content - including covered categories that matched nothing, so the list reads as the
 * ruleset's full coverage. Excluded consultees (removed on a category's Change page) don't
 * appear and hand-added ones do. Groups with no categories at all are left out.
 * "NSIPs" is spelled out (see categories.ts's categoryDisplayName) - the group heading, and
 * its row label inside that card.
 * Consultees are listed alphabetically within each category.
 */

export function groupedConsultees(
	ruleset: Ruleset,
	caseId: string,
	matches: ConsulteeMatch[],
	selection: ConsulteeSelection,
	nearbyNsips = false
): ConsulteeGroup[] {
	const names = new Map<string, string[]>();
	const excluded = excludedMatchIds(selection.removed);
	const identified = matches.filter(isIdentified);
	for (const match of identified) {
		const category = match.feature.properties.consulteeCategory;
		if (category && !excluded.has(match.feature.id)) {
			const namesForCategory = names.get(category) ?? [];
			insertInOrder(namesForCategory, consulteeName(match), (a, b) => a.localeCompare(b));
			names.set(category, namesForCategory);
		}
	}
	for (const add of selection.adds) {
		const namesForCategory = names.get(add.category) ?? [];
		insertInOrder(namesForCategory, add.name, (a, b) => a.localeCompare(b));
		names.set(add.category, namesForCategory);
	}
	const row = (category: string): IdentifiedConsultee => ({
		name: categoryDisplayName(category),
		names: names.get(category) ?? [],
		total: names.get(category)?.length ?? 0,
		changeUrl: consulteesUrl(caseId, ruleset.id, category, selection)
	});
	const byGroup = new Map<string, IdentifiedConsultee[]>();
	const categories = reportCategories(ruleset, identified);
	if (nearbyNsips && !categories.includes(NEARBY_NSIPS)) {
		categories.push(NEARBY_NSIPS);
	}
	for (const category of categories) {
		const group = tabForCategory(category, ruleset);
		byGroup.set(group, [...(byGroup.get(group) ?? []), row(category)]);
	}
	return [NEARBY_NSIPS, ...GROUP_TABS.filter((tab) => tab !== NEARBY_NSIPS)]
		.map((tab) => {
			const consultees = byGroup.get(tab);
			const total = consultees?.reduce((sum, consulteeGroup) => sum + consulteeGroup.total, 0) ?? 0;
			return {
				name: categoryDisplayName(tab),
				total,
				consultees: consultees ?? []
			};
		})
		.filter((group) => group.consultees.length > 0);
}

/**
 * The map page's "Preview report" destination: check the consultees the selected ruleset
 * identified before generating the report. Shows the report's details (case, stage, ruleset)
 * and the per-category match counts. "Generate report" leads to the Report created page.
 */
export function buildReportCheckPage(service: ManageService): AsyncRequestHandler {
	const { db, logger } = service;

	return async (req, res) => {
		const caseId = String(req.params.caseId ?? '');
		const project = await resolveCase(db, caseId);
		if (!project) {
			res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
			return;
		}

		const ruleset = requestedRuleset(req.query?.ruleset);
		if (!ruleset) {
			res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
			return;
		}

		logger.info(
			{ caseId, reference: project.properties.caseReference, rulesetId: ruleset.id },
			'consultee report check page'
		);

		const { consultees, failed, siteScreenedAs } = await runRulesetSafely(service, project, ruleset, req.session);

		const selection: ConsulteeSelection = consulteeSelection(req.query);
		const backLinkUrl = rulesetUrl(project.id, ruleset.id, selection);

		if (failed) {
			res.status(500).render('views/errors/500.njk', generateRuleSetError({ backLinkUrl }));
			return;
		}

		const viewModel: ReportCheckViewModel = {
			pageHeading: 'Check consultees before creating the report',
			backLinkUrl,
			caseName: project.properties.caseName,
			reference: project.properties.caseReference,
			// each Change link changes that answer alone, then comes back here keeping the others: a
			// different project (and its shapefile) keeps the ruleset; a different shapefile of this
			// project keeps the ruleset and the consultees added and removed. The project search keeps
			// this case and the selection too, so its "Back to draft report" returns here unchanged
			caseChangeUrl: changeProjectUrl(project.id, ruleset.id, selection),
			shapefileName: project.properties.fileName ?? 'Not provided',
			shapefileChangeUrl: boundaryUrl(project.id, { step: 'shapefile', rulesetId: ruleset.id }, selection),
			rulesetName: ruleset.name,
			rulesetChangeUrl: changeRulesetUrl(project.id, ruleset.id, selection),
			groups: groupedConsultees(ruleset, project.id, consultees, selection, service.nearbyNsipRadiusMetres > 0),
			generateReportUrl: reportCreatedUrl(project.id, ruleset.id, selection),
			retryUrl: reportUrl(project.id, ruleset.id, selection),
			screenedBoundingBox: siteScreenedAs === 'boundingBox'
		};

		return res.render('views/consultees/report/view.njk', viewModel);
	};
}

/**
 * "Create report" lands here: a confirmation naming the case and a link to download the report -
 * an Excel workbook and a PDF of each category's map, in a ZIP. The ZIP is built here so the link
 * can give its size, and kept for the download to serve (see export/report-zip.ts); if it can't be
 * built there is no working report to link to, so the page shows the download-failure state - the
 * same one the download itself sends the user back to with `download=failed`.
 */
export function buildReportCreatedPage(service: ManageService): AsyncRequestHandler {
	const { db, logger } = service;

	return async (req, res) => {
		const caseId = String(req.params.caseId ?? '');
		const project = await resolveCase(db, caseId);
		if (!project) {
			res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
			return;
		}

		const ruleset = requestedRuleset(req.query?.ruleset);
		if (!ruleset) {
			res.status(404).render('views/errors/404.njk', { pageHeading: 'Page not found' });
			return;
		}

		const selection: ConsulteeSelection = consulteeSelection(req.query);
		const downloadUrl = reportDownloadUrl(project.id, ruleset.id, selection);
		const { consultees, failed, siteScreenedAs } = await runRulesetSafely(service, project, ruleset, req.session);

		const backLinkUrl = reportUrl(project.id, ruleset.id, selection);

		if (failed) {
			res.status(500).render('views/errors/500.njk', generateRuleSetError({ backLinkUrl }));
			return;
		}

		const account = req.session?.account;
		const accountInfo =
			account && typeof account === 'object' && 'name' in account && typeof account.name === 'string'
				? { name: account.name }
				: undefined;

		let downloadSize = '';
		let buildFailed = false;
		if (!failed) {
			try {
				const report =
					rememberedReportZip(downloadUrl, accountInfo) ??
					(await buildReportZip({
						service,
						project,
						accountInfo,
						ruleset,
						consultees,
						selection,
						siteScreenedAs
					}));
				rememberReportZip(downloadUrl, accountInfo, report);
				downloadSize = formatFileSize(report.contents.length);
			} catch (error) {
				logger.error({ error, caseId: project.id, rulesetId: ruleset.id }, 'Failed to build the report ZIP');
				buildFailed = true;
			}
		}

		// the download sends them back here with ?download=failed; a build that already
		// failed here means there is no working report to link to either way
		const downloadFailed = buildFailed || firstQueryValue(req.query.download) === 'failed';
		const retryUrl = reportCreatedUrl(project.id, ruleset.id, selection);
		const viewModel: ReportCreatedViewModel = {
			pageHeading: downloadFailed ? 'Report could not be created' : 'Report created',
			backLinkUrl,
			caseName: project.properties.caseName,
			reference: project.properties.caseReference,
			downloadUrl,
			downloadText: `Download ${project.properties.caseName} Consultee List report (ZIP${downloadSize ? `, ${downloadSize}` : ''})`,
			rulesetFailed: failed,
			retryUrl,
			downloadFailed,
			// the error summary's link retries creating the report (reloading this page rebuilds it)
			...(downloadFailed
				? { errorSummary: [{ text: 'The report could not be created – try again', href: retryUrl }] }
				: {})
		};
		return res.render('views/consultees/report/created.njk', viewModel);
	};
}
