import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';
import { afterEach, describe, mock, test } from 'node:test';
import {
	createFeatureRadioSelectPlugin,
	layerForShapefile,
	radioForFileKey,
	shapefileFeature,
	syncRadioFromSelection
} from './feature-radio-select-plugin.mjs';

function installDom(html = '<!DOCTYPE html><html><body></body></html>') {
	const dom = new JSDOM(html);
	globalThis.window = dom.window;
	globalThis.document = dom.window.document;
	globalThis.HTMLElement = dom.window.HTMLElement;
	return dom;
}

afterEach(() => {
	delete globalThis.window;
	delete globalThis.document;
	delete globalThis.HTMLElement;
});

const RADIOS_HTML = `<form>
	<input type="radio" name="shapefile" id="shapefile" value="file-a">
	<label for="shapefile">A</label>
	<input type="radio" name="shapefile" id="shapefile-2" value="file-b">
	<label for="shapefile-2">B</label>
	<input type="radio" name="other" value="ignored">
</form>`;

const polygon = { type: 'Polygon', coordinates: [] };

const shapefileDataset = (fileKey, overrides = {}) => ({
	id: `shapefile-${fileKey}`,
	idProperty: 'fileKey',
	geojson: {
		type: 'FeatureCollection',
		features: [{ properties: { fileKey, name: `${fileKey}.geojson` }, geometry: polygon }]
	},
	...overrides
});

function wireHarness({ datasets = [], radios = RADIOS_HTML } = {}) {
	installDom(`<!DOCTYPE html><html><body>${radios}</body></html>`);
	const handlers = {};
	const map = {
		eventBus: { emit: mock.fn() },
		on: (event, handler) => {
			handlers[event] = handler;
		}
	};
	const interact = { clear: mock.fn() };
	const plugin = createFeatureRadioSelectPlugin({ datasets });
	plugin.wire(map, interact);
	return { handlers, map, interact, plugin };
}

function change(radio) {
	radio.checked = true;
	radio.dispatchEvent(new window.Event('change', { bubbles: true }));
}

describe('feature-radio-select plugin', () => {
	test('is a plugin descriptor carrying its wire helper', async () => {
		const plugin = createFeatureRadioSelectPlugin({ datasets: [] });
		assert.equal(plugin.id, 'featureRadioSelect');
		assert.equal(typeof plugin.wire, 'function');
		assert.deepEqual(await plugin.load(), {});
	});

	test('shapefileFeature finds a feature by fileKey across shapefile datasets', () => {
		const feature = { properties: { fileKey: 'file-a' }, geometry: polygon };
		const datasets = [
			{ id: 'project-site', idProperty: 'reference', geojson: { features: [{ properties: { fileKey: 'file-a' } }] } },
			{ id: 'shapefile-file-a', idProperty: 'fileKey', geojson: { features: [feature] } },
			shapefileDataset('file-b')
		];
		assert.deepEqual(shapefileFeature(datasets, 'file-a'), { dataset: datasets[1], feature });
		assert.equal(shapefileFeature(datasets, 'missing'), undefined);
		assert.equal(shapefileFeature([], 'file-a'), undefined);
		assert.equal(shapefileFeature([{ id: 'shapefile-x', idProperty: 'fileKey' }], 'file-a'), undefined);
	});

	test('layerForShapefile names the dataset itself - shapefiles have no sublayers', () => {
		assert.equal(layerForShapefile({ dataset: { id: 'shapefile-file-a' } }), 'shapefile-file-a');
	});

	test('radioForFileKey finds the matching shapefile radio and ignores other names', () => {
		const dom = installDom(`<!DOCTYPE html><html><body>${RADIOS_HTML}</body></html>`);
		assert.equal(radioForFileKey(dom.window.document, 'file-a')?.id, 'shapefile');
		assert.equal(radioForFileKey(dom.window.document, 'file-b')?.id, 'shapefile-2');
		assert.equal(radioForFileKey(dom.window.document, 'ignored'), undefined);
		assert.equal(radioForFileKey(dom.window.document, undefined), undefined);
	});

	test('syncRadioFromSelection checks the selected feature’s radio and leaves others alone on empty selection', () => {
		const dom = installDom(`<!DOCTYPE html><html><body>${RADIOS_HTML}</body></html>`);
		const root = dom.window.document;
		syncRadioFromSelection(root, [{ featureId: 'file-a' }]);
		assert.equal(root.getElementById('shapefile').checked, true);
		assert.equal(root.getElementById('shapefile-2').checked, false);

		syncRadioFromSelection(root, [{ featureId: 'file-b' }]);
		assert.equal(root.getElementById('shapefile').checked, false);
		assert.equal(root.getElementById('shapefile-2').checked, true);

		// an empty selection - or a feature no radio names - leaves the answer in place
		syncRadioFromSelection(root, []);
		assert.equal(root.getElementById('shapefile-2').checked, true);
		syncRadioFromSelection(root, [{ featureId: 'project' }]);
		assert.equal(root.getElementById('shapefile-2').checked, true);
	});

	test('wire() no-ops when the page has no shapefile radios', () => {
		const { handlers, map } = wireHarness({ radios: '<p>category page</p>' });
		assert.deepEqual(handlers, {});
		assert.equal(map.eventBus.emit.mock.callCount(), 0);
	});

	test('a radio change emits a full interact:selectFeature for its shapefile once interact is active', () => {
		const datasets = [shapefileDataset('file-a'), shapefileDataset('file-b')];
		const { handlers, map } = wireHarness({ datasets });
		handlers['interact:active']({ active: true });

		change(document.getElementById('shapefile'));
		assert.deepEqual(map.eventBus.emit.mock.calls[0].arguments, [
			'interact:selectFeature',
			{
				featureId: 'file-a',
				layerId: 'shapefile-file-a',
				idProperty: 'fileKey',
				properties: datasets[0].geojson.features[0].properties,
				geometry: polygon
			}
		]);
	});

	test('a radio change before interact is active is replayed on interact:active', () => {
		const datasets = [shapefileDataset('file-b')];
		const { handlers, map } = wireHarness({ datasets });

		change(document.getElementById('shapefile-2'));
		assert.equal(map.eventBus.emit.mock.callCount(), 0);
		handlers['interact:active']({ active: true });
		assert.equal(map.eventBus.emit.mock.callCount(), 1);
		assert.equal(map.eventBus.emit.mock.calls[0].arguments[1].featureId, 'file-b');
	});

	test('a radio for a file with no mapped feature emits nothing', () => {
		const { handlers, map } = wireHarness({ datasets: [] });
		handlers['interact:active']({ active: true });
		change(document.getElementById('shapefile'));
		assert.equal(map.eventBus.emit.mock.callCount(), 0);
	});

	test('a radio with an empty value does not select on the map', () => {
		const { handlers, map } = wireHarness({
			datasets: [shapefileDataset('file-a')],
			radios: `<form>
				<input type="radio" name="shapefile" id="shapefile-empty" value="">
				<input type="radio" name="shapefile" id="shapefile" value="file-a">
			</form>`
		});
		handlers['interact:active']({ active: true });
		change(document.getElementById('shapefile-empty'));
		assert.equal(map.eventBus.emit.mock.callCount(), 0);
	});

	test('a change event on an unchecked radio is ignored', () => {
		const { handlers, map } = wireHarness({ datasets: [shapefileDataset('file-a')] });
		handlers['interact:active']({ active: true });
		const radio = document.getElementById('shapefile');
		radio.checked = false;
		radio.dispatchEvent(new window.Event('change', { bubbles: true }));
		assert.equal(map.eventBus.emit.mock.callCount(), 0);
	});

	test('a map selection checks the matching radio', () => {
		const { handlers } = wireHarness({ datasets: [shapefileDataset('file-a')] });
		handlers['interact:active']({ active: true });

		handlers['interact:selectionchange']({ selectedFeatures: [{ featureId: 'file-a', layerId: 'x' }] });
		assert.equal(document.getElementById('shapefile').checked, true);
		assert.equal(document.getElementById('shapefile-2').checked, false);

		handlers['interact:selectionchange']({ selectedFeatures: [{ featureId: 'file-b' }] });
		assert.equal(document.getElementById('shapefile-2').checked, true);
	});

	test('clearing the map selection leaves the checked radio answered', () => {
		const { handlers } = wireHarness({ datasets: [] });
		handlers['interact:selectionchange']({ selectedFeatures: [{ featureId: 'file-a' }] });
		assert.equal(document.getElementById('shapefile').checked, true);

		handlers['interact:selectionchange']({ selectedFeatures: [] });
		assert.equal(document.getElementById('shapefile').checked, true);
		handlers['interact:selectionchange']({});
		assert.equal(document.getElementById('shapefile').checked, true);
	});

	test('a radio already checked on load is replayed onto the map when interact activates', () => {
		const datasets = [shapefileDataset('file-b')];
		const { handlers, map } = wireHarness({
			datasets,
			radios: `<form>
				<input type="radio" name="shapefile" id="shapefile" value="file-a">
				<input type="radio" name="shapefile" id="shapefile-2" value="file-b" checked>
			</form>`
		});
		assert.equal(map.eventBus.emit.mock.callCount(), 0);
		handlers['interact:active']({ active: true });
		assert.equal(map.eventBus.emit.mock.callCount(), 1);
		assert.equal(map.eventBus.emit.mock.calls[0].arguments[1].featureId, 'file-b');
	});

	test('interact reporting inactive holds radio selects until it activates', () => {
		const datasets = [shapefileDataset('file-a')];
		const { handlers, map } = wireHarness({ datasets });
		handlers['interact:active']({ active: false });
		change(document.getElementById('shapefile'));
		assert.equal(map.eventBus.emit.mock.callCount(), 0);
		handlers['interact:active']({ active: true });
		assert.equal(map.eventBus.emit.mock.callCount(), 1);
	});
});
