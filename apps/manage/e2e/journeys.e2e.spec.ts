import { newDatabaseClient } from '@pins/identify-consultees-database';
import { expect, test } from '@playwright/test';
import { unzipSync } from 'fflate';
import { readFile } from 'node:fs/promises';
import { loadCaseBoundaries } from '../../../packages/database/src/geospatial/case-boundaries.ts';
import { loadConsulteeAreas } from '../../../packages/database/src/geospatial/consultee-areas.ts';
import {
	SAMPLE_CASE_ID,
	SAMPLE_CASE_NAME,
	SAMPLE_CASE_REFERENCE,
	SAMPLE_RULESET_ID,
	SAMPLE_RULESET_NAME
} from './fixtures.ts';

// same fallback the e2e server resolves - see buildManageTestConfig's database.connectionString
const connectionString =
	process.env.SQL_CONNECTION_STRING ??
	'sqlserver://localhost:1434;database=identify-consultees;user=sa;password=DockerDatabaseP@22word!;trustServerCertificate=true';

const E2E_PAGE_PREFIX = 'E2EPAGE';
const E2E_PAGE_ROWS = 26; // one more than the smallest page size, so the filtered set spans two pages

function e2ePageFeatures() {
	return Array.from({ length: E2E_PAGE_ROWS }, (_, i) => {
		const n = String(i + 1).padStart(3, '0');
		return {
			id: `e2e00000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`,
			type: 'Feature' as const,
			geometry: { type: 'Point' as const, coordinates: [0, 0] },
			properties: {
				caseReference: `${E2E_PAGE_PREFIX}${n}`,
				caseName: `E2E Page ${n}`,
				acceptance: i % 2 === 0 ? 'Pre-Examination' : 'Acceptance'
			}
		};
	});
}

async function deleteE2ePageRows(db: ReturnType<typeof newDatabaseClient>) {
	await db.$executeRaw`DELETE FROM case_boundary WHERE caseReference LIKE ${E2E_PAGE_PREFIX + '%'}`;
}

// the consultees the journey adds by hand - the add page only takes names that are consultees in
// the reference data. Far from the sample case (Shetland), so they're never its nearby consultees
const E2E_ADDED_CONSULTEES = ['First Test Consultee', 'Second Test Consultee'].map((consultee, i) => ({
	id: `e2e00000-0000-0000-0001-${String(i + 1).padStart(12, '0')}`,
	type: 'Feature' as const,
	geometry: { type: 'Point' as const, coordinates: [-1.3, 60.3 + i * 0.01] },
	properties: { consulteeCategory: 'Parish, town and community councils', consultee }
}));

const E2E_REMOVED_CONSULTEE = {
	id: 'e2e00000-0000-0000-0003-000000000001',
	type: 'Feature' as const,
	geometry: { type: 'Point' as const, coordinates: [-1.3, 60.7] },
	properties: {
		consulteeCategory: 'Parish, town and community councils',
		consultee: 'E2E Removed Consultee'
	}
};

// two parish councils of the same name, far from the sample case like the ones above, for the add
// page to tell apart - by region, as no council area reaches them
const E2E_TWIN_PARISH = 'E2E Twin Parish';
const E2E_TWIN_CONSULTEES = [
	{ coordinates: [-1.3, 60.5], region: 'E2E North' },
	{ coordinates: [-1.1, 60.6], region: 'E2E South' }
].map(({ coordinates, region }, i) => ({
	id: `e2e00000-0000-0000-0002-${String(i + 1).padStart(12, '0')}`,
	type: 'Feature' as const,
	geometry: { type: 'Point' as const, coordinates },
	properties: { consulteeCategory: 'Parish, town and community councils', consultee: E2E_TWIN_PARISH, region }
}));

async function deleteE2eTwinConsultees(db: ReturnType<typeof newDatabaseClient>) {
	for (const { id } of E2E_TWIN_CONSULTEES) {
		await db.$executeRaw`DELETE FROM consultee_area WHERE id = ${id}`;
	}
}

const JOURNEY_TITLE = 'choosing a project starts the boundary-ruleset-check journey';

async function deleteE2eAddedConsultees(db: ReturnType<typeof newDatabaseClient>) {
	for (const { id } of E2E_ADDED_CONSULTEES) {
		await db.$executeRaw`DELETE FROM consultee_area WHERE id = ${id}`;
	}
}

test.describe('manage journeys', () => {
	test('home page shows identify consultees search', async ({ page }) => {
		await page.goto(`/?q=${SAMPLE_CASE_REFERENCE}`);
		await expect(page.getByRole('heading', { level: 1 })).toContainText(
			'Identify consultees for a national infrastructure project'
		);
		await expect(page.getByText(SAMPLE_CASE_NAME).first()).toBeVisible();
	});

	test('home page idle-primes the interactive map bundles for later pages', async ({ page }) => {
		await page.goto('/');
		// Chromium speculates the hovered project's boundary page too - ignored elsewhere
		await expect(page.locator('script[type="speculationrules"]')).toBeAttached();
		// after load, during idle time: each map page's entry bundle, the map module
		// graph, and the vendor chunks a map always pulls - all at the lowest priority
		await expect(page.locator('link[rel="prefetch"][fetchpriority="low"]').first()).toBeAttached();
		await expect(page.locator('link[rel="prefetch"][href^="/vendor/interactive-map/js/index-"]')).toBeAttached();
		await expect(page.locator('link[rel="prefetch"][href="/vendor/interactive-map/js/im-core.js"]')).toBeAttached();
		await expect(page.locator('link[rel="prefetch"][href^="/javascripts/consultees-map-"]')).toBeAttached();
		await expect(page.locator('link[rel="prefetch"][href^="/javascripts/static-map-plugin-"]')).toBeAttached();
	});

	test('home page flags a blank search', async ({ page }) => {
		await page.goto('/?q=');
		await expect(page.locator('.govuk-error-summary')).toContainText('Enter a search term');
		await expect(page.locator('#q-error')).toContainText('Enter a search term');
	});

	test('home page keeps the requested page size across searches', async ({ page }) => {
		await page.goto('/?pageSize=50');
		// the choice rides along as a hidden input so a fresh search keeps it
		await expect(page.locator('form[action="/"] input[name="pageSize"]')).toHaveValue('50');
		await expect(page.getByText(/Showing 1 to \d+ of \d+ results/)).toBeVisible();
	});

	test('home page refreshes cases from CBOS and comes back to the same search', async ({ page }) => {
		await page.goto(`/?q=${SAMPLE_CASE_REFERENCE}&pageSize=50`);
		await page.getByRole('button', { name: 'Check for new projects' }).click();

		// the import runs in the background - the page says so, and keeps the search
		await expect(page).toHaveURL(`/?q=${SAMPLE_CASE_REFERENCE}&pageSize=50&refreshing=1`);
		await expect(page.locator('.govuk-notification-banner')).toContainText('Checking for new and updated projects');
		await expect(page.locator('#q')).toHaveValue(SAMPLE_CASE_REFERENCE);
	});

	test('home search paginates when results exceed one page', async ({ page }) => {
		// the fixed seed holds exactly one page of boundaries, so add a temporary set that pushes
		// the filtered result count past it regardless of what else the environment contains
		const db = newDatabaseClient(connectionString);
		try {
			await deleteE2ePageRows(db);
			await loadCaseBoundaries(db, { type: 'FeatureCollection', features: e2ePageFeatures() });

			await page.goto(`/?q=${E2E_PAGE_PREFIX}&pageSize=25`);
			await expect(page.getByText(`Showing 1 to 25 of ${E2E_PAGE_ROWS} results`)).toBeVisible();
			await expect(page.getByRole('navigation', { name: 'Pagination' })).toBeVisible();

			const projectsTable = page.getByRole('table', { name: 'All projects' });
			await projectsTable.getByRole('button', { name: 'Stage', exact: true }).click();
			await expect(page).toHaveURL(/sort=stage&direction=ascending/);
			await expect(projectsTable.locator('th[aria-sort="ascending"]')).toContainText('Stage');
			await expect(projectsTable.locator('tbody tr').first()).toContainText(`${E2E_PAGE_PREFIX}002`);

			await projectsTable.getByRole('button', { name: 'Stage', exact: true }).click();
			await expect(page).toHaveURL(/sort=stage&direction=descending/);
			await expect(projectsTable.locator('tbody tr').first()).toContainText(`${E2E_PAGE_PREFIX}001`);

			await page.getByRole('link', { name: 'Page 2', exact: true }).click();
			await expect(page).toHaveURL(/page=2/);
			await expect(page.getByText('Showing 26 to 26 of 26 results')).toBeVisible();
			await expect(page.getByRole('link', { name: `${E2E_PAGE_PREFIX}026 - E2E Page 026` })).toBeVisible();

			await page.getByRole('link', { name: 'Previous page' }).click();
			await expect(page).toHaveURL(/page=1/);
			await expect(page.getByText(`Showing 1 to 25 of ${E2E_PAGE_ROWS} results`)).toBeVisible();

			// browsing every project, with nothing searched, pages too - not a blank-search error
			await page.goto('/?pageSize=25');
			await page.getByRole('link', { name: 'Page 2', exact: true }).click();
			await expect(page).toHaveURL(/page=2/);
			await expect(page.getByText(/Showing 26 to \d+ of \d+ results/)).toBeVisible();
			await expect(page.locator('.govuk-error-summary')).toHaveCount(0);
		} finally {
			await deleteE2ePageRows(db);
			await db.$disconnect();
		}
	});

	// only the journey uses the added consultees, and Playwright runs beforeAll/afterAll once per
	// worker - so they're set up by the journey itself and removed after it alone, never while
	// another worker's journey (a retry included) is using them
	// eslint-disable-next-line no-empty-pattern -- Playwright requires its fixtures argument destructured
	test.afterEach(async ({}, testInfo) => {
		if (testInfo.title !== JOURNEY_TITLE) {
			return;
		}
		const db = newDatabaseClient(connectionString);
		try {
			await deleteE2eAddedConsultees(db);
		} finally {
			await db.$disconnect();
		}
	});

	test(JOURNEY_TITLE, async ({ page }) => {
		// a dozen pages, a ruleset run and the download's maps come close to 30s on a full reference
		// data load
		test.slow();
		const db = newDatabaseClient(connectionString);
		try {
			await deleteE2eAddedConsultees(db);
			await loadConsulteeAreas(db, { type: 'FeatureCollection', features: E2E_ADDED_CONSULTEES });
		} finally {
			await db.$disconnect();
		}
		await page.goto(`/?q=${SAMPLE_CASE_REFERENCE}`);
		// a caseReference isn't guaranteed unique (a project can have several boundary submissions),
		// so follow the link by its href (a specific case id) rather than by its visible text
		await page.locator(`a[href="/consultees/${SAMPLE_CASE_ID}"]`).click();

		// the boundary page maps the case's shapefiles; the radios below confirm the single file
		// carried forward
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Project boundary');
		await expect(page.getByText(SAMPLE_CASE_NAME).first()).toBeVisible();
		const shapefileRadios = page.getByRole('radio');
		expect(await shapefileRadios.count()).toBeGreaterThanOrEqual(1);
		// no radio is pre-selected - pick the page's own file to stay on the same case id
		await page.locator(`input[name="shapefile"][value="${SAMPLE_CASE_ID}"]`).check();
		await page.getByRole('button', { name: 'Continue' }).click();

		// the ruleset page picks the ruleset the report is generated with
		await expect(page).toHaveURL(new RegExp(`/consultees/${SAMPLE_CASE_ID}/ruleset`));
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Ruleset');
		await expect(page.getByText(SAMPLE_CASE_NAME).first()).toBeVisible();
		await page.getByRole('radio', { name: SAMPLE_RULESET_NAME }).check();
		await page.getByRole('button', { name: 'Identify consultees' }).click();

		// the check page lists each category's consultee names (the first five, the rest behind a
		// closed "Show more" - still in the DOM) - its Change page lists them all
		await expect(page).toHaveURL(new RegExp(`/consultees/${SAMPLE_CASE_ID}/report\\?ruleset=${SAMPLE_RULESET_ID}`));
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Check consultees before creating the report');
		// the other cases near the site are listed like any category, under their own heading
		await expect(page.getByRole('heading', { level: 3, name: 'National infrastructure projects' })).toBeVisible();
		// first, above the consultee groups - the other projects near the site are checked first
		await expect(page.locator('.govuk-summary-card__title').first()).toHaveText('National infrastructure projects');
		await expect(page.getByRole('link', { name: 'Change National infrastructure projects' })).toBeVisible();

		const parishChange = page.getByRole('link', { name: 'Change Parish, town and community councils' });
		const parishValue = page
			.locator('.govuk-summary-list__row', { has: parishChange })
			.locator('.govuk-summary-list__value');
		const parishListed = await parishValue.locator('li').count();
		// one name renders as text, not a list; "No consultees" as neither
		const parishCount =
			parishListed > 0 ? parishListed : (await parishValue.innerText()).trim() === 'No consultees' ? 0 : 1;
		await parishChange.click();

		await expect(page).toHaveURL(/\/report\/consultees\?.*category=Parish/);
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Parish, town and community councils');
		await expect(page.getByRole('heading', { level: 2, name: 'Included consultees' })).toBeVisible();
		const removeLinks = page.getByRole('link', { name: /Remove/ });
		await expect(removeLinks).toHaveCount(parishCount);

		// the Included consultees table sorts client-side: Name, Identified and Distance get
		// sort buttons (Actions never does), and clicking cycles its column through
		// ascending/descending - the served order is by distance, the Distance header's
		// aria-sort marking it
		const consulteesTable = page.getByRole('table', { name: 'Included consultees' });
		// the table only renders with consultees in it - when there are, Distance's aria-sort
		// marks the served order
		if (parishCount > 0) {
			await expect(consulteesTable.locator('th[aria-sort="ascending"]')).toContainText('Distance');
		}
		if (parishCount > 1) {
			const nameSort = consulteesTable.getByRole('button', { name: 'Name', exact: true });
			await expect(nameSort).toBeVisible();
			await expect(consulteesTable.getByRole('button', { name: 'Identified', exact: true })).toBeVisible();
			await expect(consulteesTable.getByRole('button', { name: 'Distance', exact: true })).toBeVisible();
			// the Name cells: the checkbox column sits first, so they're td:nth-child(2).
			// the first Name click sorts the distance-ordered rows ascending by name
			const nameCells = consulteesTable.locator('tbody td:nth-child(2)');
			await nameSort.click();
			const ascending = await nameCells.allInnerTexts();
			await nameSort.click();
			await expect(nameCells).toHaveText(ascending.slice().reverse());
		}

		// removing a consultee opens a reason page first - a blank reason fails
		// validation; submitting one returns to the category page with the row
		// excluded and the removal listed in the open Removed consultees section
		let removed = 0;
		if (parishCount > 0) {
			await removeLinks.first().click();
			await expect(page).toHaveURL(/\/report\/consultees\/remove\?.*match=/);
			await expect(page.getByRole('heading', { level: 1 })).toContainText('Remove consultee');
			await page.getByRole('button', { name: 'Remove consultee' }).click();
			await expect(page.getByText('There is a problem')).toBeVisible();
			await expect(page.getByRole('link', { name: 'Enter a reason for removing this consultee' })).toBeVisible();
			await page.getByLabel('Reason for removing').fill('Duplicate of another consultee');
			await page.getByRole('button', { name: 'Remove consultee' }).click();
			await expect(page).toHaveURL(/\/report\/consultees\?.*exclude=/);
			await expect(page.getByRole('link', { name: /Remove/ })).toHaveCount(parishCount - 1);
			await expect(page.getByText('Duplicate of another consultee')).toBeVisible();
			removed = 1;
		}

		// sorting and selecting compose: order the table descending by Name, tick
		// its first rows in the new order, and "Remove selected consultees" carries them - in
		// that order - to the remove page, where one reason excludes them together
		const bulkCount = Math.min(2, parishCount - removed);
		if (bulkCount > 0) {
			const nameSort = consulteesTable.getByRole('button', { name: 'Name', exact: true });
			// the page reloaded since the sort assertions: none -> ascending -> descending
			await nameSort.click();
			await nameSort.click();
			const bulkRows = consulteesTable.locator('tbody tr');
			const pickedNames = [];
			for (let i = 0; i < bulkCount; i++) {
				pickedNames.push((await bulkRows.nth(i).locator('td:nth-child(2)').innerText()).trim());
				// the small-checkboxes label's box (a ::before) intercepts the pointer over
				// the input, while the label itself has no box to click - force lands the
				// click on that pseudo-element, which toggles the input via its `for`
				await bulkRows.nth(i).locator('input.govuk-checkboxes__input').click({ force: true });
			}
			await page.getByRole('button', { name: 'Remove selected consultees' }).click();
			await expect(page).toHaveURL(/\/report\/consultees\/remove\?.*match=/);
			// the remove page lists the selection in the order the sorted table sent it
			const removalTable = page.getByRole('table', { name: /Consultees? being removed/ });
			await expect(removalTable.getByRole('rowheader')).toHaveText(pickedNames);
			// one reason serves the whole batch
			await page.getByRole('button', { name: 'Remove consultee' }).click();
			await expect(page.getByRole('link', { name: /Enter a reason for removing/ })).toBeVisible();
			await page.getByLabel('Reason for removing').fill('No longer a consultee');
			await page.getByRole('button', { name: 'Remove consultee' }).click();
			await expect(page).toHaveURL(/\/report\/consultees\?.*exclude=/);
			await expect(page.getByRole('link', { name: /Remove/ })).toHaveCount(parishCount - removed - bulkCount);
			removed += bulkCount;
		}

		// "Add a consultee" opens its own page: a name - matched to the category's consultees only the
		// nearby search found (the faint ones on its map) as it's typed - and a reason, both required.
		// A blank submit fails on both and stays on the page; a blank name then fails with the reason kept
		await page.getByRole('button', { name: 'Add a consultee' }).click();
		await expect(page).toHaveURL(/\/report\/consultees\/add\?.*category=Parish/);
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Add a consultee');
		const nameInput = page.getByLabel('Name', { exact: true });
		// the add page's own submit button - "Add consultee" - not the category page's "Add a consultee" link
		const addButton = page.getByRole('button', { name: 'Add consultee' });
		await addButton.click();
		await expect(page.getByText('There is a problem')).toBeVisible();
		await expect(page.getByRole('link', { name: 'Enter the consultee name' })).toBeVisible();
		await expect(page.getByRole('link', { name: 'Enter a reason for adding this consultee' })).toBeVisible();
		await page.getByLabel('Reason for adding').fill('Entered first');
		await addButton.click();
		await expect(page.getByRole('link', { name: 'Enter the consultee name' })).toBeVisible();
		await expect(page.getByText('Error: Enter the consultee name')).toBeVisible();
		await expect(page.getByLabel('Reason for adding')).toHaveValue('Entered first');

		// a name that isn't a consultee in the reference data is refused, saying so above the form
		await nameInput.fill('Banana');
		await addButton.click();
		await expect(page.getByText('There is a problem')).toBeVisible();
		await expect(page.getByRole('link', { name: 'Consultee not found' })).toBeVisible();

		// Back leaves without adding what was typed: the category page lists what it did before
		await nameInput.fill('First Test Consultee');
		await page.getByRole('link', { name: 'Back', exact: true }).click();
		await expect(page).toHaveURL(/\/report\/consultees\?.*category=Parish/);
		expect(new URL(page.url()).searchParams.getAll('add')).toEqual([]);
		await expect(page.getByRole('cell', { name: 'First Test Consultee', exact: true })).toHaveCount(0);
		await expect(page.getByRole('link', { name: /Remove/ })).toHaveCount(parishCount - removed);
		await page.getByRole('button', { name: 'Add a consultee' }).click();
		await page.getByLabel('Reason for adding').fill('Entered first');

		// adding a consultee returns to the category page with it listed below the map - and any
		// number can be added one at a time
		await nameInput.fill('First Test Consultee');
		await addButton.click();
		await expect(page).toHaveURL(/\/report\/consultees\?.*category=Parish.*add=/);
		await expect(page.getByRole('cell', { name: 'First Test Consultee', exact: true })).toBeVisible();
		await expect(page.getByText('Entered first')).toBeVisible();
		// it's far from the site - beyond where the run looked - but the map draws it all the same, as
		// identified, and the static map's link carries it
		const mapConfig = JSON.parse((await page.locator('#case-map-data').textContent()) ?? '{}');
		const drawnFirst = mapConfig.consulteeGeojson.features.find(
			(feature: { id: string }) => feature.id === E2E_ADDED_CONSULTEES[0].id
		);
		expect(drawnFirst?.properties.identified).toBe('true');
		expect(mapConfig.fallback.src).toContain(`include=${E2E_ADDED_CONSULTEES[0].id}`);

		// back on the add page, with nearby consultees to suggest, the GOV.UK accessible autocomplete
		// offers them as a name is typed - picking one adds it by name, and the map draws it as
		// identified. The seeded data decides whether there are any: the autocomplete is there for any
		// consultee category, so it's whether a letter brings one up (the rest of the reference data is
		// only suggested from three letters)
		let picked = 0;
		await page.getByRole('button', { name: 'Add a consultee' }).click();
		await expect(page).toHaveURL(/\/report\/consultees\/add\?.*category=Parish.*add=/);
		const suggestions = page.locator('.autocomplete__option');
		let suggested = false;
		if ((await page.locator('.autocomplete__wrapper').count()) > 0) {
			for (const letter of 'aeiourn') {
				await nameInput.fill(letter);
				suggested = await suggestions
					.first()
					.isVisible({ timeout: 1_000 })
					.catch(() => false);
				if (suggested) {
					break;
				}
			}
		}
		if (suggested) {
			await suggestions.first().click();
			const pickedName = await nameInput.inputValue();
			await page.getByLabel('Reason for adding').fill('Picked from nearby');
			await addButton.click();
			await expect(page.getByRole('cell', { name: pickedName, exact: true })).toBeVisible();
			await expect(page.getByText('Picked from nearby')).toBeVisible();
			// added by its id - the selection travels base64url-encoded, so read the last add back
			const lastAdd = new URL(page.url()).searchParams.getAll('add').at(-1) ?? '';
			expect(JSON.parse(Buffer.from(lastAdd, 'base64url').toString('utf8'))).toHaveProperty('i');
			picked = 1;
		}

		// a successful add landed back on the category page - open the add page again for the next one
		if (picked === 1) {
			await page.getByRole('button', { name: 'Add a consultee' }).click();
		}
		await nameInput.fill('Second Test Consultee');
		await page.getByLabel('Reason for adding').fill('Borders the site');
		await addButton.click();
		await expect(page.getByRole('cell', { name: 'Second Test Consultee', exact: true })).toBeVisible();
		await expect(page.getByText('Borders the site')).toBeVisible();
		await expect(page.getByRole('link', { name: /Remove/ })).toHaveCount(parishCount - removed + picked + 2);

		// GIS-242 AC4: with JavaScript, "Remove selected consultees" is hidden while nothing is
		// ticked and returns on the first tick. The server-side "Choose at least one"
		// flag still guards the submit - the no-JS journey below exercises it
		const removeSelected = page.locator('#consultees-remove-selected');
		await expect(removeSelected).toBeHidden();
		const firstRowBox = consulteesTable.locator('tbody tr').first().locator('input.govuk-checkboxes__input');
		await firstRowBox.click({ force: true });
		await expect(removeSelected).toBeVisible();
		await firstRowBox.click({ force: true });
		await expect(removeSelected).toBeHidden();

		// a hand-added consultee's Remove link goes through the same reason page -
		// its row leaves the Included consultees table and joins Removed consultees instead
		await page.getByRole('link', { name: 'Remove Second Test Consultee' }).click();
		await expect(page).toHaveURL(/\/report\/consultees\/remove\?.*addId=/);
		await expect(page.getByRole('rowheader', { name: 'Second Test Consultee' })).toBeVisible();
		await page.getByLabel('Reason for removing').fill('Added in error');
		await page.getByRole('button', { name: 'Remove consultee' }).click();
		// the Included consultees table locator above is reused - its accessible name
		// grows "(column headers with buttons are sortable)" once the enhancement runs
		await expect(consulteesTable.getByRole('cell', { name: 'Second Test Consultee', exact: true })).toHaveCount(0);
		await expect(consulteesTable.getByRole('cell', { name: 'First Test Consultee', exact: true })).toBeVisible();
		const removedTable = page.getByRole('table', { name: 'Removed consultees' });
		await expect(removedTable.getByRole('rowheader', { name: 'Second Test Consultee' })).toBeVisible();
		await expect(removedTable.getByRole('row', { name: /Added in error/ })).toBeVisible();
		await expect(page.getByRole('link', { name: /Remove/ })).toHaveCount(parishCount - removed + picked + 1);

		// "Back to draft report" lands back on the check page with the changes - the row's names matching
		// the rows just listed (past the fifth the names sit behind a closed "Show more" - still in the DOM)
		await page.getByRole('link', { name: 'Back to draft report' }).click();
		await expect(page).toHaveURL(new RegExp(`/consultees/${SAMPLE_CASE_ID}/report\\?ruleset=${SAMPLE_RULESET_ID}`));
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Check consultees before creating the report');
		const returnedValue = page
			.locator('.govuk-summary-list__row', { hasText: 'Parish, town and community councils' })
			.locator('.govuk-summary-list__value')
			.first();
		const expectedTotal = parishCount - removed + picked + 1;
		// one name renders as text, not a list item; "No consultees" as neither
		const listedNames = await returnedValue.locator('li').allInnerTexts();
		const count = listedNames.length || ((await returnedValue.innerText()).trim() === 'No consultees' ? 0 : 1);
		expect(count).toBe(expectedTotal);
		expect((await returnedValue.innerHTML()).includes('First Test Consultee')).toBe(true);
		// past the fifth name the rest sit behind a closed "Show more" (still in the DOM);
		// opening swaps the toggle to "Show less", which the CSS moves below the last name
		if (expectedTotal > 5) {
			await expect(returnedValue.getByText(`Show all ${expectedTotal} consultees`)).toBeVisible();
			await returnedValue.locator('.pins-show-more__more').click();
			const details = returnedValue.locator('details.pins-show-more');
			await expect(details).toHaveAttribute('open', '');
			const showLess = returnedValue.locator('.pins-show-more__less');
			await expect(showLess).toBeVisible();
			const lastName = await details.locator('li').last().boundingBox();
			expect((await showLess.boundingBox()).y).toBeGreaterThan(lastName.y + lastName.height);
			await showLess.click();
			await expect(details).not.toHaveAttribute('open', '');
		}

		// there's no save step - a change is kept straight away: removing a consultee, then going
		// back, leaves the check page without it
		await page.getByRole('link', { name: 'Change Parish, town and community councils' }).click();
		await page.getByRole('link', { name: 'Remove First Test Consultee' }).click();
		await page.getByLabel('Reason for removing').fill('Not confirmed');
		await page.getByRole('button', { name: 'Remove consultee' }).click();
		await expect(consulteesTable.getByRole('cell', { name: 'First Test Consultee', exact: true })).toHaveCount(0);
		await page.getByRole('link', { name: 'Back to draft report' }).click();
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Check consultees before creating the report');
		expect((await returnedValue.innerHTML()).includes('First Test Consultee')).toBe(false);

		// and adding it back lands on the check page the same way - keeping a Parish, town and community councils
		// consultee in the report, whatever the seeded ruleset found
		await page.getByRole('link', { name: 'Change Parish, town and community councils' }).click();
		await page.getByRole('button', { name: 'Add a consultee' }).click();
		await nameInput.fill('First Test Consultee');
		await page.getByLabel('Reason for adding').fill('Borders the site after all');
		await addButton.click();
		await expect(consulteesTable.getByRole('cell', { name: 'First Test Consultee', exact: true })).toBeVisible();
		await page.getByRole('link', { name: 'Back to draft report' }).click();
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Check consultees before creating the report');
		expect((await returnedValue.innerHTML()).includes('First Test Consultee')).toBe(true);

		// "Create report" leads to the confirmation page with the download link, naming the built ZIP's size
		await page.getByRole('button', { name: 'Create report' }).click();
		await expect(page).toHaveURL(
			new RegExp(`/consultees/${SAMPLE_CASE_ID}/report/created\\?ruleset=${SAMPLE_RULESET_ID}`)
		);
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Report created');
		// the download is the ZIP the page built - an Excel workbook and a PDF of each category's map,
		// with the selection carried into it - kept for the link to serve
		const downloadLink = page.getByRole('link', {
			name: new RegExp(`Download ${SAMPLE_CASE_NAME} Consultee List report \\(ZIP, `)
		});
		await expect(downloadLink).toBeVisible();
		const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.click()]);
		expect(download.suggestedFilename()).toMatch(/consultee report \d{4}-\d{2}-\d{2}\.zip$/);
		const files = Object.keys(unzipSync(new Uint8Array(await readFile(await download.path()))));
		expect(files.filter((file) => file.endsWith('.xlsx'))).toHaveLength(1);
		expect(files.filter((file) => /^maps\/\d{2} Parish, town and community councils\.pdf$/.test(file))).toHaveLength(1);
	});

	test('the boundary page offers the project’s shapefiles and continues with one', async ({ page }) => {
		await page.goto(`/consultees/${SAMPLE_CASE_ID}`);
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Project boundary');
		await expect(page.getByText('Confirm geometry for report')).toBeVisible();

		const radios = page.getByRole('radio');
		// one radio per stored boundary file
		expect(await radios.count()).toBeGreaterThanOrEqual(1);
		await radios.first().check();
		await page.getByRole('button', { name: 'Continue' }).click();
		await expect(page).toHaveURL(/\/consultees\/[0-9a-f-]{36}\/ruleset/);
	});

	test("the check page's Change links change one answer, then come straight back", async ({ page }) => {
		const checkPage = new RegExp(`/consultees/${SAMPLE_CASE_ID}/report\\?ruleset=${SAMPLE_RULESET_ID}$`);
		await page.goto(`/consultees/${SAMPLE_CASE_ID}/report?ruleset=${SAMPLE_RULESET_ID}`);

		// the shapefile: its own file checked, back to the check page, and Continue back to it too
		await page.getByRole('link', { name: 'Change geometry' }).click();
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Project boundary');
		await expect(page.locator(`input[name="shapefile"][value="${SAMPLE_CASE_ID}"]`)).toBeChecked();
		await page.getByRole('link', { name: 'Back', exact: true }).click();
		await expect(page).toHaveURL(checkPage);
		await page.getByRole('link', { name: 'Change geometry' }).click();
		await page.getByRole('button', { name: 'Continue' }).click();
		await expect(page).toHaveURL(checkPage);
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Check consultees before creating the report');

		// the ruleset: back to the check page, and Identify consultees back to it with the one picked
		await page.getByRole('link', { name: 'Change ruleset' }).click();
		await expect(page.getByRole('radio', { name: SAMPLE_RULESET_NAME })).toBeChecked();
		await page.getByRole('link', { name: 'Back', exact: true }).click();
		await expect(page).toHaveURL(checkPage);
		await page.getByRole('link', { name: 'Change ruleset' }).click();
		await page.getByRole('button', { name: 'Identify consultees' }).click();
		await expect(page).toHaveURL(checkPage);

		// the project: the search - a new one keeping the ruleset - and its project links keeping it
		// for the one picked. "Back to draft report" leaves the search without changing the project
		const projectSearch = new RegExp(`/\\?change=project&ruleset=${SAMPLE_RULESET_ID}&case=${SAMPLE_CASE_ID}$`);
		const projectBoundaryLink = `a[href="/consultees/${SAMPLE_CASE_ID}?change=project&ruleset=${SAMPLE_RULESET_ID}&case=${SAMPLE_CASE_ID}"]`;
		await page.getByRole('link', { name: 'Change project' }).click();
		await expect(page).toHaveURL(projectSearch);
		await page.getByRole('link', { name: 'Back to draft report' }).click();
		await expect(page).toHaveURL(checkPage);

		// the link stays after a new search, and after a project's boundary page leads back
		await page.getByRole('link', { name: 'Change project' }).click();
		await page.getByLabel('Find a project').fill(SAMPLE_CASE_REFERENCE);
		await page.getByRole('button', { name: 'Search' }).click();
		await expect(page).toHaveURL(new RegExp(`change=project&ruleset=${SAMPLE_RULESET_ID}&case=${SAMPLE_CASE_ID}`));
		await expect(page.getByRole('link', { name: 'Back to draft report' })).toBeVisible();
		await page.locator(projectBoundaryLink).click();
		await page.getByRole('link', { name: 'Back', exact: true }).click();
		await expect(page).toHaveURL(projectSearch);
		await expect(page.getByRole('link', { name: 'Back to draft report' })).toBeVisible();

		await page.locator(projectBoundaryLink).click();
		await page.locator(`input[name="shapefile"][value="${SAMPLE_CASE_ID}"]`).check();
		await page.getByRole('button', { name: 'Continue' }).click();
		await expect(page).toHaveURL(checkPage);
	});

	test('a direct link to the project boundary page works', async ({ page }) => {
		await page.goto(`/consultees/${SAMPLE_CASE_ID}`);
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Project boundary');
		await expect(page.getByText(SAMPLE_CASE_NAME).first()).toBeVisible();
		await expect(page.getByRole('link', { name: 'Back', exact: true })).toBeVisible();
	});

	test('adding a removed consultee back clears its removal', async ({ page }) => {
		test.slow();
		const consultee = E2E_REMOVED_CONSULTEE;
		const db = newDatabaseClient(connectionString);
		try {
			await db.$executeRaw`DELETE FROM consultee_area WHERE id = ${consultee.id}`;
			await loadConsulteeAreas(db, { type: 'FeatureCollection', features: [consultee] });

			const add = Buffer.from(
				JSON.stringify({
					i: consultee.id,
					c: consultee.properties.consulteeCategory,
					n: consultee.properties.consultee,
					r: 'Originally added'
				})
			).toString('base64url');
			const categoryUrl = `/consultees/${SAMPLE_CASE_ID}/report/consultees?ruleset=${SAMPLE_RULESET_ID}&category=Parish%2C+town+and+community+councils&add=${add}`;
			await page.goto(categoryUrl);

			await page.getByRole('link', { name: `Remove ${consultee.properties.consultee}` }).click();
			await expect(page).toHaveURL(/\/report\/consultees\/remove\?.*addId=/);
			await page.getByLabel('Reason for removing').fill('Added in error');
			await page.getByRole('button', { name: 'Remove consultee' }).click();
			await expect(page.getByRole('rowheader', { name: consultee.properties.consultee })).toBeVisible();
			await expect(page.getByText('Added in error')).toBeVisible();

			await page.getByRole('button', { name: 'Add a consultee' }).click();
			await page.getByLabel('Name', { exact: true }).fill(consultee.properties.consultee);
			await page.getByLabel('Reason for adding').fill('Needed after all');
			await page.getByRole('button', { name: 'Add consultee' }).click();

			await expect(page).toHaveURL(/\/report\/consultees\?.*category=Parish.*add=/);
			await expect(page.getByRole('cell', { name: consultee.properties.consultee, exact: true })).toBeVisible();
			await expect(page.getByText('Needed after all')).toBeVisible();
			await expect(page.getByText('Removed consultees', { exact: true })).toHaveCount(0);
			await expect(page.getByText('Added in error', { exact: true })).toHaveCount(0);

			const selectionUrl = new URL(page.url());
			expect(selectionUrl.searchParams.getAll('exclude')).toEqual([]);
			const [restoredAdd] = selectionUrl.searchParams.getAll('add');
			expect(JSON.parse(Buffer.from(restoredAdd, 'base64url').toString('utf8'))).toEqual({
				i: consultee.id,
				c: consultee.properties.consulteeCategory,
				n: consultee.properties.consultee,
				r: 'Needed after all'
			});
		} finally {
			await db.$executeRaw`DELETE FROM consultee_area WHERE id = ${consultee.id}`;
			await db.$disconnect();
		}
	});

	test('two parish councils of the same name are offered at once, then listed and mapped apart', async ({ page }) => {
		const db = newDatabaseClient(connectionString);
		try {
			await deleteE2eTwinConsultees(db);
			await loadConsulteeAreas(db, { type: 'FeatureCollection', features: E2E_TWIN_CONSULTEES });

			await page.goto(
				`/consultees/${SAMPLE_CASE_ID}/report/consultees/add?ruleset=${SAMPLE_RULESET_ID}&category=Parish%2C+town+and+community+councils`
			);
			const nameInput = page.getByLabel('Name', { exact: true });
			const options = page.locator('.autocomplete__option');
			// as the name is typed, both are suggested - from anywhere in the reference data, each
			// saying which it is - before anything is submitted
			await nameInput.fill(E2E_TWIN_PARISH);
			await expect(options.filter({ hasText: `${E2E_TWIN_PARISH} (E2E North)` })).toBeVisible();
			await expect(options.filter({ hasText: `${E2E_TWIN_PARISH} (E2E South)` })).toBeVisible();
			// submitted as the bare name, the page still asks which is meant
			for (const expected of [/There is more than one E2E Twin Parish/, /E2E Twin Parish is already listed/]) {
				await nameInput.fill(E2E_TWIN_PARISH);
				await page.getByLabel('Reason for adding').fill('Same name as another');
				await page.getByRole('button', { name: 'Add consultee' }).click();
				await expect(page.locator('.govuk-error-summary')).toContainText(expected);
				// the name comes back with what it matches already showing - no keystroke needed
				await expect(nameInput).toHaveValue(E2E_TWIN_PARISH);
				await expect(options.first()).toBeVisible();
				await options.first().click();
				await page.getByLabel('Reason for adding').fill('Same name as another');
				await page.getByRole('button', { name: 'Add consultee' }).click();
				await expect(page).toHaveURL(/\/report\/consultees\?.*add=/);
				await page.getByRole('button', { name: 'Add a consultee' }).click();
			}

			// both listed, each with what tells it apart - and named the same way on the map
			await page.getByRole('link', { name: 'Back', exact: true }).click();
			const twins = page.getByRole('cell', { name: /^E2E Twin Parish \(/ });
			await expect(twins).toHaveCount(2);
			const listed = await twins.allInnerTexts();
			expect(listed.map((text) => text.trim()).sort()).toEqual([
				'E2E Twin Parish (E2E North)',
				'E2E Twin Parish (E2E South)'
			]);
			const mapConfig = JSON.parse((await page.locator('#case-map-data').textContent()) ?? '{}');
			const mapped = mapConfig.consulteeGeojson.features
				.filter((feature: { id: string }) => E2E_TWIN_CONSULTEES.some(({ id }) => id === feature.id))
				.map((feature: { properties: { name: string } }) => feature.properties.name);
			expect(mapped.sort()).toEqual(listed.map((text) => text.trim()).sort());
		} finally {
			await deleteE2eTwinConsultees(db);
			await db.$disconnect();
		}
	});

	test('the admin upload page sends a file in parts, with the CSRF token, and says why it failed', async ({ page }) => {
		// the e2e server has no blob storage, so the first part is refused with that reason - after
		// the script has sliced the file and sent it, past the CSRF check, to the parts route
		const tokens: string[] = [];
		page.on('request', (request) => {
			if (request.url().includes('/admin/upload-to-blob/blocks?name=e2e-upload.geojson&block=0')) {
				tokens.push(request.headers()['x-csrf-token'] ?? '');
			}
		});
		await page.goto('/admin/upload-to-blob');
		// each form is folded away under its group's name
		await page.getByText('Another file', { exact: true }).click();
		const form = page.locator('form[data-chunked-upload]:not([data-blob-group])');
		// once the script has taken the form over - else it posts the whole file
		await expect(form).toHaveAttribute('data-upload-enhanced', '');
		await page.setInputFiles('#file-another', {
			name: 'e2e-upload.geojson',
			mimeType: 'application/geo+json',
			buffer: Buffer.from('{"type":"FeatureCollection","features":[]}')
		});
		await form.getByRole('button', { name: 'Upload', exact: true }).click();

		await expect(form.locator('[data-upload-status]')).toHaveText(
			'Could not upload the file: Blob storage is not configured for this environment.',
			// a part the server can't take is tried three times, a second or two apart
			{ timeout: 15_000 }
		);
		expect(tokens.length).toBeGreaterThan(0);
		expect(tokens[0]).not.toBe('');
		await expect(page).toHaveURL(/\/admin\/upload-to-blob$/);
	});

	test("a group's upload takes its date from the file's name, and saves it as the group's file", async ({ page }) => {
		const names: string[] = [];
		page.on('request', (request) => {
			const match = /\/admin\/upload-to-blob\/blocks\?name=([^&]+)/.exec(request.url());
			if (match) {
				names.push(decodeURIComponent(match[1]));
			}
		});
		await page.goto('/admin/upload-to-blob');
		await page.getByText('Energy', { exact: true }).click();
		const form = page.locator('form[data-blob-group="energy"]');
		await expect(form).toHaveAttribute('data-upload-enhanced', '');
		await page.setInputFiles('#file-energy', {
			name: '20261020_combined_energy.geojson',
			mimeType: 'application/geo+json',
			buffer: Buffer.from('{"type":"FeatureCollection","features":[]}')
		});
		await expect(form.getByLabel('Day')).toHaveValue('20');
		await expect(form.getByLabel('Month')).toHaveValue('10');
		await expect(form.getByLabel('Year')).toHaveValue('2026');
		await form.getByRole('button', { name: 'Upload Energy' }).click();

		await expect(form.locator('[data-upload-status]')).toHaveText(/Blob storage is not configured/, {
			timeout: 15_000
		});
		expect(names[0]).toBe('20261020_energy.geojson');
	});

	test('a nothing-selected "Remove selected consultees" is flagged on the page without JavaScript too', async ({
		browser
	}) => {
		// the validation is all server-side - the same form submit, the same redirect - so the
		// no-JS journey flags it identically. A hand-added consultee gives the table a row
		const context = await browser.newContext({ javaScriptEnabled: false });
		const page = await context.newPage();
		try {
			const add = Buffer.from(
				JSON.stringify({ c: 'Parish, town and community councils', n: 'E2E No-JS Consultee', r: 'Borders the site' })
			).toString('base64url');
			await page.goto(
				`/consultees/${SAMPLE_CASE_ID}/report/consultees?ruleset=${SAMPLE_RULESET_ID}&category=Parish%2C+town+and+community+councils&add=${add}`
			);
			await expect(page.getByRole('cell', { name: 'E2E No-JS Consultee', exact: true })).toBeVisible();
			// the enhancement never ran: the Select all box keeps the name a no-JS submit sends,
			// and "Remove selected consultees" stays visible - nothing else hides it
			await expect(page.locator('input[name="select-all"]')).toHaveCount(1);
			await expect(page.getByRole('button', { name: 'Remove selected consultees' })).toBeVisible();

			await page.getByRole('button', { name: 'Remove selected consultees' }).click();
			await expect(page).toHaveURL(/\/report\/consultees\?.*error=select/);
			await expect(page.getByRole('link', { name: 'Choose at least one consultee' })).toBeVisible();
		} finally {
			await context.close();
		}
	});

	test('a failed ruleset run flags the picker, and the retry without the QA param runs', async ({ page }) => {
		// ?failRuleset= is the QA trigger for the failure screen (qaTools is on in the e2e
		// service): the submit never starts the run and the picker comes back flagged.
		// The param rides along in the re-rendered form's action, so retrying from that
		// page fails again - recovery is a fresh picker without the param
		await page.goto(`/consultees/${SAMPLE_CASE_ID}/ruleset?failRuleset=1`);
		await page.getByRole('radio', { name: SAMPLE_RULESET_NAME }).check();
		await page.getByRole('button', { name: 'Identify consultees' }).click();

		await expect(page.locator('.govuk-error-summary')).toContainText('The ruleset could not run, try again');
		// the flagged submit re-renders rather than redirecting, so the picker's selection is lost
		await expect(page.getByRole('radio', { name: SAMPLE_RULESET_NAME })).not.toBeChecked();

		await page.goto(`/consultees/${SAMPLE_CASE_ID}/ruleset`);
		await page.getByRole('radio', { name: SAMPLE_RULESET_NAME }).check();
		await page.getByRole('button', { name: 'Identify consultees' }).click();
		await expect(page).toHaveURL(new RegExp(`/consultees/${SAMPLE_CASE_ID}/report\\?ruleset=${SAMPLE_RULESET_ID}`));
	});

	test('signed-out page offers sign in again', async ({ page }) => {
		await page.goto('/signed-out');
		await expect(page.getByText('You have signed out').first()).toBeVisible();
		await expect(
			page.getByRole('link', { name: 'Sign in again' }).or(page.getByRole('button', { name: 'Sign in again' }))
		).toBeVisible();
	});

	test('unknown routes render the GOV.UK 404 page', async ({ page }) => {
		await page.goto('/this-page-does-not-exist');
		await expect(page.getByRole('heading', { level: 1 })).toContainText('Page not found');
	});
});
