"""The SQL screening runs against the consultee areas - `db.table`: the dataset in use, the
`consultee_area` synonym, or a quarter's table (see database.dataset_table).

The geometry maths runs inside SQL Server (`geography` STDistance / STIntersects /
BufferWithTolerance) against the spatial index on `geometrySimplified`; these functions only build
the queries and map the rows. Nothing here is user input except values passed as `%s` parameters -
column lists and filters are developer-controlled text.
"""

import math
import re
from collections.abc import Iterable

from intersector.database import Database
from intersector.models import AreaMatch, ConsulteeArea
from intersector.tolerances import (
    BORDERING_TOLERANCE_METRES,
    COVER_TOLERANCE_METRES,
    DISTANCE_MARGIN_METRES,
    SIMPLIFY_TOLERANCE_METRES,
)

# SQL Server caps a statement at 2,100 parameters
ID_LOOKUP_BATCH_SIZE = 1000


def _as_text(column: str) -> str:
    """A UNIQUEIDENTIFIER as lowercase text - how the manage app's own (Prisma) queries see ids. The
    app matches these against its display-geometry lookups and `exclude=` URLs."""
    return f"LOWER(CAST({column} AS NVARCHAR(36)))"


ID = _as_text("id")

# what the manage app lists a consultee by - not its geometry (the app draws from its own display
# geometry) or its metadata (the report reads each consultee's row)
AREA_COLUMNS = f"""
    {ID} AS id, sourceId, consulteeCategory, consulteeGroup, consulteeSubcategory,
    consulteeSubcategoryDescription, consultee, region
"""

# Forces the spatial index. Found when this ran in Node: with Prisma's parameterised SQL and a
# category filter, SQL Server sometimes read every row of the category nationally instead (~180x
# slower). pymssql inlines values, which tends to pick the right plan anyway - the hint stays so a
# driver change can't quietly undo it.
USE_SPATIAL_INDEX = "WITH (INDEX(consultee_area_geometry_simplified_sidx))"


def _placeholders(values: Iterable) -> str:
    return ", ".join("%s" for _ in values)


def _geography(placeholder: str = "%s") -> str:
    return f"geography::STGeomFromText({placeholder}, 4326)"


def _area_from_row(row: dict) -> ConsulteeArea:
    return ConsulteeArea(
        id=row["id"],
        properties={
            "sourceId": row["sourceId"],
            "consulteeCategory": row["consulteeCategory"],
            "consulteeGroup": row["consulteeGroup"],
            "consulteeSubcategory": row["consulteeSubcategory"],
            "consulteeSubcategoryDescription": row["consulteeSubcategoryDescription"],
            "consultee": row["consultee"],
            "region": row["region"],
        },
    )


def table_exists(db: Database, table: str) -> bool:
    """Whether the consultee area table `table` exists."""
    [row] = db.query("SELECT OBJECT_ID(%s, 'U') AS id", (f"dbo.{table}",))
    return row["id"] is not None


def simplified_site_and_cover(db: Database, wkt: str, above_points: int | None) -> tuple[str, str | None]:
    """`wkt` simplified the way `geometrySimplified` is, and a covering outline for it (see below),
    in one round trip: the site query a run starts with. Detailed site boundaries were most of a
    run's time (one 0.3km² site had 2,536 points); a covering outline is what makes measuring
    distances from one affordable. But buffering a mid-sized site whose cover goes unused can cost
    more than the round trip it saves, so the CASE builds it only when the simplified site has
    more than `above_points` points - None asks for none, `> NULL` being neither true nor false.

    Made valid before it's simplified, not only after: Reduce refuses an invalid shape outright
    (error 24144). A site with its holes filled in (without_holes) is invalid when a hole held an
    island of the site - the island then overlaps the filled-in polygon - as 9 of 278 real
    boundaries did, Lower Thames Crossing and Heathrow West among them. MakeValid merges the two,
    which is what filling the hole means, and leaves a valid shape as it is."""
    [row] = db.query(
        f"""
        DECLARE @site geography = {_geography()}.MakeValid().Reduce(%s).MakeValid();
        SELECT @site.STAsText() AS site,
            cover.geometry.STAsText() AS cover,
            cover.geometry.STContains(@site) AS covers
        FROM (
            SELECT CASE WHEN @site.STNumPoints() > %s
                THEN @site.BufferWithTolerance(%s, %s, 0).Reduce(%s).MakeValid()
            END AS geometry
        ) AS cover
        """,
        (
            wkt,
            SIMPLIFY_TOLERANCE_METRES,
            above_points,
            COVER_TOLERANCE_METRES,
            COVER_TOLERANCE_METRES / 4,
            COVER_TOLERANCE_METRES / 2,
        ),
    )
    return row["site"], row["cover"] if row["covers"] else None


_NUMBER = re.compile(r"-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?")

# a degree of latitude, in metres - near enough everywhere for growing a box
METRES_PER_DEGREE = 111_320

BOUNDING_BOX_MARGIN_METRES = 1_000
"""How far a site's bounding box reaches past it. A geography's edges are great circles, not lines of
latitude: a box 100km wide bows ~250m off its corners' latitude at its middle, so without a margin
it could cut a corner of the site off."""


def point_count(wkt: str) -> int:
    """How many points a WKT shape has - each an x y pair."""
    return len(_NUMBER.findall(wkt)) // 2


# a polygon's rings, an outer one then holes: rings hold no parentheses, so this finds each polygon
# with at least one hole and keeps its first (outer) ring
_POLYGON_WITH_HOLES = re.compile(r"\((\([^()]*\))(?:\s*,\s*\([^()]*\))+\)")


def _collection_members(body: str) -> list[str]:
    """A GEOMETRYCOLLECTION's members, split at the commas between them - not those inside one."""
    members: list[str] = []
    depth = start = 0
    for index, char in enumerate(body):
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
        elif char == "," and depth == 0:
            members.append(body[start:index].strip())
            start = index + 1
    members.append(body[start:].strip())
    return members


def without_holes(wkt: str) -> str:
    """`wkt` with the holes in its polygons filled in: each polygon keeps only its outer ring. Holes
    are land left out of the site, but each adds points to measure against: EN0210007's corridor
    has 177, most of its points. Filling them only makes the site larger, so it can only add a
    consultee lying wholly in a hole, never miss one.

    A GEOMETRYCOLLECTION has each member filled in on its own. Simplifying a multipolygon with
    holes often makes one - collapsed holes become points - and the regex alone would take a
    MULTILINESTRING member's lines for holes. Anything else - a point, a line - has no holes and is
    returned as it came."""
    kind = wkt.split("(", 1)[0].strip().upper()
    if kind == "GEOMETRYCOLLECTION":
        start, end = wkt.index("(") + 1, wkt.rindex(")")
        return wkt[:start] + ", ".join(map(without_holes, _collection_members(wkt[start:end]))) + wkt[end:]
    if kind not in ("POLYGON", "MULTIPOLYGON"):
        return wkt
    return _POLYGON_WITH_HOLES.sub(r"(\1)", wkt)


def bounding_box(wkt: str, margin_metres: float = BOUNDING_BOX_MARGIN_METRES) -> str:
    """The rectangle of longitude and latitude around `wkt`, grown by `margin_metres`, as
    a polygon - anticlockwise, as SQL Server's geography needs its outer rings. Screening against it
    rather than the site's outline is fast whatever the site's detail, but finds every area near the
    rectangle - for a long, diagonal site, many that aren't near the site itself."""
    numbers = [float(number) for number in _NUMBER.findall(wkt)]
    longitudes, latitudes = numbers[0::2], numbers[1::2]
    south, north = min(latitudes), max(latitudes)
    latitude_margin = margin_metres / METRES_PER_DEGREE
    widest = max(abs(south), abs(north)) + latitude_margin
    longitude_margin = margin_metres / (METRES_PER_DEGREE * math.cos(math.radians(min(widest, 89))))
    west, east = min(longitudes) - longitude_margin, max(longitudes) + longitude_margin
    south, north = south - latitude_margin, north + latitude_margin
    return f"POLYGON(({west} {south}, {east} {south}, {east} {north}, {west} {north}, {west} {south}))"


GROW_TOLERANCE_METRES = 1
"""How far a grown shape's edge may be from the exact one - see grow."""


def grow(db: Database, wkt: str, metres: float) -> str:
    """`wkt` grown outwards by `metres` (to within GROW_TOLERANCE_METRES). "Within n metres of X"
    then becomes "intersects X grown by n" - far cheaper against detailed shapes, because an
    intersects test can stop at the first point of contact where a distance calculation can't."""
    [row] = db.query(
        f"SELECT {_geography()}.BufferWithTolerance(%s, {GROW_TOLERANCE_METRES}, 0).STAsText() AS wkt",
        (wkt, metres),
    )
    return row["wkt"]


def find_areas_near(
    db: Database,
    wkt: str,
    radius_metres: float,
    categories: Iterable[str] = (),
    excluded_categories: Iterable[str] = (),
) -> list[AreaMatch]:
    """Areas within `radius_metres` (+ DISTANCE_MARGIN_METRES) of `wkt`, nearest first, optionally
    limited to `categories` or leaving out `excluded_categories`.

    Found by intersecting somewhere that covers the radius, then measured - only those - and any
    past the radius dropped. The covering shape is the site's convex hull grown by the radius (and
    the growing's tolerance, so it can't fall short): the hull has a handful of points, so it's
    quick to grow - but it covers more than the site does, so what it finds must be measured.
    Simplifying the site to grow it instead is quicker still, but can drop a small part of it
    altogether: that lost 36 of an airport's 273 consultees. It's computed inside the query - a
    parameter-derived shape is constant to the planner and still seeks the index - saving the
    round trip fetching it used to take, once per call.

    Filtering on the distance itself measures every area the spatial index can't rule out: for a
    detailed site among detailed areas, that took 2-5 times as long (a 0.8km² site's 20km search:
    3.9s, against 0.8s)."""
    categories = list(categories)
    excluded_categories = list(excluded_categories)
    category_filter = f"AND consulteeCategory IN ({_placeholders(categories)})" if categories else ""
    # NULL-safe: a plain NOT IN would also drop rows with no category at all
    excluded_filter = (
        f"AND (consulteeCategory IS NULL OR consulteeCategory NOT IN ({_placeholders(excluded_categories)}))"
        if excluded_categories
        else ""
    )
    limit = radius_metres + DISTANCE_MARGIN_METRES
    rows = db.query(
        f"""
        SELECT {AREA_COLUMNS}, geometrySimplified.STDistance({_geography()}) AS distanceMetres
        FROM {db.table} {USE_SPATIAL_INDEX}
        WHERE geometrySimplified.STIntersects(
            {_geography()}.STConvexHull().BufferWithTolerance(%s, {GROW_TOLERANCE_METRES}, 0)
        ) = 1
            {category_filter}
            {excluded_filter}
        ORDER BY distanceMetres
        """,
        (wkt, wkt, limit + GROW_TOLERANCE_METRES, *categories, *excluded_categories),
    )
    return [AreaMatch(_area_from_row(row), row["distanceMetres"]) for row in rows if row["distanceMetres"] <= limit]


def find_areas_bordering(
    db: Database,
    site_within_margin: str,
    host_category: str,
    categories: Iterable[str],
) -> tuple[list[str], list[ConsulteeArea]]:
    """The `host_category` areas that intersect the site (already grown by the distance margin),
    by id, and the areas of `categories` within BORDERING_TOLERANCE_METRES of any of them.
    Unmeasured - see AreaMatch.

    Two round trips, not one: comparing two geometry columns can't use the spatial index (it needs
    a constant on one side) and degrades to a near full-table scan - a real 15s+ timeout. Fetching
    the hosts first, then querying with each one's geometry as a parameter, keeps both queries on
    the indexed `STIntersects(column, constant)` path.
    """
    categories = list(categories)
    if not categories:
        return [], []

    # each host comes back already grown by the bordering tolerance - Somerset's neighbours by
    # distance took ~930ms, by intersects with it grown ~220ms
    hosts = db.query(
        f"""
        SELECT {ID} AS id, geometrySimplified.BufferWithTolerance(%s, 1, 0).STAsText() AS grownWkt
        FROM {db.table} {USE_SPATIAL_INDEX}
        WHERE consulteeCategory = %s
            AND geometrySimplified.STIntersects({_geography()}) = 1
        """,
        (BORDERING_TOLERANCE_METRES, host_category, site_within_margin),
    )

    neighbours: dict[str, ConsulteeArea] = {}
    for host in hosts:
        rows = db.query(
            f"""
            SELECT {AREA_COLUMNS}
            FROM {db.table} {USE_SPATIAL_INDEX}
            WHERE consulteeCategory IN ({_placeholders(categories)})
                AND id <> CAST(%s AS UNIQUEIDENTIFIER)
                AND geometrySimplified.STIntersects({_geography()}) = 1
            """,
            (*categories, host["id"], host["grownWkt"]),
        )
        for row in rows:
            neighbours[row["id"]] = _area_from_row(row)
    return [host["id"] for host in hosts], list(neighbours.values())


def find_areas_bordering_box(
    db: Database,
    box_within_margin: str,
    host_category: str,
    categories: Iterable[str],
) -> tuple[list[str], list[ConsulteeArea]]:
    """For a site screened against its bounding box: the `host_category` areas that intersect the
    box (already grown by the distance margin), by id, and the areas of `categories` within
    BORDERING_TOLERANCE_METRES of the rectangle around them all. Unmeasured - see AreaMatch.

    A box can hold hundreds of hosts - find_areas_bordering's query per host took 778 queries for
    the most detailed real site - so this takes two: each host's bounding circle (no outlines read),
    then one query for the rectangle around them all. Every area bordering a host touches it, so
    it's in that rectangle: this finds everything find_areas_bordering would, and the hosts and
    their other neighbours besides."""
    categories = list(categories)
    if not categories:
        return [], []
    hosts = db.query(
        f"""
        SELECT {ID} AS id,
            geometrySimplified.EnvelopeCenter().Lat AS latitude,
            geometrySimplified.EnvelopeCenter().Long AS longitude,
            geometrySimplified.EnvelopeAngle() AS angle
        FROM {db.table} {USE_SPATIAL_INDEX}
        WHERE consulteeCategory = %s
            AND geometrySimplified.STIntersects({_geography()}) = 1
        """,
        (host_category, box_within_margin),
    )
    if not hosts:
        return [], []
    # each host's bounding circle as a rectangle of longitude and latitude: its angle north and
    # south, and wider east and west - by the narrowest a degree of longitude is across them all
    south = min(host["latitude"] - host["angle"] for host in hosts)
    north = max(host["latitude"] + host["angle"] for host in hosts)
    widest = min(max(abs(south), abs(north)), 89)
    reach = max(host["angle"] for host in hosts) / math.cos(math.radians(widest))
    west = min(host["longitude"] for host in hosts) - reach
    east = max(host["longitude"] for host in hosts) + reach
    hosts_box = bounding_box(f"LINESTRING ({west} {south}, {east} {north})", BORDERING_TOLERANCE_METRES)
    rows = db.query(
        f"""
        SELECT {AREA_COLUMNS}
        FROM {db.table} {USE_SPATIAL_INDEX}
        WHERE consulteeCategory IN ({_placeholders(categories)})
            AND geometrySimplified.STIntersects({_geography()}) = 1
        """,
        (*categories, hosts_box),
    )
    return [host["id"] for host in hosts], [_area_from_row(row) for row in rows]


def areas_intersecting_case_boundary(db: Database, case_boundary_id: str, ids: Iterable[str]) -> set[str] | None:
    """Of `ids`, the areas whose actual boundary (`geometry`, not `geometrySimplified`) intersects
    case boundary `case_boundary_id`'s actual boundary - with no distance margin, since neither
    shape is simplified. None when there's no such case boundary, so a caller can tell "none
    intersect" from "nothing to check against".

    By id rather than through the spatial index: tessellating a detailed site's actual boundary
    for the index is what's slow (11.8s for a 111,931-point site), and the first pass has already
    narrowed the candidates to a few dozen (1.9s for that site's 100)."""
    [found] = db.query(
        "SELECT COUNT(*) AS n FROM case_boundary WHERE id = TRY_CAST(%s AS UNIQUEIDENTIFIER)",
        (case_boundary_id,),
    )
    if not found["n"]:
        return None
    ids = list(ids)
    confirmed: set[str] = set()
    for start in range(0, len(ids), ID_LOOKUP_BATCH_SIZE):
        batch = ids[start : start + ID_LOOKUP_BATCH_SIZE]
        rows = db.query(
            f"""
            DECLARE @site geography = (SELECT geometry FROM case_boundary WHERE id = CAST(%s AS UNIQUEIDENTIFIER));
            SELECT {ID} AS id FROM {db.table}
            WHERE id IN ({_placeholders(batch)}) AND geometry.STIntersects(@site) = 1
            """,
            (case_boundary_id, *batch),
        )
        confirmed.update(row["id"] for row in rows)
    return confirmed


def areas_bordering_on_actual_boundaries(db: Database, host_ids: Iterable[str], ids: Iterable[str]) -> set[str]:
    """Of `ids`, the areas whose actual boundary is within BORDERING_TOLERANCE_METRES of the actual
    boundary of one of `host_ids` other than itself - find_areas_bordering's test without the
    simplification. Both sides are already short lists of ids, so comparing the columns directly
    is cheap here: it's only against the whole table that it can't use the index."""
    host_ids = list(host_ids)
    ids = list(ids)
    if not host_ids or not ids:
        return set()
    # each batch carries hosts and candidates together under SQL Server's 2,100-parameter cap
    half = ID_LOOKUP_BATCH_SIZE // 2
    confirmed: set[str] = set()
    for host_start in range(0, len(host_ids), half):
        hosts = host_ids[host_start : host_start + half]
        for start in range(0, len(ids), half):
            batch = ids[start : start + half]
            # the grown hosts in a table variable, not a CTE: SQL Server doesn't keep a CTE's
            # result, so it grew each host again for every candidate (11.7s, 56 parishes by 140)
            rows = db.query(
                f"""
                SET NOCOUNT ON;
                DECLARE @host TABLE (id UNIQUEIDENTIFIER PRIMARY KEY, grown geography NOT NULL);
                INSERT @host SELECT id, geometry.BufferWithTolerance(%s, 1, 0)
                FROM {db.table} WHERE id IN ({_placeholders(hosts)});
                SELECT DISTINCT {_as_text("neighbour.id")} AS id
                FROM {db.table} AS neighbour
                JOIN @host AS host ON host.id <> neighbour.id AND neighbour.geometry.STIntersects(host.grown) = 1
                WHERE neighbour.id IN ({_placeholders(batch)})
                """,
                (BORDERING_TOLERANCE_METRES, *hosts, *batch),
            )
            confirmed.update(row["id"] for row in rows)
    return confirmed


def _select_by_id(db: Database, columns: str, ids: list[str], params_before: tuple = ()) -> list[dict]:
    rows: list[dict] = []
    for start in range(0, len(ids), ID_LOOKUP_BATCH_SIZE):
        batch = ids[start : start + ID_LOOKUP_BATCH_SIZE]
        rows.extend(
            db.query(
                f"SELECT {columns} FROM {db.table} WHERE id IN ({_placeholders(batch)})",
                (*params_before, *batch),
            )
        )
    return rows


def measure_distances(db: Database, wkt: str, ids: list[str]) -> dict[str, float]:
    """Each area's distance from `wkt` (between simplified shapes), by id. Unknown ids are absent."""
    rows = _select_by_id(
        db, f"{ID} AS id, geometrySimplified.STDistance({_geography()}) AS distanceMetres", ids, (wkt,)
    )
    return {row["id"]: row["distanceMetres"] for row in rows}
