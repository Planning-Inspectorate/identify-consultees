/**
 * Consultee-name labels plugin (spike) for the Defra Interactive Map.
 *
 * Today a consultee is only named when it's clicked and the "Selected on the map" panel
 * opens - naming a whole map's worth means clicking each feature. This plugin draws a
 * MapLibre `symbol` text layer per consultee sublayer, so every consultee carries its
 * name once the map is zoomed to the configured level (`minZoom`, page-configurable as
 * `labelMinZoom`; collision detection declutters what won't fit). A "Consultee names"
 * toolbar button toggles the labels (filled tag when on, outline when off); they are on
 * by default.
 *
 *   const consulteeLabelsPlugin = createConsulteeLabelsPlugin({ datasets, minZoom: config.labelMinZoom });
 *   new defra.InteractiveMap(mapId, { ..., plugins: [datasetsPlugin, consulteeLabelsPlugin, ...] });
 *
 * Pass the same `datasets` array given to `defra.datasetsPlugin`: each consultee
 * sublayer's id names the leaf layer it pairs with, and its `filter` is reused so a
 * label layer covers exactly the features its sublayer draws. Labels draw from a
 * dedicated one-anchor-per-feature GeoJSON source built from the dataset's `geojson`
 * (so a MultiPolygon consultee is named once, on its largest part, and a very narrow
 * corridor NSIP is labelled along a LineString rather than a mid-geometry Point that
 * vanishes off-screen). Without `geojson`, they fall back to the dataset's own source -
 * found by scanning the style for the leaf layers, so nothing is assumed about how the
 * datasets plugin names sources internally.
 *
 * The text font is the basemap's own: the first font stack a style text layer declares
 * (Liberty's, or the OS Light style's - both serve OpenFreeMap's glyphs; see
 * app/maps/os-maps.ts), so the labels always render in a font the glyphs URL has.
 *
 * Lifecycle: the layers are (re)applied from the InitComponent on `map:ready`, on the
 * map's own `idle` (which covers the datasets plugin's layer init and a basemap style
 * swap wiping the style), and on `datasets:changed` (which covers a Layers-panel toggle
 * hiding a category - its labels follow their sublayer's visibility).
 *
 * The file is `.mjs`, not `.js`: the build fingerprints `javascripts/*.js` (content-hash
 * renames the file), so modules importing this one need a specifier that step leaves alone.
 */

const BUTTON_ID = 'consulteeLabels';
const DATASET_ID = 'consultee-areas';
const LABELS_LAYER_SUFFIX = '-names';
const LABELS_LINE_LAYER_SUFFIX = '-names-line';
/** Dedicated GeoJSON source of one anchor geometry per consultee - a Point for area/
 *  point consultees, or a LineString for lines and very narrow corridor polygons -
 *  so MapLibre neither duplicates MultiPolygon names nor drops thin NSIP labels. */
const LABELS_SOURCE_SUFFIX = '-label-points';
export const DEFAULT_LABEL_MIN_ZOOM = 8;
/** Bounding-box length/width above this is treated as a corridor (e.g. a cable route)
 *  and labelled along a line so the name stays visible when zoomed into one end. */
export const NARROW_ASPECT_RATIO = 5;

// both basemaps' glyphs come from tiles.openfreemap.org (see os-maps.ts), whose
// fontstacks include Noto Sans - the fallback when the style itself declares no text
// layer to borrow a font from
const FALLBACK_TEXT_FONT = ['Noto Sans Regular'];

const LABELS_ICON_ID_ON = 'app-consultee-labels-on';
const LABELS_ICON_ID_OFF = 'app-consultee-labels-off';
/** Outline tag - names off. The Icon wrapper already strokes with currentColor. */
const LABELS_ICON_OFF_SVG =
	'<path d="M2 4a2 2 0 0 1 2-2h6l10 10-8 8L2 12z"></path>' + '<circle cx="7" cy="7" r="2"></circle>';
/**
 * Filled tag - names on. fill="currentColor" overrides the Icon wrapper's fill="none"
 * (same pattern as Defra's crosshair centre dot); evenodd cuts the string-hole.
 */
const LABELS_ICON_ON_SVG =
	'<path fill="currentColor" fill-rule="evenodd" d="M2 4a2 2 0 0 1 2-2h6l10 10-8 8L2 12zM7 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"></path>';

/**
 * Toolbar icon for the Consultee names toggle: filled when labels are on, outline when off.
 *
 * @param {object | undefined} context - PluginContext ({ pluginState })
 * @returns {string}
 */
export function consulteeLabelsIconId(context) {
	return context?.pluginState?.labelsOn !== false ? LABELS_ICON_ID_ON : LABELS_ICON_ID_OFF;
}

/**
 * The font stack to label with: the first literal `text-font` the loaded style's text
 * layers use, so labels match the basemap's lettering and are guaranteed to exist in
 * its glyphs URL. A style with no text layers (the OS Light style is raster-only)
 * falls back to Noto Sans, which its OpenFreeMap glyphs serve.
 *
 * @param {object[]} styleLayers - `map.getStyle().layers`
 * @returns {string[]}
 */
export function basemapTextFont(styleLayers) {
	for (const layer of styleLayers ?? []) {
		const font = layer?.layout?.['text-font'];
		if (Array.isArray(font) && font.length > 0 && font.every((name) => typeof name === 'string')) {
			return font;
		}
	}
	return [...FALLBACK_TEXT_FONT];
}

/**
 * The dataset's GeoJSON source id, found through its leaf layers rather than assumed:
 * a layer's `source` names it once the datasets plugin has drawn (`<dataset>-<sublayer>`,
 * `-stroke` for an outlined fill). Undefined until the layers exist - the caller retries
 * on the next map event.
 *
 * @param {object[]} styleLayers - `map.getStyle().layers`
 * @param {object} dataset - the datasets-array entry
 * @returns {string | undefined}
 */
export function datasetSourceId(styleLayers, dataset) {
	const layerIds = new Set([
		dataset.id,
		...(dataset.sublayers ?? []).map((sublayer) => `${dataset.id}-${sublayer.id}`)
	]);
	for (const layer of styleLayers ?? []) {
		const id = String(layer?.id ?? '');
		if (layerIds.has(id) || layerIds.has(id.replace(/-stroke$/, ''))) {
			return layer.source;
		}
	}
	return undefined;
}

/**
 * Approximate signed area of a ring (shoelace). Used only to pick the largest part of a
 * MultiPolygon for its single label point - absolute value, not a real-world area.
 *
 * @param {[number, number][]} ring
 * @returns {number}
 */
function ringArea(ring) {
	let sum = 0;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
	}
	return sum / 2;
}

/**
 * Ring vertices without a duplicated closing coordinate when present.
 *
 * @param {[number, number][] | undefined} ring
 * @returns {[number, number][]}
 */
function openRing(ring) {
	if (!ring?.length) {
		return [];
	}
	const closed = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
	return closed ? ring.slice(0, -1) : ring;
}

/**
 * Average of a ring's vertices, skipping a duplicated closing coordinate when present.
 *
 * @param {[number, number][] | undefined} ring
 * @returns {[number, number] | undefined}
 */
function ringCentroid(ring) {
	const coords = openRing(ring);
	if (!coords.length) {
		return undefined;
	}
	let lng = 0;
	let lat = 0;
	for (const [x, y] of coords) {
		lng += x;
		lat += y;
	}
	return [lng / coords.length, lat / coords.length];
}

/**
 * True when the points' bounding box is long and thin enough to treat as a corridor.
 *
 * @param {[number, number][]} points
 * @returns {boolean}
 */
export function isNarrowPointSet(points) {
	if (!points?.length) {
		return false;
	}
	let minLng = Infinity;
	let maxLng = -Infinity;
	let minLat = Infinity;
	let maxLat = -Infinity;
	for (const [lng, lat] of points) {
		if (lng < minLng) minLng = lng;
		if (lng > maxLng) maxLng = lng;
		if (lat < minLat) minLat = lat;
		if (lat > maxLat) maxLat = lat;
	}
	const width = maxLng - minLng;
	const height = maxLat - minLat;
	const shorter = Math.max(Math.min(width, height), Number.EPSILON);
	return Math.max(width, height) / shorter >= NARROW_ASPECT_RATIO;
}

/**
 * Sort positions along the longer axis of their bounding box (north–south or east–west).
 *
 * @param {[number, number][]} points
 * @returns {[number, number][]}
 */
function sortAlongMajorAxis(points) {
	let minLng = Infinity;
	let maxLng = -Infinity;
	let minLat = Infinity;
	let maxLat = -Infinity;
	for (const [lng, lat] of points) {
		if (lng < minLng) minLng = lng;
		if (lng > maxLng) maxLng = lng;
		if (lat < minLat) minLat = lat;
		if (lat > maxLat) maxLat = lat;
	}
	const alongLng = maxLng - minLng >= maxLat - minLat;
	return [...points].sort((a, b) => (alongLng ? a[0] - b[0] : a[1] - b[1]));
}

/**
 * A LineString long enough for MapLibre `symbol-placement: line`, or undefined.
 *
 * @param {[number, number][] | undefined} coords
 * @returns {{ type: 'LineString', coordinates: [number, number][] } | undefined}
 */
function asLabelLine(coords) {
	if (!coords || coords.length < 2) {
		return undefined;
	}
	return { type: 'LineString', coordinates: coords };
}

/**
 * One GeoJSON geometry to label a feature from: a Point for compact areas and sites, or a
 * LineString for lines and narrow corridor polygons. A single mid-geometry Point for a long
 * thin NSIP (cable route, pipeline) sits off-screen when zoomed into one end and loses every
 * collision fight when zoomed out - labelling along the line keeps the name on the visible
 * stretch. MapLibre's `symbol-placement: point` would also place a label on every Polygon
 * part of a MultiPolygon, so multi-part boundaries are collapsed to one anchor here.
 * A GeometryCollection that mixes a short LineString stub with a real area (common in
 * some NSIP shapefiles) labels the area — a stub must not steal the name from the polygon
 * the user can see.
 *
 * @param {object | undefined} geometry - a GeoJSON geometry
 * @returns {{ type: 'Point' | 'LineString', coordinates: unknown } | undefined}
 */
export function labelGeometryOf(geometry) {
	if (!geometry?.type) {
		return undefined;
	}
	switch (geometry.type) {
		case 'Point':
			return geometry.coordinates ? { type: 'Point', coordinates: geometry.coordinates } : undefined;
		case 'MultiPoint':
			return geometry.coordinates?.[0] ? { type: 'Point', coordinates: geometry.coordinates[0] } : undefined;
		case 'LineString':
			return asLabelLine(geometry.coordinates);
		case 'MultiLineString': {
			let best;
			let bestLength = 0;
			for (const line of geometry.coordinates ?? []) {
				const length = line?.length ?? 0;
				if (length > bestLength) {
					bestLength = length;
					best = line;
				}
			}
			return asLabelLine(best);
		}
		case 'Polygon': {
			const ring = geometry.coordinates?.[0];
			const coords = openRing(ring);
			if (isNarrowPointSet(coords)) {
				return asLabelLine(coords);
			}
			const point = ringCentroid(ring);
			return point ? { type: 'Point', coordinates: point } : undefined;
		}
		case 'MultiPolygon': {
			const rings = (geometry.coordinates ?? []).map((polygon) => polygon?.[0]).filter(Boolean);
			const allPoints = rings.flatMap((ring) => openRing(ring));
			if (isNarrowPointSet(allPoints)) {
				const centers = rings.map((ring) => ringCentroid(ring)).filter(Boolean);
				if (centers.length >= 2) {
					return asLabelLine(sortAlongMajorAxis(centers));
				}
				return asLabelLine(openRing(rings[0]));
			}
			let best;
			let bestArea = -1;
			for (const ring of rings) {
				const area = Math.abs(ringArea(ring));
				if (area > bestArea) {
					bestArea = area;
					best = ringCentroid(ring);
				}
			}
			return best ? { type: 'Point', coordinates: best } : undefined;
		}
		case 'GeometryCollection': {
			let bestPoint;
			let bestPointArea = -1;
			let bestLine;
			let bestLineLength = 0;
			for (const part of geometry.geometries || []) {
				const anchor = labelGeometryOf(part);
				if (!anchor) {
					continue;
				}
				if (anchor.type === 'LineString') {
					const length = anchor.coordinates.length;
					if (length > bestLineLength) {
						bestLineLength = length;
						bestLine = anchor;
					}
					continue;
				}
				// prefer the point that came from the largest areal part when several are compact
				const area =
					part.type === 'Polygon' && part.coordinates?.[0]
						? Math.abs(ringArea(part.coordinates[0]))
						: part.type === 'MultiPolygon' && part.coordinates
							? Math.max(0, ...part.coordinates.map((polygon) => Math.abs(ringArea(polygon?.[0] || []))))
							: 0;
				if (!bestPoint || area > bestPointArea) {
					bestPointArea = area;
					bestPoint = anchor;
				}
			}
			// A short stub LineString (common in mixed NSIP shapefiles) must not steal the
			// label from a real area: prefer any compact polygon/MultiPolygon part. With no
			// areal part, keep a Point over a line stub, and only label along a line when
			// that is all the collection has (corridor-only GeometryCollections).
			return bestPointArea > 0 ? bestPoint : (bestPoint ?? bestLine);
		}
		default:
			return undefined;
	}
}

/**
 * One map coordinate to label a feature at (the Point case of {@link labelGeometryOf}, or the
 * midpoint of a LineString anchor). Kept for callers that only need a single coordinate.
 *
 * @param {object | undefined} geometry - a GeoJSON geometry
 * @returns {[number, number] | undefined}
 */
export function labelPointOfGeometry(geometry) {
	const anchor = labelGeometryOf(geometry);
	if (!anchor) {
		return undefined;
	}
	if (anchor.type === 'Point') {
		return anchor.coordinates;
	}
	const coords = anchor.coordinates;
	return coords[Math.floor(coords.length / 2)];
}

/**
 * A FeatureCollection of label anchors: one Point or LineString per consultee feature
 * (deduped by `consulteeId` / feature id), carrying the same properties the sublayer filters
 * match on. Narrow corridors and true line geometries become LineStrings so a line-placement
 * symbol layer can name them along the visible stretch.
 *
 * @param {object[]} features - GeoJSON features from the consultee dataset
 * @returns {{ type: 'FeatureCollection', features: object[] }}
 */
export function labelPointCollection(features) {
	const seen = new Set();
	const anchors = [];
	for (const feature of features ?? []) {
		const id = feature?.properties?.consulteeId ?? feature?.id;
		if (id != null) {
			const key = String(id);
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
		}
		const geometry = labelGeometryOf(feature?.geometry);
		if (!geometry) {
			continue;
		}
		anchors.push({
			type: 'Feature',
			...(feature.id !== undefined ? { id: feature.id } : {}),
			properties: feature.properties ?? {},
			geometry
		});
	}
	return { type: 'FeatureCollection', features: anchors };
}

const LABEL_PAINT = {
	'text-color': '#0b0c0c',
	'text-halo-color': '#ffffff',
	'text-halo-width': 1.4,
	'text-halo-blur': 0.5
};

/**
 * Combine a sublayer filter with a geometry-type constraint when labelling from the mixed
 * point/line anchor source. Without a dedicated geojson source the layer draws from the
 * dataset polygons directly, so the geometry-type clause is omitted.
 *
 * @param {object | undefined} sublayerFilter
 * @param {'Point' | 'LineString' | undefined} geometryType
 * @returns {object | undefined}
 */
function labelLayerFilter(sublayerFilter, geometryType) {
	if (!geometryType) {
		return sublayerFilter;
	}
	const geometryFilter = ['==', ['geometry-type'], geometryType];
	return sublayerFilter ? ['all', sublayerFilter, geometryFilter] : geometryFilter;
}

/**
 * One sublayer's label layer: `symbol` text at the feature's `name`, anchored under a
 * point consultee's dot, centred on an area, or placed along a narrow corridor /
 * LineString (`placement: 'line'`). `minzoom` is the configured level names appear from;
 * collision detection (the defaults - no `text-allow-overlap`) declutters what won't fit
 * at wider zooms.
 *
 * @param {object} dataset - the consultee dataset entry
 * @param {object} sublayer - one of its sublayers (id, filter, style)
 * @param {object} options
 * @param {string} options.sourceId - the labels' GeoJSON source (anchors when available,
 *   otherwise the dataset's own source)
 * @param {number} options.minZoom - labels appear from this zoom
 * @param {string[]} options.textFont - the font stack, from basemapTextFont
 * @param {'point' | 'line'} [options.placement='point'] - point for areas/sites; line for
 *   corridors so the name follows the visible stretch of a thin NSIP
 * @param {boolean} [options.constrainGeometryType=true] - when the source mixes Points and
 *   LineStrings, limit this layer to one geometry type; false for the dataset-source fallback
 * @returns {object} a MapLibre layer definition
 */
export function consulteeLabelLayer(
	dataset,
	sublayer,
	{ sourceId, minZoom, textFont, placement = 'point', constrainGeometryType = true }
) {
	const linePlacement = placement === 'line';
	// a point sublayer draws dots (a symbol style), so its labels anchor below the dot;
	// an area's sit in the middle of it; a corridor's follow the line upright in the viewport
	const isPoint = Boolean(sublayer.style?.symbol || sublayer.style?.symbolSvgContent);
	const geometryType = constrainGeometryType ? (linePlacement ? 'LineString' : 'Point') : undefined;
	const filter = labelLayerFilter(sublayer.filter, geometryType);
	return {
		id: `${dataset.id}-${sublayer.id}${linePlacement ? LABELS_LINE_LAYER_SUFFIX : LABELS_LAYER_SUFFIX}`,
		type: 'symbol',
		source: sourceId,
		minzoom: minZoom,
		...(filter ? { filter } : {}),
		layout: {
			'text-field': ['get', 'name'],
			'text-font': textFont,
			'text-size': 12,
			'symbol-placement': linePlacement ? 'line' : 'point',
			'text-max-width': 8,
			'text-line-height': 1.1,
			...(linePlacement
				? {
						// keep the name readable (not rotated with the corridor) and spaced so
						// collision usually leaves one label on the visible stretch
						'symbol-spacing': 350,
						'text-rotation-alignment': 'viewport',
						'text-pitch-alignment': 'viewport',
						'text-keep-upright': true,
						'text-anchor': 'center'
					}
				: isPoint
					? { 'text-anchor': 'top', 'text-offset': [0, 0.8] }
					: { 'text-anchor': 'center' })
		},
		paint: { ...LABEL_PAINT }
	};
}

/**
 * Where the labels' on/off state lives. im-core hands each plugin context its own
 * merged copy of pluginConfig, so a mutation made in one context (the button's
 * `onClick`) never reaches another (the InitComponent's `idle` resync would flip the
 * labels straight back on). The MapLibre map object *is* shared, so the flag is
 * stashed on it; `pluginConfig.labelsOn` remains the default before any toggle.
 */
const LABELS_ON_PROPERTY = 'consulteeLabelsOn';

/**
 * @param {object | undefined} map - the MapLibre map
 * @param {object | undefined} pluginConfig
 * @returns {boolean} whether labels should draw right now
 */
export function labelsEnabled(map, pluginConfig) {
	return (map?.[LABELS_ON_PROPERTY] ?? pluginConfig?.labelsOn) !== false;
}

/**
 * Whether the sublayer a label pairs with is drawn - read off the sibling layer itself
 * so a Layers-panel toggle carries across; a sibling not yet drawn falls back to the
 * sublayer's own `visible` flag.
 *
 * @param {object} map - the MapLibre map
 * @param {object} dataset
 * @param {object} sublayer
 * @returns {boolean}
 */
export function siblingVisible(map, dataset, sublayer) {
	const sibling = map.getLayer?.(`${dataset.id}-${sublayer.id}`);
	return sibling ? sibling.layout?.visibility !== 'none' : sublayer.visible !== false;
}

/**
 * The GeoJSON source labels should draw from: a dedicated one-anchor-per-feature source
 * when the dataset carries `geojson` (so MultiPolygon consultees get a single name, and
 * narrow corridors become LineStrings), otherwise the dataset's own source once its leaf
 * layers exist.
 *
 * @param {object} map - the MapLibre map
 * @param {object} dataset
 * @param {object[]} styleLayers
 * @returns {{ sourceId: string, mixedAnchors: boolean } | undefined}
 */
function ensureLabelSource(map, dataset, styleLayers) {
	const features = dataset.geojson?.features;
	if (features?.length) {
		const labelSourceId = `${dataset.id}${LABELS_SOURCE_SUFFIX}`;
		if (!map.getSource?.(labelSourceId)) {
			map.addSource?.(labelSourceId, {
				type: 'geojson',
				data: labelPointCollection(features)
			});
		}
		return map.getSource?.(labelSourceId) ? { sourceId: labelSourceId, mixedAnchors: true } : undefined;
	}
	const sourceId = datasetSourceId(styleLayers, dataset);
	return sourceId ? { sourceId, mixedAnchors: false } : undefined;
}

/**
 * Add any missing label layers and bring every one's visibility in line - idempotent,
 * so it can run on every map event: a label shows where labels are on
 * (`labelsEnabled`) and its sublayer is drawn. Prefers an anchor-per-feature source built
 * from the dataset's `geojson` so MultiPolygon consultees are named once and narrow NSIP
 * corridors are labelled along a line; falls back to the dataset source once its leaf
 * layers exist. Callers can fire it early and let `idle`/`datasets:changed` land it.
 * GeometryCollections that mix a short LineString stub with a real area (e.g. some NSIP
 * shapefiles) label the area, not the stub.
 *
 * @param {object | undefined} map - the MapLibre map
 * @param {object} pluginConfig - the plugin descriptor (datasets, datasetId, minZoom, labelsOn, mlMap)
 */
export function syncConsulteeLabels(map, pluginConfig) {
	const dataset = (pluginConfig?.datasets ?? []).find((entry) => entry.id === (pluginConfig?.datasetId ?? DATASET_ID));
	const sublayers = dataset?.sublayers ?? [];
	if (!map?.getStyle || sublayers.length === 0) {
		return;
	}
	const styleLayers = map.getStyle()?.layers ?? [];
	const source = ensureLabelSource(map, dataset, styleLayers);
	if (!source) {
		return;
	}
	const { sourceId, mixedAnchors } = source;
	const textFont = basemapTextFont(styleLayers);
	const minZoom = pluginConfig.minZoom ?? DEFAULT_LABEL_MIN_ZOOM;
	const placements = mixedAnchors ? ['point', 'line'] : ['point'];
	for (const sublayer of sublayers) {
		const visible = labelsEnabled(map, pluginConfig) && siblingVisible(map, dataset, sublayer);
		for (const placement of placements) {
			const id = `${dataset.id}-${sublayer.id}${placement === 'line' ? LABELS_LINE_LAYER_SUFFIX : LABELS_LAYER_SUFFIX}`;
			if (!map.getLayer?.(id)) {
				map.addLayer?.(
					consulteeLabelLayer(dataset, sublayer, {
						sourceId,
						minZoom,
						textFont,
						placement,
						constrainGeometryType: mixedAnchors
					})
				);
			}
			map.setLayoutProperty?.(id, 'visibility', visible ? 'visible' : 'none');
		}
	}
}

/**
 * Let consultee labels participate in placement when they collide with Defra's
 * selected-feature icon. Defra names selected symbol highlights from the selected
 * feature's layer id (`selected-highlight-<layerId>-symbol`); non-symbol selections
 * have no matching highlight symbol and are ignored. These needs to be handled
 * after the highlight layers have been created, but will no-op if they are not
 * present yet.
 *
 * @param {object | undefined} map - the MapLibre map
 * @param {object[]} [selectedFeatures] - entries from `interact:selectionchange`
 */
export function ignoreSelectedHighlightIconPlacement(map, selectedFeatures = []) {
	if (!(typeof map?.getLayer === 'function')) {
		return;
	}
	const highlightLayerIds = new Set(
		(selectedFeatures ?? [])
			.map(({ layerId } = {}) => layerId && `selected-highlight-${layerId}-symbol`)
			.filter(Boolean)
	);

	for (const id of highlightLayerIds) {
		if (map.getLayer(id) && map.getLayoutProperty?.(id, 'icon-ignore-placement') !== true) {
			map.setLayoutProperty?.(id, 'icon-ignore-placement', true);
		}
	}
}

/**
 * The "Consultee names" button's toggle: flips the shared labels flag on the map
 * instance (the button's pressed state follows via pluginState's own store),
 * reapplies visibility, and announces the change to screen readers.
 *
 * @param {object} context - PluginContext ({ pluginConfig, pluginState, services, mapProvider })
 */
export function toggleConsulteeLabels(context) {
	const { pluginConfig, pluginState, services, mapProvider } = context ?? {};
	const map = mapProvider?.map ?? pluginConfig?.mlMap;
	const labelsOn = !labelsEnabled(map, pluginConfig);
	if (map) {
		map[LABELS_ON_PROPERTY] = labelsOn;
	}
	pluginState?.dispatch?.({ type: 'SET_LABELS_ON', payload: labelsOn });
	syncConsulteeLabels(map, pluginConfig);
	services?.announce?.(labelsOn ? 'Consultee names shown' : 'Consultee names hidden');
}

/**
 * Plugin init: stores the MapLibre map when `map:ready` reports it (or takes the
 * provider's if it already has one - an InitComponent can mount after that), resyncs
 * the labels on `datasets:ready`/`datasets:changed`, and re-applies them on every
 * `idle` - covering both the datasets plugin finishing its own layer init and a
 * basemap style swap wiping every layer.
 */
export function ConsulteeLabelsInit({ pluginConfig, services, mapProvider }) {
	const { useEffect } = globalThis.preactCompat ?? {};

	useEffect?.(() => {
		const ensure = () => syncConsulteeLabels(pluginConfig?.mlMap ?? mapProvider?.map, pluginConfig);
		const ignoreSelectionIconPlacement = ({ selectedFeatures } = {}) => {
			const apply = () =>
				ignoreSelectedHighlightIconPlacement(pluginConfig?.mlMap ?? mapProvider?.map, selectedFeatures);
			apply();
			// Defra emits interact:selectionchange before its highlight effect creates the first
			// symbol layer. The microtask runs after that effect queue, but before paint.
			queueMicrotask(apply);
		};
		const attach = (map) => {
			if (!map || !pluginConfig || pluginConfig.mlMap === map) {
				return;
			}
			pluginConfig.mlMap = map;
			map.on?.('idle', ensure);
			ensure();
		};
		const onReady = ({ map } = {}) => attach(map);
		const { eventBus } = services ?? {};
		eventBus?.on?.('map:ready', onReady);
		eventBus?.on?.('datasets:ready', ensure);
		eventBus?.on?.('datasets:changed', ensure);
		eventBus?.on?.('interact:selectionchange', ignoreSelectionIconPlacement);
		attach(mapProvider?.map);
		return () => {
			eventBus?.off?.('map:ready', onReady);
			eventBus?.off?.('datasets:ready', ensure);
			eventBus?.off?.('datasets:changed', ensure);
			eventBus?.off?.('interact:selectionchange', ignoreSelectionIconPlacement);
			pluginConfig.mlMap?.off?.('idle', ensure);
			pluginConfig.mlMap = undefined;
		};
	}, [services, mapProvider]);

	return null;
}

/**
 * @param {boolean} labelsOn - the descriptor's initial state, so the button's pressed
 *   state and the layers start in step
 * @returns {object} the plugin manifest
 */
function buildManifest(labelsOn) {
	return {
		reducer: {
			initialState: { labelsOn },
			actions: {
				SET_LABELS_ON: (state, on) => ({ ...state, labelsOn: on })
			}
		},
		InitComponent: ConsulteeLabelsInit,
		icons: [
			{ id: LABELS_ICON_ID_ON, svgContent: LABELS_ICON_ON_SVG },
			{ id: LABELS_ICON_ID_OFF, svgContent: LABELS_ICON_OFF_SVG }
		],
		buttons: [
			{
				id: BUTTON_ID,
				label: ({ pluginConfig }) => pluginConfig?.buttonLabel ?? 'Consultee names',
				// Defra evaluates iconId as a context callback (see mapButtons SlotButton)
				iconId: consulteeLabelsIconId,
				keepFocus: true,
				mobile: { slot: 'top-left', showLabel: true },
				tablet: { slot: 'top-left', showLabel: true },
				desktop: { slot: 'top-left', showLabel: true },
				onClick: (event, context) => toggleConsulteeLabels(context),
				pressedWhen: (context) => context.pluginState?.labelsOn !== false
			}
		]
	};
}

/**
 * @param {object} [options]
 * @param {object[]} [options.datasets] - the same array passed to `defra.datasetsPlugin`:
 *   its `consultee-areas` entry's sublayers get a label layer each
 * @param {string} [options.datasetId] - the dataset to label (default 'consultee-areas')
 * @param {number} [options.minZoom] - labels appear from this zoom (default 8) - a page
 *   config's `labelMinZoom` tunes it per map
 * @param {boolean} [options.labelsOn] - labels on by default (true); false starts hidden
 * @param {string} [options.buttonLabel] - toolbar button text (default 'Consultee names')
 * @returns {object} PluginDescriptor for InteractiveMap's `plugins` option
 */
export function createConsulteeLabelsPlugin(options = {}) {
	const labelsOn = options.labelsOn !== false;
	return {
		id: 'consulteeLabels',
		datasets: options.datasets ?? [],
		datasetId: options.datasetId ?? DATASET_ID,
		minZoom: typeof options.minZoom === 'number' ? options.minZoom : DEFAULT_LABEL_MIN_ZOOM,
		labelsOn,
		buttonLabel: options.buttonLabel,
		// the MapLibre map, once map:ready or the provider hands it over (ConsulteeLabelsInit)
		mlMap: undefined,
		load: async () => buildManifest(labelsOn)
	};
}
