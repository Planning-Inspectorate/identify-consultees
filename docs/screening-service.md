# Screening service

The screening (which consultees a project needs) runs in the Python Function App, `apps/function-python`. The web app calls it for every page that shows a ruleset's results: the project page, the report pages and the static map. How the engine works inside is in [Screening engine](./data/screening-engine.md), and how it measures distances and simplifies shapes in [Distances, buffers and simplification](./data/distances-and-geometry.md); the function's layout and setup are in its [README](../apps/function-python/README.md).

## The call

1. `service.rulesetRunner` (`apps/manage/src/app/ruleset-runner.ts`) posts to `/api/run-ruleset`, resolved next to `PYTHON_FUNCTION_URL` (which names the `consultee-areas` route, so one setting covers both), with the `x-api-key` header.
2. The body carries the site as WKT, the nearby radius and the selected ruleset's conditions. The definitions stay in the web app (`packages/database/src/geospatial/rulesets.ts`, built from the ruleset CSV), which also uses them to explain each consultee.
3. The function validates the body (`intersector/api.py`), runs `run_ruleset` (`intersector/screening.py`) and returns the consultees with their reasons.
4. `runRulesetSafely` turns any failure (URL unset, unreachable, 60s timeout, non-2xx) into a "The ruleset could not be run" banner with a Try again link.

There's no fallback in Node, on purpose: one implementation, not two that could quietly disagree. Search, the pickers and the footer pages work without the function.

## `POST /api/run-ruleset`

Request:

```json
{
	"siteWkt": "POLYGON((...))",
	"nearbyRadiusMetres": 20000,
	"nearbyRadiusMetresByCategory": {
		"Parish, town and community councils": 5000,
		"Hospitals operated by NHS trusts and NHS foundation trusts (England)": 0
	},
	"boundingBoxAbovePoints": 2000,
	"boundingBox": false,
	"dataset": "2026Q4",
	"rules": [
		{
			"id": "hospital",
			"logicType": "intersection",
			"categories": ["Hospitals operated by NHS trusts and NHS foundation trusts (England)"],
			"bufferMetres": 10000
		},
		{
			"id": "a_bordering_b_host_parish_comm_council",
			"logicType": "bordering",
			"categories": ["Parish, town and community councils"],
			"hostCategory": "Parish, town and community councils"
		}
	]
}
```

`bufferMetres` defaults to 0 (must touch the site). Distances are capped at 500km, rules at 500 and categories at 50 per rule. Anything malformed is a 400 with `{ "error": "..." }` and never reaches the database.

Response (200):

```json
{
	"consultees": [
		{
			"feature": {
				"id": "<lowercase uuid>",
				"properties": {
					"consulteeCategory": "Hospitals operated by NHS trusts and NHS foundation trusts (England)",
					"consultee": "...",
					"region": "...",
					"...": "..."
				}
			},
			"distanceMetres": 6512.3,
			"reasons": [
				{ "type": "condition", "conditionId": "hospital" },
				{ "type": "nearby", "radiusMetres": 20000 }
			]
		}
	],
	"siteScreenedAs": "outline"
}
```

- `nearbyRadiusMetresByCategory` (optional): a category's own nearby distance, overriding `nearbyRadiusMetres`; 0 means never nearby. The web app sends [`config/nearby-consultees.yaml`](../config/nearby-consultees.yaml).
- `consultees`: each consultee once, nearest first (ties by id). The union of every condition's matches and every area within its category's nearby distance (else `nearbyRadiusMetres`) (any category except Railway).
- `reasons`: at least one. A `condition` for each condition met, in the ruleset's order, then `nearby` if within the radius. The web app turns them into **Why identified** text (`views/consultees/reasons.ts`).
- `properties`: what the web app lists a consultee by (`sourceId`, category, group, subcategory, name, region). No geometry - the maps draw from their own display geometry - and no metadata - the report reads each consultee's stored row. Reading neither about halves a run (EN0110007: 3.9s and 75MB to 2.0s and 0.13MB, with the full reference data loaded locally).
- Other request fields are ignored - the web app still sends `includeGeometry: false`, for a function deployed before geometry was dropped.
- `boundingBoxAbovePoints` (optional): a site whose outline, simplified to 10m, has more points than this is searched around a simpler outline covering it, and re-measured from its own outline wherever a condition depends on the distance (see [Screening engine](./data/screening-engine.md#timeouts-and-failures)). If no covering outline can be made, its bounding box is screened instead: the rectangle of longitude and latitude around it, 1km wider all round (`queries.bounding_box`). The web app sends [`config/screening.yaml`](../config/screening.yaml)'s, 1,000, with the boundary as stored simplified (`case_boundary.geometrySimplified`). Without it the outline is always screened.
- `boundingBox` (optional, default `false`): screen the bounding box whatever the site's detail. The web app doesn't send it: it never retries an outline run on its box, which left the outline's queries running alongside the box's.
- `caseBoundaryId` (optional): the site's `case_boundary` id. With it, the parishes and local authorities the run finds are checked against the site's actual boundary, and the bordering consultees that rest on them with them (see [How a run works](data/screening-engine.md#how-a-run-works)). Without it, they're left as the simplified screening found them. The web app sends it.
- `timeoutSeconds` (optional, at most 600): stop the run after this long, its queries on the database too (pymssql's query timeout), and return 504. The web app sends 50, 10s inside its own 60s: a query still sending rows can run a few seconds past it. Without it there's no limit.
- `dataset` (optional): a quarter's consultee areas to screen (`2026Q4`, its table `consultee_area_2026Q4`) rather than the dataset in use (the `consultee_area` synonym - see [Data model and loading](./data/data-model.md#loading)). One with no table is a 400 `{ "error": "There is no 2025Q1 dataset" }`. The web app doesn't send it yet.
- `siteScreenedAs`: `outline`; `simplifiedOutline`, for a site past `boundingBoxAbovePoints` searched around a covering outline - the same consultees identified, at the same distances, so the web app treats it as the outline; or `boundingBox`. A box finds every consultee the outline would and more: for a long, diagonal site, many that aren't near it (the most detailed local site: 708 "host" parishes against 89). The web app warns on the check and category pages, and the workbook's Summary says so.
- Ids are lowercase, matching the web app's Prisma queries, which use them for display geometry and `exclude=` URLs.
- Errors: 401 for a bad or missing key; 504 `{ "error": "The ruleset took too long to run" }` past `timeoutSeconds`; 500 `{ "error": "Failed to run the ruleset" }` with no internal detail.

## Other routes

| Route                                           | What it does                                                                                                                                         |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                               | Checks the database is reachable. No key                                                                                                             |
| `GET /api/cbos/health`                          | Signs in to CBOS's database and document storage as the app's identity and reports each - for checking access from the command line                  |
| `GET /api/cbos/boundary-files`                  | Every case boundary file CBOS has converted to GeoJSON, every version (see [Data model and loading](./data/data-model.md#case-boundaries-from-cbos)) |
| `GET /api/cbos/boundary-files/{guid}/{version}` | One file's GeoJSON. The blob path comes from CBOS's database, never the caller                                                                       |
| `GET /api/consultee-areas`                      | Nearby `consultee_area` rows as WKT                                                                                                                  |

## Security

Both data routes fail closed: with `CONSULTEE_AREAS_API_KEY` unset they return 500, and a wrong or missing `x-api-key` gets 401. In Azure, Terraform generates the key, stores it in Key Vault and gives it to both apps; the function sits behind a private endpoint (`infrastructure/app-function.tf`). Locally `npm start` gives both apps the same key. The browser never calls the function.

## Tests

CI doesn't run the function, so the web app's tests stand in for it: controller tests inject `rulesetRunnerReturning` or `failingRulesetRunner`, and the Playwright test server uses `buildDatabaseRulesetRunner` (`apps/manage/src/app/testing/ruleset-runner-stub.ts`), a deliberately simple database query. The real logic is tested with pytest in `apps/function-python`.

## Adding a route

Add it in `function_app.py` with the same key check, keep the web app's caller resilient (catch, log, show an error; never crash the page), stub `fetch` in its tests, and document the contract here.
