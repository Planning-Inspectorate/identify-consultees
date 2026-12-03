# Screening engine

Given a case boundary and a ruleset, the engine finds every consultee to contact. It runs in the Python function: `run_ruleset` in `apps/function-python/intersector/screening.py`, behind `POST /api/run-ruleset` (the contract is in [Screening service](../screening-service.md)).

The guiding policy is **when in doubt, include**. Consulting one body too many is acceptable; missing one isn't.

For one page on how distances, buffers and borders are calculated, what is simplified, and the assumptions made, see [Distances, buffers and simplification](./distances-and-geometry.md).

## Rulesets

A ruleset is a list of **conditions**, such as "the district council the site is in", "hospitals within 10km" or "parishes bordering the site's parish". The rulesets come from the **rulesets workbook** (`Rulesets.xlsx`): each sheet is one ruleset, saved as CSV, one row per condition, named `<name>_ruleset.csv` in [`config/rulesets/`](../../config/rulesets/) with the rest of the service's configuration ([`config/README.md`](../../config/README.md)). The web app loads every such file at start-up (`rulesets.ts`) and sends the selected ruleset's conditions with each run, so the definitions have one home, which the report pages also read to explain matches.

| Workbook sheet      | File                                      | Shown as                               | Conditions |
| ------------------- | ----------------------------------------- | -------------------------------------- | ---------: |
| `ew_aft_30_04_2024` | `england_wales_post_20240430_ruleset.csv` | England and Wales (Post 30 April 2024) |         34 |
| `en_pre_30_04_2024` | `england_pre_20240430_ruleset.csv`        | England (Pre 30 April 2024)            |         31 |
| `wa_pre_30_04_2024` | `wales_pre_20240430_ruleset.csv`          | Wales (Pre 30 April 2024)              |         23 |

The file name gives the id and, unless `names` in [`config/rulesets/rulesets.yaml`](../../config/rulesets/rulesets.yaml) says otherwise, the display name: `england_wales_post_20240430_ruleset.csv` is `england-wales-post-20240430` (joining words stay lower case, `YYYYMMDD` dates are written out). This one is named in `names`, shown as "England and Wales (Post 30 April 2024)". Rename the file, or give it a name under `names`, to change what users see. England and Wales (Post 30 April 2024) is the default (`default` in the same file).

| CSV column                 | Meaning                                                                                                                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Group hierarchy`, `Group` | The workbook's grouping (administrative boundaries, public bodies, energy...). Not used by screening                                                                                |
| `Category`                 | For administrative boundaries, the authority role from the workbook's A-D_authorities sheet (`B Host Authority`, `A Bordering Authority`)                                           |
| `Consultee Type(s)`        | Which consultees, in words. `consulteeTypes` in `rulesets.yaml` maps each wording to categories, and a bordering one to its host category                                           |
| `Logic`                    | `Intersects application site`, `Intersects application site buffer`, or `Borders host authority`. `logic` in `rulesets.yaml` maps each wording to intersection, buffer or bordering |
| `Buffer (km)`              | For the buffer logic: distance from the site                                                                                                                                        |

**An unrecognised Consultee Type(s), Logic or buffer stops the app at start-up**, naming the row, rather than silently matching nothing. A condition's id comes from its authority letter, consultee type and buffer (`b_host_unitary_authorities`, `ambulance_trusts_10km`); its name, shown in **Why identified**, keeps the letter (`"B" host Unitary Authorities`).

Every consultee type the rulesets name has reference data: the last four - MoD safeguarding and low flying areas, coal mining reporting areas and the Cheshire brine area - came with the 2026-11-02 Other group file. A type added to a ruleset before its data exists goes in `categoriesAwaitingData` in `rulesets.yaml`: its conditions stay in the rulesets and match nothing until data with that category name is loaded, and the check page still lists it, with nothing found. Joint Transport Authorities (Wales) match Wales's Corporate Joint Committees, which hold its regional transport planning duties.

## How a run works

Python decides which queries to run and combines the results; the geometry maths runs in SQL Server, as `geography` methods against the spatial index. The SQL is all in `intersector/queries.py`.

1. **Simplify the site** to 10m, once. Detailed boundaries are the main cost: Silvertown Tunnel goes from 2,536 points to 66.
2. **Fetch everything nearby, once**: every consultee area within the largest nearby distance in [`config/nearby-consultees.yaml`](../../config/nearby-consultees.yaml) (20km by default), in any category except Railways. Each area counts as nearby only within its own category's distance, sent with the request; a category set to 0 is never nearby. This answers every condition of 20km or less, filtered in memory, except Railways's, which runs as its own query, and every area it finds gets a `nearby` reason whether or not a condition matched it.
3. **Run the other conditions**, six at a time, each on its own connection:
   - **Wider than 20km** (three 35km conditions): one query each, limited to their category.
   - **Bordering** (four): find **hosts** (host-category areas intersecting the site), grow each by 50m, and find **neighbours** (matching-category areas intersecting a grown host, excluding the host).
4. **Check the administrative areas on actual boundaries** (`_confirm_on_actual_boundaries`), when the request names the site's case boundary (the web app always does). Steps 1-3 compare simplified shapes with a 30m margin, so a parish or authority the site only comes within 30m of counts as a host, and every area bordering it is identified too. For the bordering conditions' host categories (parishes, districts, unitaries and counties):
   - an area matched by an intersection condition with no buffer is kept only if its actual boundary (`consultee_area.geometry`) intersects the site's (`case_boundary.geometry`), with no margin;
   - a bordering condition's host stays a host only if it does, and its neighbours are kept only if they're within 50m of a host that stays, on actual boundaries too.

   Only what steps 1-3 found is checked, by id, so the check never adds a consultee. An area it drops keeps its `nearby` reason if it has one. Locally it adds a median of 0.3s to a run, and at most 3s (a 180km route).

5. **Merge**: each consultee once, with its smallest distance and every reason, `condition` reasons in the ruleset's order and then `nearby`. Bordering matches nothing else measured get their distance measured here.

No geometry or metadata is read for the matches: the maps draw from their own display geometry (see [Maps](../interactive-map.md)), and the report reads each consultee's stored row.

The report pages turn reasons into **Why identified** text (`apps/manage/src/app/views/consultees/reasons.ts`), one per line:

| Reason                   | Shown as                                                                                           |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| Intersection, buffer 0   | `"B" host District Councils: intersects the site`                                                  |
| Intersection, buffer > 0 | `Hospitals: within 10km of the site`                                                               |
| Bordering                | The condition's description, e.g. `"A" Community Councils bordering "B" host Community Councils`   |
| Nearby                   | `Within 20km of the site` (map context only - see below)                                           |
| Nearby NSIP              | `Another NSIP within 10km of the site` - another case near the site (see [Web app](../web-app.md)) |

**The report is what the conditions identified.** The check page, category pages and remove page list, and the report itself contains, only consultees that met at least one condition, and Nearby NSIPs (`isIdentified`), and leave the nearby reason out of **Why identified**. Consultees only the nearby search found are context, not report content: the category maps draw them fainter (see [Maps](../interactive-map.md#layers)).

## Tolerances

Screening runs on simplified shapes on both sides, which can shift a distance by up to 20m, so every threshold is widened. Constants in `intersector/tolerances.py`:

| Constant                     | Value | Meaning                                                                                                                                          |
| ---------------------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SIMPLIFY_TOLERANCE_METRES`  |   10m | Every point of a simplified shape is within this of the original                                                                                 |
| `DISTANCE_MARGIN_METRES`     |   30m | Added to every distance threshold, including "must touch" (0 → 30m) and the 20km nearby fetch. Also how close an area must be to count as a host |
| `BORDERING_TOLERANCE_METRES` |   50m | How close two areas must be to count as bordering: the simplification error plus small gaps between boundaries from different sources            |

`SIMPLIFY_TOLERANCE_METRES` must equal the value in `packages/database/src/geospatial/consultee-areas.ts` and the migration that built `geometrySimplified`. The margins live only in Python.

**Effect:** across all 282 case boundaries no consultee was lost compared with an exact calculation, and about 2% more were included (median 1 per project). For example, three hospitals at 10.002km from Silvertown Tunnel are now within 10km, and Sundon parish borders Luton though the data puts them 32m apart.

## Worked example: London Luton Airport Expansion (TR020001)

The site straddles Luton and Central Bedfordshire (unitary), Hertfordshire (county), and North Hertfordshire and Dacorum (districts). An exact calculation finds 90 consultees; the margins add Sundon parish for 91: 37 parish councils, 17 hospitals, 10 lower tier, 9 unitary and 3 upper tier authorities, 2 each of ambulance trust, fire and rescue, ICB, resilience forum, police and drainage district, and 1 each of national landscape and the GLA.

Bordering results can be far from the site. "County, unitary or national park bordering the host county" uses Hertfordshire as host, so everything bordering Hertfordshire is included, among them Hillingdon, Barnet and Harrow, about 24km away. That's the rule as written: bordering is about the host's neighbours, not distance.

## Query plans

Two techniques keep queries fast, and both are easy to undo by accident:

- **Forced spatial index**, `WITH (INDEX(consultee_area_geometry_simplified_sidx))`. With a category filter and parameterised SQL, SQL Server sometimes read every row of the category nationally and measured each, about 180 times slower for district councils. The same query with typed-in values picks the right plan, so ad-hoc testing doesn't show it. pymssql substitutes values into the text, but the hint stays so a driver change can't undo it.
- **Intersects with a grown shape instead of distance.** "Within n metres of X" becomes "intersects X grown by n". Intersects stops at the first contact; distance can't. For a 180km route, finding host parishes went from a 15s timeout to about 2s. The nearby fetch and every distance condition do the same: they find the areas intersecting the site grown to the radius, then measure only those (`find_areas_near`). A 0.8km² site's 20km fetch went from 3.9s to 0.8s, with the same areas found. What's grown is the site's convex hull (`queries._reach`): a handful of points, so quick to grow, and since everything it finds is measured, no more is found than the site's own distance would. Simplifying the site to grow it is quicker, but can drop a small part of a site altogether - it lost 36 of Luton Airport's 273 consultees.

## Timeouts and failures

- **One request, decided up front.** The web app sends the boundary as stored simplified (`case_boundary.geometrySimplified`, 4,817 points for the largest against 111,931 as drawn), and the function decides how to screen it before screening anything. The web app used to try the outline, and on a timeout try the bounding box. The outline's queries carried on running on the database while the box's ran, so the sites that were slowest made the database slower still.
- **A covering outline.** A site whose simplified outline has more points than [`config/screening.yaml`](../../config/screening.yaml)'s `boundingBoxAbovePoints` (1,000; 33 of the 283 real sites) is searched around a simpler outline that covers it (`queries.covering_outline`): the outline grown by 500m, simplified by 250m, and checked to contain the site, since simplifying alone can cut a corner off or drop a small part altogether. Distances from it are never further than from the site, so the search misses nothing. What it finds that any intersection condition could match - a few hundred areas of about a thousand - is measured again from the outline itself and kept only if still in reach, so the conditions see the outline's exact distances (`screening._find_areas_near`). Bordering conditions run on the outline. A consultee a condition identifies with only an approximate distance is measured again at the end. On all 270 cases' newest boundaries the consultees identified, their reasons and distances were exactly the outline's. The 33 past the limit screened 1.8 times faster (the slowest 3 times: 99s to 31s in all for the 9 over 3s; WA0210001 15.7s to 5.3s); under 250 points it was twice as slow, which is why there's a limit. Only nearby-only consultees - drawn faintly on the maps, not in the report - keep the covering outline's distance, up to ~875m short, so a few more of them show. Re-measuring everything instead was no faster than the outline, since the nearby search keeps nearly all it finds.
- **The bounding box,** if no covering outline can be made, or when the request asks for it. Screening a box takes a fraction of a second whatever the site's detail, but finds every consultee near the rectangle. On the most detailed local site (102 x 55km) it found 842 areas touching it against the outline's 124. So the check page and each category page warn that the list can include consultees not near the site, and the workbook's Summary says what was screened. A bordering condition on a box doesn't query each host (a box can hold hundreds: 778 for the most detailed site), but takes the rectangle around every host's bounding circle and finds the condition's categories within it (`find_areas_bordering_box`). Every neighbour touches a host, so it's in that rectangle. On the 12 most detailed local sites, the box found every condition match the outline did, and many more.
- **Time limit.** The web app waits 60s (`RUN_TIMEOUT_MS` in `apps/manage/src/app/ruleset-runner.ts`) and asks the function to stop at 50s (`timeoutSeconds`). Each query gets only the time the run has left (pymssql's query timeout, `intersector/database.py`), and SQL Server stops one still running when it runs out - so a run nobody's waiting for doesn't keep the database busy. pymssql's timeout is for a wait with nothing back, so a query still sending rows can run a few seconds past it: hence 10s to spare. The function returns 504, and the page says the ruleset couldn't be run. If that happens to real sites, lower `boundingBoxAbovePoints`, so more are screened around a covering outline.
- Deadlocks are retried up to 3 times (`intersector/database.py`). Timeouts aren't: re-running a slow query just repeats the wait, and that once caused multi-minute hangs.
- Any failure shows "The ruleset could not be run" with Try again, never empty tables.

## Performance

Measured on a laptop with the full dataset across all 282 boundaries (when the engine ran in Node; the Python port took 345s in total against 351s):

| Median | 90th percentile | 99th percentile | Slowest                                                    |
| -----: | --------------: | --------------: | ---------------------------------------------------------- |
|  0.93s |            2.6s |           10.1s | 28s: Norwich to Tilbury, a 180km route with 474 consultees |

Long linear schemes are by far the slowest. Azure SQL is slower than a laptop and slows sharply when busy.

## How it's verified

| Check                                                                                                                                      | Where                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Each condition type, de-duplication, tolerances, failures, request validation                                                              | `intersector/test_screening.py`, `test_function_app.py` (pytest, in CI); the web app's client in `ruleset-runner.test.ts`                                                                                                         |
| **Golden tests**: five real projects (London, Somerset coast nuclear, Wales, offshore wind, Luton) end to end through the running function | `apps/manage/src/app/ruleset-runner.golden.test.ts` and `ruleset-golden-cases.json`. They need the full dataset and the function, so they run locally and skip in CI                                                              |
| Independent check                                                                                                                          | The golden results came from a separate shapely calculation over the raw GeoJSON. Each case has `mustInclude` (exact) and `mayAlsoInclude` (generous): the app must return every exact match and nothing outside the generous set |
| Port parity                                                                                                                                | Node and Python engines gave identical matches, order and nearby lists over all 283 local boundaries                                                                                                                              |

## Changing a ruleset

1. Update the workbook, then save each changed sheet as CSV (UTF-8) over its `<name>_ruleset.csv`, or as a new one beside them. No code change: conditions travel with each request.
2. A new Consultee Type(s) or Logic wording needs an entry in `consulteeTypes` or `logic` in `config/rulesets/rulesets.yaml`; the app won't start until it has one, and `npm test` says which row.
3. Check each condition's category exists in the [reference data](./reference-data.md); the rulesets test fails on one that doesn't, unless it's listed in `categoriesAwaitingData`.
4. Regenerate the golden expectations from an independent calculation, not the app's own output.

## What screening needs from the data

Data processing is being redeveloped with new ids and a new schema. Repointing screening at new tables is contained to `intersector/queries.py` and the web app's `consultee-areas.ts` and `case-boundaries.ts`. The new data must provide:

| Need                                                    | Why                                                                            | Today                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| Consultee areas with a category, a name and a unique id | Conditions match on category; the id de-duplicates and fetches map geometry    | `consulteeCategory`, `consultee`, `id`                          |
| Categories matching the ruleset vocabulary              | A renamed category silently matches nothing                                    | 27 categories                                                   |
| Valid, correctly wound `geography` (SRID 4326)          | Invalid shapes fail the whole query; a backwards ring matches the whole globe  | `MakeValid()` and winding correction on import                  |
| A 10m simplified copy with a spatial index              | Every screening query runs on it, and the margins assume 10m                   | `geometrySimplified`, `consultee_area_geometry_simplified_sidx` |
| The original geometry                                   | Source of truth                                                                | `geometry`                                                      |
| Features split at a sensible scale                      | A national shape like merged Railways matches everywhere and slows every query | Railways excluded                                               |
| Case boundaries as valid `geography`                    | The site being screened                                                        | `case_boundary.geometry`                                        |

If ids change, `ruleset-golden-cases.json` needs regenerating: it's keyed by today's ids.
