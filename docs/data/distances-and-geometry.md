# Distances, buffers and simplification

How the service measures the distance between a project site and a consultee area, how it tests "within 10km", "intersects" and "borders", and what has been simplified or assumed along the way. It is one page to answer "how exactly is this calculated?". [Screening engine](./screening-engine.md) has the full run, and [Screening issues](./screening-issues.md) the open questions.

## In short

- All geometry is longitude and latitude on WGS84 (EPSG:4326), stored as SQL Server `geography`. Distances are in metres over the Earth's surface, not on a flat map.
- Screening compares **simplified** shapes. Every area and every site has a copy simplified to within **10m** of the original.
- To make up for that, every distance threshold is widened by **30m**, and "borders" means within **50m**. The policy is to include a borderline consultee rather than miss one.
- Parishes and local authorities are then checked again on their **original** boundaries, with no margin.
- Distances shown to users are between simplified shapes, so they can be about 20m out.
- The maps draw shapes simplified further still. They are for display and are never measured.

## Coordinates and storage

| Column                               | What it holds                                                              | Used for                                                                                |
| ------------------------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `consultee_area.geometry`            | The area as supplied, repaired with `MakeValid()` when loaded              | The final check on parishes and local authorities (see below). Nothing else measures it |
| `consultee_area.geometrySimplified`  | `geometry.Reduce(10).MakeValid()`: Douglas–Peucker, every point within 10m | Almost all screening, and the spatial index                                             |
| `consultee_area.representativePoint` | A point guaranteed to lie on the simplified area (`STPointOnSurface`)      | Rough distances on the Add a consultee page only                                        |
| `case_boundary.geometry`             | The project site as supplied, repaired with `MakeValid()`                  | The final check on parishes and local authorities                                       |
| `case_boundary.geometrySimplified`   | The site simplified to 10m, as above                                       | What the web app sends to be screened, and Nearby NSIP distances                        |

Both simplified columns are rebuilt on every load (`loadConsulteeAreas` in `packages/database/src/geospatial/consultee-areas.ts`, and `case-boundaries.ts`).

Before anything is stored:

- **Ring direction is corrected.** SQL Server `geography` needs outer rings anticlockwise and holes clockwise. A ring the wrong way round can be read as "the whole globe except this shape", which then matches every query. `geometryToWkt` in `wkt.ts` reverses any ring that needs it.
- **Coordinates must already be longitude and latitude.** The service does not reproject. CBOS converts a shapefile from British National Grid only when its ZIP includes a `.prj` file; a file without one is rejected (`assertLongitudeLatitude` in `apps/manage/src/app/cbos/cbos-boundaries.ts`). Reference data arrives as WGS84 GeoJSON.

## How a run measures

The Python function decides which queries to run. SQL Server does the geometry maths with `STDistance`, `STIntersects` and `BufferWithTolerance`. The SQL is in `apps/function-python/intersector/queries.py`, and the run in `screening.py`.

```mermaid
flowchart TD
    A[Site boundary, simplified to 10m] --> K{More than 1,000 points?}
    K -- No --> C[Screen the outline]
    K -- Yes --> L[Fill in the holes<br/>in its polygons]
    L --> B{Still more than 1,000 points?}
    B -- No --> C
    B -- Yes --> D[Screen a simpler covering outline,<br/>then re-measure from the real one]
    D -. cannot build a cover .-> E[Screen the bounding box + 1km]
    C --> F[Within X km: distance ≤ X + 30m]
    C --> G[Intersects: distance ≤ 30m]
    C --> H[Borders: within 50m of a host<br/>the site is within 30m of]
    D --> F
    D --> G
    D --> H
    E --> F
    E --> G
    E --> H
    G --> I[Parishes and local authorities:<br/>re-check on original boundaries, no margin]
    H --> I
    F --> J[Consultees, each with its nearest distance]
    I --> J
```

### 1. The site

The web app sends the site's 10m simplified copy. The function simplifies it to 10m again (no change for that copy) and then screens it one of four ways. `boundingBoxAbovePoints` in [`config/screening.yaml`](../../config/screening.yaml) sets the limit.

| Site                                                         | Screened as                                                                                               | Effect on results                                                                                                                                                                                                                 |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Up to 1,000 points after simplifying (most sites)            | The simplified outline                                                                                    | As described below                                                                                                                                                                                                                |
| More than 1,000 points, but not once its holes are filled in | The simplified outline, with the holes in its polygons filled in                                          | An area lying wholly inside a hole now counts as in the site, at distance 0. Parishes and local authorities are still checked against the original boundary, holes and all. Nothing is missed                                     |
| More than 1,000 points, even with its holes filled in        | A covering outline: the site grown by 500m and simplified at 250m (100-450 points), searched around first | Every consultee a condition could identify is measured again from the real outline, so condition results are unchanged. Nearby-only consultees keep the covering outline's distance, up to about 875m short, marked `approximate` |
| No covering outline can be built, or one is asked for        | The site's bounding box, grown by 1km                                                                     | Finds everything the outline would, and more                                                                                                                                                                                      |

Holes are land left out of the site, and on a detailed boundary they can be most of its points. EN0210007 (Weston Marsh to East Leicestershire) has 177 holes holding 1,755 of its 2,223 simplified points: filled in, it is 468 points and screened as its outline. Filling them only makes the site larger, so it can add a consultee but never miss one (`without_holes` in `queries.py`).

The 1km on the bounding box is there because a `geography` edge is a great circle, not a line of latitude. A box 100km wide bows about 250m off its corners' latitude at the middle, and could cut off a corner of the site.

### 2. "Within X km" (`Intersects application site buffer`)

1. **Find candidates.** Areas whose simplified shape touches the site's convex hull grown by X + 30m + 1m (`find_areas_near`). The hull has few points, so growing it is quick. It covers more than the site, so the candidates still have to be measured.
2. **Measure.** `STDistance` between the simplified site and each simplified area.
3. **Keep** each area with a distance of **X + 30m or less**.

One search out to the largest distance in [`config/nearby-consultees.yaml`](../../config/nearby-consultees.yaml) (20km by default) answers every condition of 20km or less at once. Wider conditions (35km) and Railways run their own query. Railways is left out of the shared search because its data is one national shape.

### 3. "Intersects the site" (`Intersects application site`)

The same as "within X km" with X = 0. So on simplified shapes, an area **within 30m of the site counts as intersecting it**.

### 4. "Borders" (`Borders host authority`)

1. **Hosts**: areas of the host category (for example the parish the site is in) that intersect the simplified site grown by 30m.
2. **Neighbours**: areas of the condition's categories whose simplified shape is within **50m** of a host's simplified shape, other than the host itself.

For a site screened as a bounding box, neighbours are found within 50m of the rectangle around all the hosts instead. That finds more.

### 5. Check parishes and local authorities on original boundaries

Steps 2-4 can make a parish or authority the site only comes within 30m of into a host, and then add everything bordering it. So for the bordering conditions' host categories (parishes, districts, unitaries and counties), the run checks again on `geometry`, not `geometrySimplified` (`_confirm_on_actual_boundaries` in `screening.py`):

- an area matched by a condition with no buffer is kept only if its original boundary **intersects** the site's original boundary, with no margin
- a host stays a host only if it does, and its neighbours are kept only if they are within 50m of a host that stays, on original boundaries too

This only ever removes matches. An area it removes stays on the map as a nearby consultee if it is within the nearby distance.

### 6. The distance recorded

Each consultee keeps its nearest distance: `STDistance` between the simplified site and the simplified area. A consultee only a bordering condition found is measured at the end of the run. Because each shape can be up to 10m from its original, **a recorded distance can be about 20m from the true one**. It appears in the report's Distance from site column (Energy and Transport) and in the map's details panel.

## Tolerances

Set in `apps/function-python/intersector/tolerances.py` unless stated.

| Setting                      | Value               | Why                                                                                                                                           |
| ---------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `SIMPLIFY_TOLERANCE_METRES`  | 10m                 | Speed. A 2,536-point site drops to 66 points. Must match `consultee-areas.ts` and the migration that built `geometrySimplified`               |
| `DISTANCE_MARGIN_METRES`     | 30m (2 × 10m + 10m) | Added to every distance threshold, including "intersects" (0 becomes 30m), so simplifying can only add a borderline consultee, never drop one |
| `BORDERING_TOLERANCE_METRES` | 50m                 | The simplification error, plus small gaps between boundaries from different sources: Sundon parish and Luton are 32m apart but border         |
| `COVER_TOLERANCE_METRES`     | 500m                | How much simpler the covering outline for a very detailed site is                                                                             |
| `BOUNDING_BOX_MARGIN_METRES` | 1km                 | How far a bounding box reaches past the site (`queries.py`)                                                                                   |
| `boundingBoxAbovePoints`     | 1,000 points        | When a site is too detailed to screen directly ([`config/screening.yaml`](../../config/screening.yaml))                                       |

Across all 282 case boundaries, no consultee was lost compared with an exact calculation, and about 2% more were included (a median of 1 per project). See [Screening engine: Tolerances](./screening-engine.md#tolerances).

## Other distances

| Where                            | How it is measured                                                                                                                                                                                                                                    | Accuracy                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Nearby NSIPs                     | `STDistance` between the two cases' simplified boundaries, each case by its newest shapefile, kept within `nsipRadiusKm` (35km) in [`config/nearby-consultees.yaml`](../../config/nearby-consultees.yaml) (`findNearbyCases` in `case-boundaries.ts`) | About 20m. **No 30m margin**, unlike every other threshold    |
| Add a consultee page suggestions | From the site to the area's `representativePoint` (its envelope centre if it has none), not its nearest edge (`APPROXIMATE_DISTANCE` in `consultee-areas.ts`)                                                                                         | Labelled approximate. Can be out by about the area's own size |

## What the maps draw

None of this is measured. It only has to look right at the zoom the map shows.

| Drawn                            | How                                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Consultee areas, NSIP boundaries | The simplified shape, simplified again by the larger of 25m and (√area ÷ 200). A 3,000km² county is drawn at about 270m (`getConsulteeAreaDisplayGeometries`, `getCaseBoundaryDisplayGeometries`) |
| The site                         | Whole up to 50,000 points; past that, its 10m simplified copy (`siteDisplayGeometry` in `apps/manage/src/app/maps/case-geojson.ts`)                                                               |
| Buffer rings around the site     | The site as screened, simplified at 25m, then grown by the condition's distance (`bufferGeometryForDisplay`). Within about 25m of the screening, and drawn **without** the 30m margin             |
| Points on the static map         | A small square, ±0.0005° (about 110m by 70m in England), so a bare point has something to draw (`static-map.ts`)                                                                                  |
| Coordinates                      | Rounded to 5 decimal places, about 1m                                                                                                                                                             |

## Assumptions and limits

1. **The source boundaries are already generalised**, at about 200m between points. The 10m simplification and the 30m margin are small next to the data's own error ([Screening issues](./screening-issues.md#questions-to-agree)).
2. **Reprojection happens upstream.** The service trusts that coordinates arrive in WGS84. How accurately CBOS or the reference data supplier converted from British National Grid is outside its control.
3. **Within 30m counts as intersecting**, except for parishes and local authorities, which are checked exactly.
4. **Within 50m counts as bordering**, on simplified shapes and then on original boundaries.
5. **Recorded distances are approximate**: about 20m normally, and up to about 875m short for nearby-only consultees around a very detailed site.
6. **`MakeValid()` repairs geometry silently** when it is loaded, which can change an invalid shape slightly, for example a self-intersecting ring.
7. **A bounding-box screen finds extra consultees.** It is used only when a site is too detailed and no covering outline can be built, and the run records `siteScreenedAs: boundingBox`.
8. **Nearby NSIPs have no margin**, so a case at almost exactly 35km could be left out.

The margins (30m and 50m) are still to be agreed with the service team. See [Screening issues: Questions to agree](./screening-issues.md#questions-to-agree).

## Where it is in the code

| File                                                                                                                           | What                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `apps/function-python/intersector/tolerances.py`                                                                               | The tolerances and margins, and why                                          |
| `apps/function-python/intersector/queries.py`                                                                                  | Every screening query: simplify, grow, measure, intersect, border, re-check  |
| `apps/function-python/intersector/screening.py`                                                                                | How a run combines them                                                      |
| `packages/database/src/geospatial/consultee-areas.ts`                                                                          | Loading areas, `geometrySimplified`, `representativePoint`, display geometry |
| `packages/database/src/geospatial/case-boundaries.ts`                                                                          | Loading sites, Nearby NSIP distances                                         |
| `packages/database/src/geospatial/wkt.ts`                                                                                      | GeoJSON to WKT, ring direction                                               |
| `apps/manage/src/app/views/consultees/site-buffers.ts`                                                                         | The buffer rings the maps draw                                               |
| [`config/screening.yaml`](../../config/screening.yaml), [`config/nearby-consultees.yaml`](../../config/nearby-consultees.yaml) | The point limit, nearby distances and the Nearby NSIP distance               |
