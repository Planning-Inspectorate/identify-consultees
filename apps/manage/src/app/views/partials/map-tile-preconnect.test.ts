import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { configureNunjucks } from '../../nunjucks.ts';
import { pageLocals } from '../../testing/a11y.ts';

const MAP_PAGES = ['views/consultees/project/view.njk', 'views/consultees/report/consultees/view.njk'];

const TILE_ORIGIN = 'https://tiles.openfreemap.org';
const PRECONNECT = `<link rel="preconnect" href="${TILE_ORIGIN}" crossorigin>`;

/** The `<head>` of a map page rendered with `mapTileOrigin` set to `origin`. */
function renderHead(view: string, origin?: string): string {
	const html = configureNunjucks().render(view, {
		...pageLocals,
		config: { ...pageLocals.config, mapTileOrigin: origin },
		pageHeading: 'Map page',
		mapFailed: true
	});
	return html.slice(html.indexOf('<head'), html.indexOf('</head>'));
}

describe('map-tile-preconnect partial', () => {
	for (const view of MAP_PAGES) {
		test(`${view} preconnects to the tile host, with crossorigin for the maps' CORS fetches`, () => {
			assert.ok(renderHead(view, TILE_ORIGIN).includes(PRECONNECT));
		});

		test(`${view} puts the preconnect ahead of its stylesheets`, () => {
			const head = renderHead(view, TILE_ORIGIN);
			assert.ok(head.indexOf(PRECONNECT) < head.indexOf('rel="stylesheet"'));
		});

		test(`${view} adds no hint when no tile origin is configured`, () => {
			assert.equal(renderHead(view).includes('preconnect'), false);
		});
	}

	test('pages with no map open no connection to the tile host', () => {
		const html = configureNunjucks().render('views/errors/404.njk', {
			...pageLocals,
			config: { ...pageLocals.config, mapTileOrigin: TILE_ORIGIN },
			pageHeading: 'Page not found'
		});
		assert.equal(html.includes('preconnect'), false);
	});
});
