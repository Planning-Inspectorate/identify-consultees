import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { configureNunjucks } from '../nunjucks.ts';
import { assertNoSeriousA11yViolations, pageLocals } from '../testing/a11y.ts';
import { adminNavigation, adminPages } from './navigation.ts';

// what every admin page has besides its menu
const adminLocals = pageLocals;

describe('admin page accessibility smoke', () => {
	const nunjucks = configureNunjucks();
	const navFor = (path: string, referenceDataChanges = true) => ({
		adminNav: adminNavigation(path, adminPages(referenceDataChanges))
	});

	test('admin files page, with a file just uploaded, has no serious a11y violations', async () => {
		const html = nunjucks.render('admin/upload-to-blob/view.njk', {
			...adminLocals,
			...navFor('/admin/upload-to-blob'),
			pageHeading: 'Reference data files',
			_csrf: 'test-csrf',
			chunkBytes: 8,
			maxUploadBytes: 64,
			groups: [
				{
					name: 'Energy',
					slug: 'energy',
					categories:
						'Electricity distributors with compulsory purchase order powers, Electricity interconnectors with compulsory purchase order powers'
				}
			],
			uploadedBlobName: '20261020_energy.geojson'
		});
		assert.match(html, /Uploaded 20261020_energy.geojson/);
		assert.match(html, /copied on to Training, then Prod, and loaded there by the\s+Promote reference data pipeline/);
		await assertNoSeriousA11yViolations(html);
	});

	test('admin home lists every admin page beside the menu, with no serious a11y violations', async () => {
		const html = nunjucks.render('admin/home/view.njk', {
			...adminLocals,
			...navFor('/admin'),
			pageHeading: 'Admin',
			pages: [{ href: '/admin/import-reference-data', text: 'Load into database', description: 'Load each group.' }]
		});
		// one h1 - the main layout's is left out
		assert.equal(html.match(/<h1/g)?.length, 1);
		assert.match(
			html,
			/<a class="govuk-link govuk-link--no-visited-state" href="\/admin" aria-current="page">Overview<\/a>/
		);
		// the header has no Admin link, and doesn't mark Home here
		assert.doesNotMatch(html, /govuk-service-navigation__link" href="\/admin"/);
		assert.doesNotMatch(html, /govuk-service-navigation__link" href="\/" aria-current/);
		await assertNoSeriousA11yViolations(html);
	});

	test('admin upload and import pages, in the admin layout, have no serious a11y violations', async () => {
		for (const [view, path, locals] of [
			['admin/upload-to-blob/view.njk', '/admin/upload-to-blob', { pageHeading: 'Upload a file to blob storage' }],
			[
				'admin/import-reference-data/view.njk',
				'/admin/import-reference-data',
				{ pageHeading: 'Import reference data into the database', loadedConsulteeAreas: 1, loadedCaseBoundaries: 2 }
			]
		] as const) {
			const html = nunjucks.render(view, { ...adminLocals, ...navFor(path), _csrf: 'test-csrf', ...locals });
			assert.equal(html.match(/<h1/g)?.length, 1);
			await assertNoSeriousA11yViolations(html);
		}
	});

	test('the reference data page, where it only reports, has no serious a11y violations', async () => {
		const html = nunjucks.render('admin/import-reference-data/view.njk', {
			...adminLocals,
			...navFor('/admin/import-reference-data', false),
			_csrf: 'test-csrf',
			pageHeading: 'Reference data',
			canChange: false,
			datasetInUse: '2026Q4',
			datasets: [{ quarter: '2026Q4', rows: 10, status: 'In use' }],
			blobStorageRead: true,
			groups: [
				{
					name: 'Energy',
					slug: 'energy',
					categories: 'Electricity distributors with compulsory purchase order powers',
					file: { name: '20261020_energy.geojson', dataDate: '20 October 2026', quarter: '2026Q4', size: '1 KB' },
					rows: 10
				}
			]
		});
		assert.match(html, /Load\s+reference data pipeline/);
		assert.doesNotMatch(html, /<form/);
		assert.doesNotMatch(html, /Clear consultee areas/);
		await assertNoSeriousA11yViolations(html);
	});
});
