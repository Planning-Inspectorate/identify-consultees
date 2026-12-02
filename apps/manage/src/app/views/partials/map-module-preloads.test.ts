import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { configureNunjucks } from '../../nunjucks.ts';
import { pageLocals } from '../../testing/a11y.ts';

const MAP_PAGES = ['views/consultees/project/view.njk', 'views/consultees/report/consultees/view.njk'];

const MODULE_HREFS = ['/javascripts/layers-key-plugin-abc12345.mjs', '/javascripts/static-map-plugin-def67890.mjs'];

/** The `<head>` of a map page rendered with `mapModulePreloads` set to `hrefs`. */
function renderHead(view: string, hrefs: string[]): string {
	const html = configureNunjucks().render(view, {
		...pageLocals,
		config: { ...pageLocals.config, mapModulePreloads: hrefs },
		pageHeading: 'Map page',
		mapFailed: true
	});
	return html.slice(html.indexOf('<head'), html.indexOf('</head>'));
}

describe('map-module-preloads partial', () => {
	for (const view of MAP_PAGES) {
		test(`${view} preloads each map plugin module from its head`, () => {
			const head = renderHead(view, MODULE_HREFS);
			for (const href of MODULE_HREFS) {
				assert.ok(head.includes(`<link rel="modulepreload" href="${href}">`), `${href} should be preloaded`);
			}
		});

		test(`${view} adds no preload when there are no modules to list`, () => {
			assert.equal(renderHead(view, []).includes('modulepreload'), false);
		});
	}

	test('pages with no map preload nothing', () => {
		const html = configureNunjucks().render('views/errors/404.njk', {
			...pageLocals,
			config: { ...pageLocals.config, mapModulePreloads: MODULE_HREFS },
			pageHeading: 'Page not found'
		});
		assert.equal(html.includes('modulepreload'), false);
	});
});
