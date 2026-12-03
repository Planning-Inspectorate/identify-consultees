/**
 * Initialise Defra Interactive Maps for each consultee map on a page - the category pages' and the boundary page's.
 *
 * Pattern ported from PINS-data-spike `uploads-map.js` / `case-map.js`:
 * - datasetsPlugin (its own Layers menu hidden) + layers-key-plugin for a combined
 *   layers/legend panel
 * - OS's Light basemap when the page config has one (`config.interactiveBasemap`, see app/maps/os-maps.ts -
 *   its tiles come through this app, so the OS key stays on the server), else OpenFreeMap Liberty
 * - a Measure tool on pages that load the draw bundle (`config.vendorDrawPluginJs`) -
 *   measure-plugin.mjs draws through the vendor draw plugin's adapter
 * - Static map fallback (PNG or SVG) via `config.fallback` when interactive init fails,
 *   owned by static-map-plugin.mjs. Fallback details travel in the page's JSON
 *   config, not data-* attributes - the InteractiveMap constructor JSON.parses
 *   every data-* attribute on its container.
 */

import { createConsulteeLabelsPlugin } from './consultee-labels-plugin.mjs';
import { createFeatureDetailsPlugin } from './feature-details-plugin.mjs';
import { createFeatureRadioSelectPlugin } from './feature-radio-select-plugin.mjs';
import { createFeatureRowSelectPlugin } from './feature-row-select-plugin.mjs';
import { createLayersKeyPlugin } from './layers-key-plugin.mjs';
import { createMapLoadingPlugin } from './map-loading-plugin.mjs';
import { createMeasurePlugin } from './measure-plugin.mjs';
import { createStaticMapPlugin } from './static-map-plugin.mjs';

// consultee features carry their category colour (`colour`), assigned server-side so the static map
const DEFAULT_CONSULTEE_COLOUR = '#1d70b7';

// each consultee also carries its fill opacity (`fillOpacity`) - regional areas are only tinted
const DEFAULT_FILL_OPACITY = 0.35;

const POINT_TYPES = new Set(['Point', 'MultiPoint']);

/**
 * A `#rrggbb` colour as a translucent `rgba(...)` fill. The datasets plugin has no fill-opacity
 * option - transparency has to be part of the colour, or the fill is drawn solid.
 *
 * @param {string} hex
 * @param {number} alpha
 * @returns {string}
 */
export function translucent(hex, alpha) {
	const [r, g, b] = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// a small dot, rather than the built-in 44px symbols - a site can have a hundred hospitals nearby.
// The plugin's symbol format requires the halo/selected/active colour tokens to be present (the
// ring layer is hidden unless a feature is selected), or the symbol isn't drawn at all
const SMALL_CIRCLE_SYMBOL = {
	// what makes the plugin draw a sublayer as points - the custom SVG below replaces its image
	symbol: 'circle',
	symbolSvgContent:
		'<circle cx="8" cy="8" r="7" fill="{{selectedColor}}" stroke="{{activeColor}}" stroke-width="2" paint-order="stroke fill"/>' +
		'<circle cx="8" cy="8" r="5" fill="{{backgroundColor}}" stroke="{{haloColor}}" stroke-width="2" paint-order="stroke fill"/>',
	symbolViewBox: '0 0 16 16',
	symbolAnchor: [0.5, 0.5]
};

// a dot for a consultee only the nearby search found is drawn in this much of its category's colour
const NEARBY_POINT_ALPHA = 0.45;

// an identified administrative authority's `authorityRole` (case-geojson.ts) - keyed apart in the
// layers menu, hosts first
const AUTHORITY_ROLES = ['host', 'bordering'];
const ROLE_LABELS = { host: 'host', bordering: 'bordering' };

function roleOrder(role) {
	const index = AUTHORITY_ROLES.indexOf(role);
	return index === -1 ? AUTHORITY_ROLES.length : index;
}

/**
 * A sublayer's filters on `authorityRole`: its role's features - or, for a group with none in a
 * category that has some, the features with neither role (a missing property reads as null, which
 * `!=` lets through). None in a category with no roles.
 */
function roleFilters(role, categoryHasRoles) {
	if (role) {
		return [['==', ['get', 'authorityRole'], role]];
	}
	return categoryHasRoles ? AUTHORITY_ROLES.map((entry) => ['!=', ['get', 'authorityRole'], entry]) : [];
}

/**
 * One sublayer per consultee category, in the category's colour, so each can be shown or hidden
 * from the map's layers menu - and a second, fainter one for the category's consultees only the
 * nearby search found (`identified: 'false'`), which aren't in the report but show what's nearby:
 * a thin dashed outline and the lighter `fillOpacity` the page gives them. Points (hospitals,
 * harbours) are drawn as small dots; areas are filled at their `fillOpacity`, lightest first so
 * regional tints and nearby context sit under the identified local areas.
 * An identified administrative  authority marked with its `authorityRole` - `host` (the site is in it)
 * or `bordering` - is drawn in that role's colour (config/map-styles/authority-roles.yaml), in
 * a sublayer of its own per role, so the layers menu keys hosts and their neighbours apart.
 *
 * @param {object[]} features
 * @param {string} idPrefix
 * @returns {object[]}
 */
export function buildCategorySublayers(features, idPrefix) {
	const groups = new Map();
	for (const feature of features) {
		const category = feature.properties?.consulteeCategory || 'Other';
		const nearbyOnly = feature.properties?.identified === 'false';
		const role = nearbyOnly ? undefined : AUTHORITY_ROLES.find((entry) => entry === feature.properties?.authorityRole);
		const addedByHand = feature.properties?.addedByHand === 'true';
		const key = `${nearbyOnly ? 1 : 0}${addedByHand ? 1 : 0}${category}\n${role ?? ''}`;
		const group = groups.get(key) ?? {
			category,
			nearbyOnly,
			role,
			addedByHand,
			members: []
		};
		group.members.push(feature);
		groups.set(key, group);
	}

	const categoriesWithRoles = new Set(
		[...groups.values()].filter((group) => group.role).map((group) => group.category)
	);
	const sorted = [...groups.values()]
		.sort(
			(a, b) =>
				a.category.localeCompare(b.category) ||
				Number(a.nearbyOnly) - Number(b.nearbyOnly) ||
				// hosts, then their neighbours, then any of the category with no role (one added by hand)
				roleOrder(a.role) - roleOrder(b.role)
		)
		.map((group) => ({ ...group, opacity: Number(group.members[0].properties?.fillOpacity) || DEFAULT_FILL_OPACITY }));
	// sublayers draw in order
	sorted.sort((a, b) => a.opacity - b.opacity);

	return sorted.map(({ category, nearbyOnly, role, addedByHand, members, opacity }, index) => {
		const colour = members[0].properties?.colour || DEFAULT_CONSULTEE_COLOUR;
		const isPoints = members.every((feature) => POINT_TYPES.has(feature.geometry?.type));
		let style;
		if (isPoints) {
			style = {
				...SMALL_CIRCLE_SYMBOL,
				symbolBackgroundColor: nearbyOnly ? translucent(colour, NEARBY_POINT_ALPHA) : colour
			};
		} else if (nearbyOnly) {
			style = { stroke: colour, strokeWidth: 1, strokeDashArray: [2, 2], fill: translucent(colour, opacity) };
		} else {
			style = { stroke: colour, strokeWidth: 2, fill: translucent(colour, opacity) };
		}
		const identifiedFilter = nearbyOnly
			? ['==', ['get', 'identified'], 'false']
			: ['!=', ['get', 'identified'], 'false'];

		const addedByHandFilter = addedByHand
			? ['==', ['get', 'addedByHand'], 'true']
			: ['==', ['get', 'addedByHand'], 'false'];

		let label = `${category} (${members.length})`;
		if (nearbyOnly) {
			label = `${category}: nearby, not identified (${members.length})`;
		} else if (role) {
			label = `${category}: ${ROLE_LABELS[role]} (${members.length})`;
		} else if (addedByHand) {
			label = `${category}: manually identified (${members.length})`;
		}

		return {
			id: `${idPrefix}-${index}`,
			// nearby context always starts shown, like the identified consultees - the Layers panel can hide it
			visible: true,
			label,
			// a category's features all have their own layers or none do - Nearby NSIPs, or not
			filter: [
				'all',
				['==', ['get', 'consulteeCategory'], category],
				identifiedFilter,
				...roleFilters(role, categoriesWithRoles.has(category)),
				addedByHandFilter
			],
			style
		};
	});
}

/**
 * @param {string} mapId
 * @returns {object | null}
 */
export function readMapConfig(mapId) {
	const el = document.getElementById(`${mapId}-data`);
	if (!(el instanceof HTMLScriptElement)) {
		return null;
	}

	try {
		return JSON.parse(el.text || el.textContent || '');
	} catch {
		return null;
	}
}

const FALLBACK_BUFFER_STYLE = {
	stroke: '#0b0c0c',
	strokeWidth: 2,
	strokeDashArray: [1, 1]
};

export function buildBufferSublayers(features) {
	const layers = [];
	for (const feature of features) {
		layers.push({
			label: feature.properties?.label ?? `Ruleset buffer (0 km)`,
			metres: feature.properties?.metres || '0',
			stroke: feature.properties?.stroke || FALLBACK_BUFFER_STYLE.stroke,
			strokeWidth: Number(feature.properties?.strokeWidth) || FALLBACK_BUFFER_STYLE.strokeWidth,
			strokeDashArray: feature.properties?.strokeDashArray
				? JSON.parse(feature.properties.strokeDashArray)
				: FALLBACK_BUFFER_STYLE.strokeDashArray
		});
	}

	const sorted = [...layers].sort((a, b) => Number(a.metres) - Number(b.metres));

	return sorted.map((layer, index) => {
		return {
			id: `buffer-${index}`,
			label: layer.label,
			visible: true,
			filter: ['==', ['get', 'label'], layer.label],
			style: {
				stroke: layer.stroke,
				strokeWidth: layer.strokeWidth,
				strokeDashArray: layer.strokeDashArray
			}
		};
	});
}

/**
 * @param {object} config
 * @returns {object[]}
 */
export function buildDatasets(config) {
	const datasets = [];

	// the boundary page's shapefiles: one dataset each, grouped under the same Layers-menu
	// heading, every one visible to start with - any can be unticked. Each carries its own style,
	// by how recent it is (config/map-styles/boundary-map.yaml); the selected-geometry red if it doesn't
	for (const file of config.shapefileDatasets ?? []) {
		if (file.geojson?.features?.length > 0) {
			datasets.push({
				id: file.id,
				label: file.label,
				groupLabel: config.shapefileGroupLabel ?? 'GIS shapefiles',
				idProperty: 'fileKey',
				geojson: file.geojson,
				minZoom: 0,
				maxZoom: 24,
				visible: true,
				showInKey: true,
				showInMenu: true,
				style: file.style ?? {
					stroke: '#ff0000',
					strokeWidth: 1.5,
					fill: translucent('#ff0000', 0.2)
				}
			});
		}
	}

	// datasets draw in order: the ruleset's buffers under everything, the project site on top
	if (config.bufferGeojson?.features?.length > 0) {
		datasets.push({
			id: 'ruleset-buffers',
			label: 'Ruleset Buffers',
			idProperty: 'bufferId',
			geojson: config.bufferGeojson,
			minZoom: 0,
			maxZoom: 24,
			showInKey: true,
			showInMenu: true,
			style: FALLBACK_BUFFER_STYLE,
			sublayers: buildBufferSublayers(config.bufferGeojson.features)
		});
	}

	if (config.consulteeGeojson?.features?.length > 0) {
		datasets.push({
			id: 'consultee-areas',
			label: config.consulteeLayerLabel ?? 'Consultee areas',
			idProperty: 'consulteeId',
			geojson: config.consulteeGeojson,
			minZoom: 0,
			maxZoom: 24,
			showInKey: true,
			showInMenu: true,
			style: {
				stroke: DEFAULT_CONSULTEE_COLOUR,
				strokeWidth: 2,
				fill: translucent(DEFAULT_CONSULTEE_COLOUR, DEFAULT_FILL_OPACITY)
			},
			sublayers: buildCategorySublayers(config.consulteeGeojson.features, 'identified')
		});
	}

	if (config.projectGeojson?.features?.length > 0) {
		datasets.push({
			id: 'project-site',
			label: config.projectLayerLabel ?? 'Project site',
			idProperty: 'reference',
			geojson: config.projectGeojson,
			minZoom: 0,
			maxZoom: 24,
			showInKey: true,
			showInMenu: true,
			// although this is an array, all features styles the same as the
			// first feature, as only one feature, the project is sent,
			// see `case-geojson.ts`
			style: {
				stroke: config.projectGeojson.features[0].properties?.stroke ?? '#ff0000',
				strokeWidth: 1.5,
				fill: translucent(config.projectGeojson.features[0].properties?.stroke ?? '#ff0000', 0.2)
			}
		});
	}

	return datasets;
}

/**
 * The map layers a click can select: each consultee sublayer, and the project site. These are
 * MapLibre layer ids as the datasets plugin names them - `<dataset>-<sublayer>` for a sublayer,
 * plus a `-stroke` layer when it's drawn with both a fill and an outline.
 *
 * @param {object[]} datasets - from buildDatasets
 * @returns {object[]}
 */
export function buildSelectableLayers(datasets) {
	const layers = [];
	const add = (layerId, idProperty) => {
		for (const id of [layerId, `${layerId}-stroke`]) {
			layers.push({ layerId: id, idProperty, labelProperty: 'name' });
		}
	};
	for (const dataset of datasets) {
		if (dataset.id === 'project-site' || dataset.idProperty === 'fileKey') {
			add(dataset.id, dataset.idProperty);
		}
		for (const sublayer of dataset.sublayers ?? []) {
			add(`${dataset.id}-${sublayer.id}`, dataset.idProperty);
		}
	}
	return layers;
}

/**
 * The layers the draw plugin's "Snap to feature" toggle can snap a measuring vertex to -
 * the same rendered layers a click can select (consultee areas, the project site, any
 * shapefile outlines). Ids for layers a style never creates are fine: the snap query
 * drops any that don't exist.
 *
 * @param {object[]} datasets - from buildDatasets
 * @returns {string[]}
 */
export function buildSnapLayers(datasets) {
	return buildSelectableLayers(datasets).map(({ layerId }) => layerId);
}

/**
 * @param {string} mapId
 */
export function initConsulteeMap(mapId) {
	const config = readMapConfig(mapId);
	const container = document.getElementById(mapId);
	if (!container) {
		return;
	}

	const staticMapPlugin = createStaticMapPlugin({
		container,
		fallback: config?.fallback,
		hintText:
			'The interactive map could not load. A static map of the same project site and consultee areas is shown instead.',
		unavailableText:
			'The interactive map could not load. See the consultee list below for the identified organisations.'
	});

	const defra = window.defra;
	if (!config || !defra?.InteractiveMap || !defra.maplibreProvider) {
		staticMapPlugin.showFallback();
		return;
	}

	// armed before construction: covers the provider/app chunk download and the
	// tile fetch; dismissed once the map first reports idle (or on failure)
	const loadingPlugin = createMapLoadingPlugin({ container });

	container.replaceChildren();
	container.classList.add('app-case-map-interactive');

	try {
		const datasets = buildDatasets(config);
		// hasMenu:false hides the plugin's own Layers button/panel - the layers-key plugin
		// below shows the same toggles with each layer's key symbol inline
		const datasetsPlugin = defra.datasetsPlugin({ datasets, hasMenu: false });
		const layersKeyPlugin = createLayersKeyPlugin({ datasets });
		const interactPlugin = defra.interactPlugin?.({
			interactionModes: ['selectFeature'],
			deselectOnClickOutside: true,
			layers: buildSelectableLayers(datasets)
		});
		// the category pages carry their add/remove page URLs - a selected consultee's details
		// panel links to them; other maps have none and show the details alone
		const featureDetailsPlugin = createFeatureDetailsPlugin(config.consulteeActions);
		// the measure tool draws through the vendor draw plugin's adapter, so both only
		// exist on pages that load the draw bundle (the category pages' vendorDrawPluginJs
		// script tag) - a map without it simply has no Measure button. snapLayers gives the
		// draw panel its "Snap to feature" toggle for measure sessions and edits
		const drawPlugin = defra.drawPlugin?.({ snapLayers: buildSnapLayers(datasets) });
		const measurePlugin = drawPlugin ? createMeasurePlugin({ modes: ['distance', 'path', 'area'] }) : null;
		// and on those pages the consultees table under the map mirrors the map's
		// selection: a row click selects its feature, a feature click greys its row
		const featureRowSelectPlugin = createFeatureRowSelectPlugin({ datasets });
		// on the boundary page the shapefile radios under the map do the same:
		// choosing a radio selects its shape, clicking a shape checks its radio
		const featureRadioSelectPlugin = createFeatureRadioSelectPlugin({ datasets });
		// a plugin labels each consultee area with its name from a configured zoom
		// (the page config's labelMinZoom), with a Consultee names toolbar button to
		// toggle them - only where the map has consultees to label
		const consulteeDataset = datasets.find((dataset) => dataset.id === 'consultee-areas');
		const consulteeLabelsPlugin = consulteeDataset?.sublayers?.length
			? createConsulteeLabelsPlugin({ datasets, minZoom: config.labelMinZoom })
			: null;

		const map = new defra.InteractiveMap(mapId, {
			behaviour: 'inline',
			mapProvider: defra.maplibreProvider(),
			...basemapOptions(config.interactiveBasemap),
			center: config.center,
			zoom: interactiveZoom(config.zoom),
			containerHeight: `${config.height ?? 516}px`,
			mapLabel: config.mapLabel,
			enableFullscreen: true,
			plugins: [
				datasetsPlugin,
				layersKeyPlugin,
				...(consulteeLabelsPlugin ? [consulteeLabelsPlugin] : []),
				staticMapPlugin,
				loadingPlugin,
				featureDetailsPlugin,
				...(measurePlugin ? [drawPlugin, measurePlugin] : []),
				featureRowSelectPlugin,
				featureRadioSelectPlugin,
				...(interactPlugin ? [interactPlugin] : [])
			]
		});
		map.on('map:firstidle', () => loadingPlugin.dismiss());
		if (interactPlugin) {
			featureDetailsPlugin.wire(map, interactPlugin);
			featureRowSelectPlugin.wire(map, interactPlugin);
			featureRadioSelectPlugin.wire(map, interactPlugin);
			if (drawPlugin) {
				// a measure session's vertex clicks land on the consultee areas too - suspend
				// interact's feature selection while draw runs, restoring it when it ends.
				// Editing a finished measurement is a draw session too: draw:editstart opens
				// it, draw:edited (or the shared draw:cancelled) closes it
				map.on('draw:started', () => interactPlugin.disable());
				map.on('draw:editstart', () => interactPlugin.disable());
				map.on('draw:created', () => interactPlugin.enable());
				map.on('draw:edited', () => interactPlugin.enable());
				map.on('draw:cancelled', () => interactPlugin.enable());
			}
		}
	} catch {
		loadingPlugin.dismiss();
		staticMapPlugin.showFallback();
	}
}

const OPENFREEMAP_STYLE = {
	// the vendor draw adapter names its style expressions `user_fill<id>` - no id crashes it
	id: 'openfreemap',
	url: 'https://tiles.openfreemap.org/styles/liberty',
	attribution: 'OpenFreeMap © OpenMapTiles Data from OpenStreetMap',
	backgroundColor: '#f5f5f0'
};

/**
 * The InteractiveMap options for the page's basemap: OS's, with the zooms and area its tiles cover,
 * or OpenFreeMap's when the page has none.
 * @param {{ url: string, attribution: string, backgroundColor: string, minZoom?: number, maxZoom?: number, maxExtent?: number[] } | undefined} basemap
 * @returns {object}
 */
export function basemapOptions(basemap) {
	if (!basemap) {
		return { mapStyle: OPENFREEMAP_STYLE };
	}
	const { minZoom, maxZoom, maxExtent, ...style } = basemap;
	return {
		// MapLibre fetches the style itself: an absolute URL, whatever page it's on
		mapStyle: { ...style, url: new URL(style.url, window.location.href).href },
		...(minZoom === undefined ? {} : { minZoom }),
		...(maxZoom === undefined ? {} : { maxZoom }),
		...(maxExtent ? { maxExtent } : {})
	};
}

/**
 * The page config's zoom as MapLibre counts it. The server works zooms out for the static-map
 * image, on 256px OpenStreetMap tiles; MapLibre's zoom levels are on 512px tiles, so the same
 * number shows half the distance. One level less shows what the image shows.
 * @param {number} rasterZoom
 * @returns {number}
 */
export function interactiveZoom(rasterZoom) {
	return Math.max(0, rasterZoom - 1);
}

export function initAllConsulteeMaps() {
	const containers = document.querySelectorAll('.app-consultee-map');
	for (const container of containers) {
		if (container instanceof HTMLElement && container.id) {
			initConsulteeMap(container.id);
		}
	}
}

/**
 * @param {Document | undefined} documentTarget
 */
export function registerConsulteeMaps(documentTarget = globalThis.document) {
	if (!documentTarget) {
		return;
	}

	if (documentTarget.readyState === 'loading') {
		documentTarget.addEventListener('DOMContentLoaded', initAllConsulteeMaps);
		return;
	}

	initAllConsulteeMaps();
}

registerConsulteeMaps();
