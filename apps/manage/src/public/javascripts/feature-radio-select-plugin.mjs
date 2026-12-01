/**
 * Two-way wiring between the project boundary page's "Confirm geometry for report"
 * radios and the map's shapefile features: choosing a radio selects its shape on
 * the map (selection ring + details panel), and clicking a shape checks the
 * matching radio. The two stay mirrors so a user can pick a geometry from either.
 *
 * Each radio's `value` is the case_boundary id; the map features carry the same
 * id as `fileKey` (the shapefile datasets' idProperty, so also the featureId
 * `interact:selectionchange` reports). A selection no radio names (for example
 * the project site on other pages) leaves the radios alone.
 *
 * Clearing the map selection does not uncheck a radio - GOV.UK radios can't be
 * unanswered once chosen, and the form still needs a value to Continue. A radio
 * already checked when the page loads (changing the check page's shapefile) is
 * replayed onto the map once interact is active.
 *
 * Selecting programmatically needs the interact plugin enabled -
 * feature-details-plugin enables it at `map:ready`, so a radio chosen while the
 * map is still starting is remembered and replayed on `interact:active`.
 *
 *   const featureRadioSelectPlugin = createFeatureRadioSelectPlugin({ datasets });
 *   featureRadioSelectPlugin.wire(map, interactPlugin);
 *
 * `wire` no-ops when the page has no shapefile radios (the category pages), so
 * the plugin can be registered unconditionally. Like feature-row-select-plugin,
 * the behaviour lives in `wire`'s runtime calls rather than a manifest.
 *
 * The file is `.mjs`, not `.js`: the build fingerprints `javascripts/*.js`
 * (content-hash renames the file), so modules importing this one need a
 * specifier that step leaves alone.
 */

const RADIO_SELECTOR = 'input[type="radio"][name="shapefile"]';
const FILE_KEY_PROPERTY = 'fileKey';

/**
 * The shapefile dataset's copy of the feature a file key names - emitted with a
 * programmatic select so `interact:selectionchange` listeners see the same
 * properties and geometry a map click would carry.
 *
 * @param {object[]} datasets - the array passed to datasetsPlugin
 * @param {string} fileKey
 * @returns {{ dataset: object, feature: object } | undefined}
 */
export function shapefileFeature(datasets, fileKey) {
	for (const dataset of datasets) {
		if (dataset.idProperty !== FILE_KEY_PROPERTY) {
			continue;
		}
		const feature = dataset.geojson?.features?.find((entry) => String(entry?.properties?.fileKey) === String(fileKey));
		if (feature) {
			return { dataset, feature };
		}
	}
	return undefined;
}

/**
 * The layerId a programmatic select should report for a shapefile - shapefile
 * datasets have no sublayers, so the layer is the dataset's own id (the same
 * one a map click records).
 *
 * @param {{ dataset: object }} found - shapefileFeature's result
 * @returns {string}
 */
export function layerForShapefile({ dataset }) {
	return dataset.id;
}

/**
 * The shapefile radio whose value matches a file key - compared as strings so
 * ids still match when one side is coerced.
 *
 * @param {ParentNode} root
 * @param {unknown} fileKey
 * @returns {HTMLInputElement | undefined}
 */
export function radioForFileKey(root, fileKey) {
	if (fileKey == null) {
		return undefined;
	}
	for (const input of root.querySelectorAll(RADIO_SELECTOR)) {
		if (String(input.value) === String(fileKey)) {
			return /** @type {HTMLInputElement} */ (input);
		}
	}
	return undefined;
}

/**
 * Mirror the map's selection onto the radios: check the selected feature's
 * radio. An empty or unlisted selection leaves the radios alone - once chosen,
 * a GOV.UK radio stays answered, and Continue still needs a value.
 *
 * @param {ParentNode} root
 * @param {object[]} selectedFeatures - `interact:selectionchange` entries
 */
export function syncRadioFromSelection(root, selectedFeatures) {
	const radio = radioForFileKey(root, selectedFeatures[0]?.featureId);
	if (radio && !radio.checked) {
		radio.checked = true;
	}
}

/**
 * @param {object} map - InteractiveMap instance (its `eventBus` emits the select)
 * @param {object} _interactPlugin - kept for parity with feature-row-select's wire API
 * @param {object} options
 * @param {object[]} options.datasets - the array passed to datasetsPlugin
 */
function wireFeatureRadioSelect(map, _interactPlugin, { datasets }) {
	const radios = [...document.querySelectorAll(RADIO_SELECTOR)];
	if (radios.length === 0) {
		return;
	}

	let interactActive = false;
	// a radio chosen before interact was enabled - replayed on interact:active
	let pendingId;
	// the file key currently checked, so a selectionchange for the same key
	// doesn't re-queue a pending select after interact clears
	let selectedId = radios.find((radio) => radio.checked)?.value;

	const emitSelect = (fileKey) => {
		const found = shapefileFeature(datasets, fileKey);
		if (!found) {
			return;
		}
		map.eventBus.emit('interact:selectFeature', {
			featureId: fileKey,
			layerId: layerForShapefile(found),
			idProperty: FILE_KEY_PROPERTY,
			properties: found.feature.properties,
			geometry: found.feature.geometry
		});
	};

	const selectFromRadio = (fileKey) => {
		if (!fileKey) {
			return;
		}
		selectedId = fileKey;
		if (interactActive) {
			pendingId = undefined;
			emitSelect(fileKey);
		} else {
			pendingId = fileKey;
		}
	};

	for (const radio of radios) {
		radio.addEventListener('change', () => {
			if (radio.checked) {
				selectFromRadio(radio.value);
			}
		});
	}

	// changing the check page's shapefile re-opens this page with that file
	// already checked - mirror it onto the map once interact can accept it
	if (selectedId) {
		pendingId = selectedId;
	}

	map.on('interact:selectionchange', ({ selectedFeatures }) => {
		const features = selectedFeatures ?? [];
		const featureId = features[0]?.featureId;
		if (featureId != null) {
			selectedId = String(featureId);
			syncRadioFromSelection(document, features);
		}
	});
	map.on('interact:active', ({ active }) => {
		interactActive = active !== false;
		if (interactActive && pendingId) {
			emitSelect(pendingId);
			pendingId = undefined;
		}
	});
}

// the behaviour lives entirely in the runtime calls `wire` makes, so the
// manifest is intentionally empty - the descriptor carries the config and the
// helper the page bootstrap calls once it has the map and interact plugin
const manifest = {};

/**
 * @param {object} [options]
 * @param {object[]} [options.datasets] - the same array passed to datasetsPlugin:
 *   a radio change re-emits its feature's properties/geometry with the select
 * @returns {object} PluginDescriptor for InteractiveMap's `plugins` option, with
 *   a `wire(map, interactPlugin)` helper connecting the shapefile radios
 */
export function createFeatureRadioSelectPlugin(options = {}) {
	return {
		id: 'featureRadioSelect',
		load: async () => manifest,
		wire: (map, interactPlugin) => wireFeatureRadioSelect(map, interactPlugin, options)
	};
}
