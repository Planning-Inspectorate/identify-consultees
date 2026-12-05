import type { CaseBoundaryFeature } from '@pins/identify-consultees-database/src/geospatial/case-boundaries.ts';
import type { ConsulteeMatch } from '@pins/identify-consultees-database/src/geospatial/rulesets.ts';
import type { Geometry } from '@pins/identify-consultees-database/src/geospatial/wkt.ts';
import assert from 'node:assert';
import { describe, it } from 'node:test';
import { REPORT_CONFIG } from '../report-config.ts';
import {
	addedBeyondRun,
	authorityRoleOf,
	buildCaseMapConfig,
	buildProjectGeojson,
	LOCAL_FILL_OPACITY,
	markAddedByHand,
	NEARBY_LOCAL_FILL_OPACITY,
	NEARBY_REGIONAL_FILL_OPACITY,
	REGIONAL_FILL_OPACITY,
	SITE_DISPLAY_MAX_POINTS,
	siteDisplayGeometry,
	withAuthorityRoles,
	withPointsAsCirclesInMixedCategories
} from './case-geojson.ts';
import { CONSULTEE_MAP_STYLES, UNCATEGORISED } from './consultee-map-styles.ts';
import { computeFittedMapView } from './geometry-bounds.ts';
import { MAP_VIEWPORT } from './sample-geojson.ts';

function project(): CaseBoundaryFeature {
	return {
		id: '44444444-4444-4444-4444-444444444444',
		type: 'Feature',
		geometry: { type: 'Point', coordinates: [-1.5, 52.5] },
		properties: { caseReference: 'EN010099', caseName: 'Real Test Project' }
	};
}

function match(id: string): ConsulteeMatch {
	return {
		feature: {
			id,
			type: 'Feature',
			geometry: { type: 'Point', coordinates: [-1.5, 52.5] },
			properties: { consultee: 'Network Rail', consulteeCategory: 'Railways', region: 'Midlands' }
		},
		distanceMetres: 0,
		reasons: [{ type: 'condition', conditionId: 'railways_10km' }]
	} as ConsulteeMatch;
}

describe('siteDisplayGeometry', () => {
	const line = (points: number): Geometry => ({
		type: 'LineString',
		coordinates: Array.from({ length: points }, (_, i) => [i / 1e6, 52] as [number, number])
	});
	const simplifiedGeometry: Geometry = { type: 'Point', coordinates: [0, 52] };

	it('draws a site whole up to the limit, and simplified past it - where it has a simplified geometry', () => {
		const whole = line(SITE_DISPLAY_MAX_POINTS);
		assert.strictEqual(siteDisplayGeometry({ geometry: whole, simplifiedGeometry }), whole);
		const large = line(SITE_DISPLAY_MAX_POINTS + 1);
		assert.strictEqual(siteDisplayGeometry({ geometry: large, simplifiedGeometry }), simplifiedGeometry);
		assert.strictEqual(siteDisplayGeometry({ geometry: large }), large);
	});

	it('counts the points of every part of a collection', () => {
		const half = line(SITE_DISPLAY_MAX_POINTS / 2);
		const collection: Geometry = {
			type: 'GeometryCollection',
			geometries: [
				half,
				{ type: 'MultiPolygon', coordinates: [[(half as { coordinates: [number, number][] }).coordinates]] },
				simplifiedGeometry
			]
		};
		assert.strictEqual(siteDisplayGeometry({ geometry: collection, simplifiedGeometry }), simplifiedGeometry);
	});
});

describe('buildCaseMapConfig', () => {
	it('draws a match with no category under the uncategorised colour', () => {
		const uncategorised = { ...match('u'), feature: { ...match('u').feature, properties: { consultee: 'Unknown' } } };
		const config = buildCaseMapConfig(
			project(),
			[uncategorised as ConsulteeMatch],
			'England and Wales (Post 30 April 2024)'
		);
		assert.strictEqual(config.consulteeGeojson.features[0].properties.consulteeCategory, UNCATEGORISED);
		assert.strictEqual(config.consulteeGeojson.features[0].properties.region, '');
		// a measured match carries the "3.2 km" the details panel's Distance row shows
		assert.strictEqual(config.consulteeGeojson.features[0].properties.distance, '0.0 km');
	});

	it('draws every match that has geometry, without a search area', () => {
		const matches = Array.from({ length: 60 }, (_, i) => match(`${i}`));
		const config = buildCaseMapConfig(project(), matches, 'England and Wales (Post 30 April 2024)');
		assert.strictEqual(config.consulteeGeojson.features.length, 60);
	});

	it('carries the static-map fallback in the page config when given one', () => {
		const withFallback = buildCaseMapConfig(project(), [], 'England and Wales (Post 30 April 2024)', undefined, {
			src: '/consultees/x/results/static-map',
			alt: 'Static map'
		});
		assert.deepEqual(withFallback.fallback, {
			src: '/consultees/x/results/static-map',
			alt: 'Static map',
			width: MAP_VIEWPORT.width,
			height: MAP_VIEWPORT.height
		});

		const without = buildCaseMapConfig(project(), [], 'England and Wales (Post 30 April 2024)');
		assert.strictEqual(without.fallback, undefined);
	});
});

describe('buildCaseMapConfig with a search area', () => {
	const area = {
		type: 'Polygon' as const,
		coordinates: [
			[
				[1, 52],
				[1.3, 52],
				[1.3, 52.2],
				[1, 52.2],
				[1, 52]
			]
		] as [number, number][][]
	};
	const display = { type: 'Point' as const, coordinates: [1.1234567, 52.1234567] as [number, number] };

	it('opens on the site, not the search area, with matches in their display geometry', () => {
		const config = buildCaseMapConfig(
			project(),
			[match('inside'), match('outside')],
			'England and Wales (Post 30 April 2024)',
			{
				area,
				geometries: new Map([['inside', display]])
			}
		);

		// the point site at the middle, with config/report.yaml's default distance around it
		assert.deepStrictEqual(config.center, [-1.5, 52.5]);
		assert.strictEqual(
			config.zoom,
			computeFittedMapView(buildProjectGeojson(project()), MAP_VIEWPORT, REPORT_CONFIG.defaults.mapMarginMetres).zoom
		);
		// a category's own distance, when its map is given one
		const closer = buildCaseMapConfig(project(), [], 'Parish, town and community councils', undefined, undefined, 500);
		assert.strictEqual(closer.zoom, computeFittedMapView(buildProjectGeojson(project()), MAP_VIEWPORT, 500).zoom);
		assert.ok(closer.zoom > config.zoom);
		// only the match touching the area is drawn, in its display geometry
		assert.deepStrictEqual(
			config.consulteeGeojson.features.map((feature) => [feature.id, feature.geometry]),
			[['inside', { type: 'Point', coordinates: [1.12346, 52.12346] }]]
		);
		assert.strictEqual('searchAreaGeojson' in config, false);
		assert.strictEqual('nearbyGeojson' in config, false);
	});

	it('draws every match, coloured by category', () => {
		const matches = Array.from({ length: 60 }, (_, i) => match(`${i}`));
		const config = buildCaseMapConfig(project(), matches, 'England and Wales (Post 30 April 2024)', {
			area,
			geometries: new Map(matches.map((m) => [m.feature.id, display] as const))
		});

		assert.strictEqual(config.consulteeGeojson.features.length, 60);
		assert.strictEqual(config.consulteeGeojson.features[0].properties.colour, '#1d70b8');
	});

	it('tints categories with an area covering most of the search area, and draws them first', () => {
		const regionalMatch = {
			feature: {
				id: 'county',
				type: 'Feature',
				geometry: area,
				properties: { consultee: 'Suffolk', consulteeCategory: 'County councils (upper-tier authorities)' }
			},
			distanceMetres: 0,
			reasons: [{ type: 'condition', conditionId: 'c_host_county_councils_upper_tier_authorities' }]
		} as ConsulteeMatch;
		const empty = { type: 'GeometryCollection' as const, geometries: [] };
		const config = buildCaseMapConfig(
			project(),
			[match('parish'), regionalMatch, match('empty')],
			'England and Wales (Post 30 April 2024)',
			{
				area,
				geometries: new Map<string, Geometry>([
					['parish', display],
					['county', area],
					['empty', empty]
				])
			}
		);

		assert.deepStrictEqual(
			config.consulteeGeojson.features.map((feature) => [feature.id, feature.properties.fillOpacity]),
			[
				['county', String(REGIONAL_FILL_OPACITY)],
				['parish', String(LOCAL_FILL_OPACITY)],
				['empty', String(LOCAL_FILL_OPACITY)]
			]
		);
	});

	it('marks consultees only the nearby search found, fainter, and draws them under the identified ones', () => {
		const nearby = (base: ConsulteeMatch, id: string): ConsulteeMatch => ({
			...base,
			feature: { ...base.feature, id },
			reasons: [{ type: 'nearby', radiusMetres: 20000 }]
		});
		const regionalMatch = {
			...match('county'),
			feature: {
				...match('county').feature,
				geometry: area,
				properties: { consulteeCategory: 'County councils (upper-tier authorities)' }
			}
		} as ConsulteeMatch;
		const config = buildCaseMapConfig(
			project(),
			[match('parish'), nearby(match('x'), 'nearby-parish'), regionalMatch, nearby(regionalMatch, 'nearby-county')],
			'England and Wales (Post 30 April 2024)',
			{
				area,
				geometries: new Map<string, Geometry>([
					['parish', display],
					['nearby-parish', display],
					['county', area],
					['nearby-county', area]
				])
			}
		);

		assert.deepStrictEqual(
			config.consulteeGeojson.features.map((feature) => [
				feature.id,
				feature.properties.identified,
				feature.properties.fillOpacity
			]),
			[
				['nearby-county', 'false', String(NEARBY_REGIONAL_FILL_OPACITY)],
				['county', 'true', String(REGIONAL_FILL_OPACITY)],
				['nearby-parish', 'false', String(NEARBY_LOCAL_FILL_OPACITY)],
				['parish', 'true', String(LOCAL_FILL_OPACITY)]
			]
		);
	});

	it('draws a nearby consultee a user added by hand as identified, leaving the others faint', () => {
		const nearby = (id: string): ConsulteeMatch => ({
			...match(id),
			reasons: [{ type: 'nearby', radiusMetres: 20000 }]
		});
		const matches = [nearby('picked'), nearby('not-picked')];
		// nothing picked - the matches as they are
		assert.strictEqual(markAddedByHand(matches, new Set()), matches);
		const config = buildCaseMapConfig(project(), markAddedByHand(matches, new Set(['picked'])), 'Railways', {
			area,
			geometries: new Map<string, Geometry>([
				['picked', display],
				['not-picked', display]
			])
		});

		assert.deepStrictEqual(
			config.consulteeGeojson.features.map((feature) => [
				feature.id,
				feature.properties.identified,
				feature.properties.fillOpacity
			]),
			[
				['not-picked', 'false', String(NEARBY_LOCAL_FILL_OPACITY)],
				['picked', 'true', String(LOCAL_FILL_OPACITY)]
			]
		);
	});

	it('draws a consultee added by hand from beyond the run, widening the map to show it', () => {
		const run = [match('found')];
		const beyond = addedBeyondRun(
			run,
			[
				// found by the run - drawn as the run's match, not again
				{ id: 'FOUND', category: 'Railways', name: 'Network Rail' },
				{ id: 'far', category: 'Railways', name: 'Far Railway' },
				{ id: 'far', category: 'Railways', name: 'Far Railway' },
				// another category's, and one with no id (a link from before ids were kept)
				{
					id: 'other',
					category: 'Hospitals operated by NHS trusts and NHS foundation trusts (England)',
					name: 'A Hospital'
				},
				{ category: 'Railways', name: 'Named Only' }
			],
			'Railways'
		);
		assert.deepStrictEqual(beyond, [
			{
				feature: { id: 'far', properties: { consulteeCategory: 'Railways', consultee: 'Far Railway' } },
				distanceMetres: 0,
				reasons: [],
				addedByHand: true,
				beyondRun: true
			}
		]);

		const farAway = { type: 'Point' as const, coordinates: [-3.5, 55.5] as [number, number] };
		const searchArea = { area, geometries: new Map<string, Geometry>([['far', farAway]]) };
		const siteOnly = buildCaseMapConfig(project(), run, 'Railways', searchArea);
		const config = buildCaseMapConfig(project(), [...run, ...beyond], 'Railways', searchArea);
		const far = config.consulteeGeojson.features.find((feature) => feature.id === 'far');
		assert.deepStrictEqual(far?.geometry, farAway);
		assert.strictEqual(far?.properties.identified, 'true');
		// but no distance: an area the run never measured shows no Distance row in the panel
		assert.strictEqual(far?.properties.distance, undefined);
		// the view takes in the site and the far one, so opens further out, between the two
		assert.ok(config.zoom < siteOnly.zoom);
		assert.ok(config.center[0] < -1.5 && config.center[0] > -3.5);
		// with nothing beyond the run, the map opens on the site as before
		assert.deepStrictEqual(
			[siteOnly.center, siteOnly.zoom],
			[buildCaseMapConfig(project(), run, 'Railways').center, buildCaseMapConfig(project(), run, 'Railways').zoom]
		);
	});

	it('draws each NSIP in the same colour and in the same layer', () => {
		const nsip = (id: string, name: string): ConsulteeMatch => ({
			...match(id),
			feature: { ...match(id).feature, properties: { consulteeCategory: 'NSIPs', consultee: name } },
			reasons: [{ type: 'nearbyNsip', radiusMetres: 35_000 }]
		});
		const matches = [nsip('z', 'Zephyr Wind (EN010003)'), nsip('a', 'Abbey Solar (EN010001)'), match('rail')];
		const config = buildCaseMapConfig(project(), matches, 'NSIPs');
		assert.deepStrictEqual(
			config.consulteeGeojson.features.map((feature) => [feature.id, feature.properties.colour]),
			[
				['z', CONSULTEE_MAP_STYLES.consulteeCategoryStyles[0].colour],
				['a', CONSULTEE_MAP_STYLES.consulteeCategoryStyles[0].colour],
				// any other consultee uses the next colour
				['rail', CONSULTEE_MAP_STYLES.consulteeCategoryStyles[1].colour]
			]
		);
	});

	it('fills every match as local without a search area', () => {
		const config = buildCaseMapConfig(project(), [match('a')], 'England and Wales (Post 30 April 2024)');
		assert.strictEqual(config.consulteeGeojson.features[0].properties.fillOpacity, String(LOCAL_FILL_OPACITY));
	});

	it('rounds the project boundary to ~1m', () => {
		const detailed = {
			...project(),
			geometry: { type: 'Point' as const, coordinates: [-1.123456789, 52.987654321] as [number, number] }
		};
		const config = buildCaseMapConfig(detailed, [], 'England and Wales (Post 30 April 2024)');
		assert.deepStrictEqual(config.projectGeojson.features[0].geometry, {
			type: 'Point',
			coordinates: [-1.12346, 52.98765]
		});
	});

	it('draws matches in their stored geometry, with no nearby layer, without a search area', () => {
		const config = buildCaseMapConfig(project(), [match('a')], 'England and Wales (Post 30 April 2024)');
		assert.strictEqual('nearbyGeojson' in config, false);
		assert.deepStrictEqual(config.consulteeGeojson.features[0].geometry, match('a').feature.geometry);
	});
});

describe('host and bordering authorities', () => {
	// the default ruleset's parish conditions, as parseRulesetCsv reads them - and one with no role
	const ruleset = {
		rules: [
			{
				id: 'b_host_parish_town_community_councils',
				name: '"B" host Parish / Town / Community Councils',
				group: 'Administative boundaries',
				logicType: 'intersection' as const,
				categories: ['Parish, town and community councils'],
				bufferMetres: 0,
				authorityRole: 'host' as const
			},
			{
				id: 'a_bordering_community_councils_bordering_b_host_community_councils',
				name: '"A" Community Councils bordering "B" host Community Councils',
				group: 'Administative boundaries',
				logicType: 'bordering' as const,
				categories: ['Parish, town and community councils'],
				hostCategory: 'Parish, town and community councils',
				authorityRole: 'bordering' as const
			},
			{
				id: 'railways_10km',
				name: 'Railways',
				group: 'Transport',
				logicType: 'intersection' as const,
				categories: ['Railways'],
				bufferMetres: 10_000
			}
		]
	};
	const parish = (id: string, ...conditionIds: string[]): ConsulteeMatch => ({
		...match(id),
		feature: {
			...match(id).feature,
			properties: { consultee: id, consulteeCategory: 'Parish, town and community councils' }
		},
		reasons: conditionIds.map((conditionId) => ({ type: 'condition' as const, conditionId }))
	});
	const [host, bordering] = ruleset.rules.map((rule) => rule.id);

	it("gives a match its conditions' role - a host over bordering, when it is both", () => {
		assert.strictEqual(authorityRoleOf(parish('in', host), ruleset), 'host');
		assert.strictEqual(authorityRoleOf(parish('next door', bordering), ruleset), 'bordering');
		// the site crosses into it, and it borders another host
		assert.strictEqual(authorityRoleOf(parish('both', bordering, host), ruleset), 'host');
		// not an authority condition, one the ruleset no longer has, or only the nearby search
		assert.strictEqual(authorityRoleOf(match('railway'), ruleset), undefined);
		assert.strictEqual(authorityRoleOf(parish('stale', 'gone'), ruleset), undefined);
		assert.strictEqual(authorityRoleOf({ reasons: [{ type: 'nearby', radiusMetres: 20_000 }] }, ruleset), undefined);
	});

	it("draws a host and its neighbours in their roles' colours, other consultees in their category's", () => {
		const nearbyOnly = { ...parish('nearby'), reasons: [{ type: 'nearby' as const, radiusMetres: 20_000 }] };
		const config = buildCaseMapConfig(
			project(),
			withAuthorityRoles([parish('in', host), parish('next door', bordering), match('railway'), nearbyOnly], ruleset),
			'England and Wales (Post 30 April 2024)'
		);
		const byId = new Map(config.consulteeGeojson.features.map((feature) => [feature.id, feature.properties]));

		assert.strictEqual(byId.get('in')?.colour, CONSULTEE_MAP_STYLES.authorityStyles.host.colour);
		assert.strictEqual(byId.get('in')?.authorityRole, 'host');
		assert.strictEqual(byId.get('next door')?.colour, CONSULTEE_MAP_STYLES.authorityStyles.bordering.colour);
		assert.strictEqual(byId.get('next door')?.authorityRole, 'bordering');
		// the rest keep their category's colour, and carry no role
		for (const id of ['railway', 'nearby']) {
			assert.ok(
				CONSULTEE_MAP_STYLES.consulteeCategoryStyles
					.map((style) => style.colour)
					.includes(byId.get(id)?.colour as never),
				id
			);
			assert.strictEqual(byId.get(id)?.authorityRole, undefined, id);
		}
	});

	it('leaves a match with no role as it was', () => {
		const railway = match('railway');
		assert.strictEqual(withAuthorityRoles([railway], ruleset)[0], railway);
	});
});

describe('withPointsAsCirclesInMixedCategories', () => {
	const GENERATORS = 'Electricity generators with compulsory purchase order powers';
	const square: Geometry = {
		type: 'Polygon',
		coordinates: [
			[
				[-1.5, 52.5],
				[-1.49, 52.5],
				[-1.49, 52.51],
				[-1.5, 52.5]
			]
		]
	};
	function feature(id: string, consulteeCategory: string, geometry: Geometry) {
		return { type: 'Feature' as const, id, properties: { consulteeCategory }, geometry };
	}
	function collection(...features: ReturnType<typeof feature>[]) {
		return { type: 'FeatureCollection' as const, features };
	}

	it('draws the points in a category that also has areas as small closed circles around them', () => {
		const result = withPointsAsCirclesInMixedCategories(
			collection(
				feature('point', GENERATORS, { type: 'Point', coordinates: [-1.5, 52.5] }),
				feature('site', GENERATORS, square),
				feature('hospital', 'Hospitals', { type: 'Point', coordinates: [-1.5, 52.5] })
			)
		);
		const [circle, site, hospital] = result.features;
		assert.strictEqual(circle.geometry.type, 'Polygon');
		const [ring] = (circle.geometry as { coordinates: [number, number][][] }).coordinates;
		assert.strictEqual(ring.length, 17);
		assert.deepStrictEqual(ring[0], ring[ring.length - 1]);
		// ~50m north and east of the point: 0.00045 degrees of latitude, more of longitude at 52.5N
		const lats = ring.map(([, lat]) => lat);
		const lngs = ring.map(([lng]) => lng);
		assert.ok(Math.abs(Math.max(...lats) - 52.5 - 0.00045) < 0.00001);
		assert.ok(Math.abs(Math.max(...lngs) + 1.5 - 0.00074) < 0.00001);
		assert.deepStrictEqual(site.geometry, square);
		assert.deepStrictEqual(hospital.geometry, { type: 'Point', coordinates: [-1.5, 52.5] });
	});

	it('draws multipoints and the points in geometry collections as circles too', () => {
		const result = withPointsAsCirclesInMixedCategories(
			collection(
				feature('multi', GENERATORS, {
					type: 'MultiPoint',
					coordinates: [
						[-1.5, 52.5],
						[-1.4, 52.4]
					]
				}),
				feature('collapsed', GENERATORS, {
					type: 'GeometryCollection',
					geometries: [square, { type: 'Point', coordinates: [-1.3, 52.3] }]
				})
			)
		);
		const [multi, collapsed] = result.features;
		assert.strictEqual(multi.geometry.type, 'MultiPolygon');
		assert.strictEqual((multi.geometry as { coordinates: unknown[] }).coordinates.length, 2);
		assert.deepStrictEqual(
			(collapsed.geometry as { geometries: Geometry[] }).geometries.map((part) => part.type),
			['Polygon', 'Polygon']
		);
	});

	it('leaves a category of points only as points, and a category of areas only as it was', () => {
		const input = collection(
			feature('hospital', 'Hospitals', { type: 'Point', coordinates: [-1.5, 52.5] }),
			feature('hospital-2', 'Hospitals', {
				type: 'GeometryCollection',
				geometries: [{ type: 'Point', coordinates: [-1.4, 52.4] }]
			}),
			feature('parish', 'Parishes', square)
		);
		assert.strictEqual(withPointsAsCirclesInMixedCategories(input), input);
	});

	it('is used for the consultee layer of a case map', () => {
		const point = {
			...match('point'),
			feature: { ...match('point').feature, properties: { consulteeCategory: GENERATORS } }
		};
		const site = {
			...match('site'),
			feature: { ...match('site').feature, geometry: square, properties: { consulteeCategory: GENERATORS } }
		};
		const config = buildCaseMapConfig(project(), [point, site], GENERATORS);
		assert.deepStrictEqual(
			config.consulteeGeojson.features.map((drawn) => drawn.geometry.type),
			['Polygon', 'Polygon']
		);
	});
});
