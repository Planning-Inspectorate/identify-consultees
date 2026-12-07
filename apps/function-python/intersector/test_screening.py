import json
import uuid
from pathlib import Path

import pymssql
import pytest

from intersector import queries
from intersector.database import (
    RunTimedOut,
    UnknownDataset,
    dataset_table,
    is_deadlock_error,
    open_database,
    with_deadlock_retry,
)
from intersector.models import (
    AreaMatch,
    ConditionReason,
    Consultee,
    ConsulteeArea,
    NearbyReason,
    RuleCondition,
)
from intersector.queries import bounding_box, point_count
from intersector.screening import (
    _confirm_on_actual_boundaries,
    _find_areas_near,
    _measure_unmeasured,
    _nearest_first,
    answerable_from_nearby,
    meets_intersection_condition,
    nearby_radius_for,
)
from intersector.screening import (
    run_ruleset as screen,
)
from intersector.tolerances import DISTANCE_MARGIN_METRES


def run_ruleset(*args, **kwargs) -> list[Consultee]:
    """The consultees a run found - what most of these tests look at."""
    return screen(*args, **kwargs).consultees

# distinct from the Node suite's fixture ids (packages/database/src/geospatial/*.test.ts), so the two
# suites can run against the same database at once without deleting each other's rows
TEST_AREA_ID = "b1111111-1111-1111-1111-111111111111"
SECOND_AREA_ID = "b2222222-2222-2222-2222-222222222222"
HOST_AREA_ID = "b3333333-3333-3333-3333-333333333333"
NEIGHBOUR_AREA_ID = "b4444444-4444-4444-4444-444444444444"
FIXTURE_IDS = [TEST_AREA_ID, SECOND_AREA_ID, HOST_AREA_ID, NEIGHBOUR_AREA_ID]
CASE_BOUNDARY_ID = "b5555555-5555-5555-5555-555555555555"

# 1 degree of longitude along the equator
METRES_PER_DEGREE = 111_319.49

SAMPLE_BOUNDARIES = Path(__file__).parent.parent / "setup_database" / "sample_data" / "sample_application_boundaries.geojson"


def _match(area_id: str, distance: float, category: str | None = "Hospitals operated by NHS trusts and NHS foundation trusts (England)") -> AreaMatch:
    return AreaMatch(ConsulteeArea(area_id, {"consulteeCategory": category}), distance)


def _rule(**overrides) -> RuleCondition:
    return RuleCondition(**{"id": "rule", "logic_type": "intersection", "categories": ("Hospitals operated by NHS trusts and NHS foundation trusts (England)",), **overrides})


def _square(west: float, east: float) -> str:
    return f"POLYGON(({west} 0, {east} 0, {east} 1, {west} 1, {west} 0))"


def _point_at(metres_east: float) -> str:
    return f"POINT({metres_east / METRES_PER_DEGREE} 0)"


# --- pure logic --------------------------------------------------------------------------------


def test_is_deadlock_error_recognises_sql_server_deadlocks_only():
    assert is_deadlock_error(pymssql.OperationalError("Transaction was deadlocked on lock resources"))
    assert is_deadlock_error(Exception("DEADLOCK detected"))
    assert not is_deadlock_error(Exception("Timeout: Request failed to complete in 15000ms"))


def test_with_deadlock_retry_retries_a_deadlock_until_it_succeeds():
    attempts = []

    def fn():
        attempts.append(1)
        if len(attempts) < 3:
            raise pymssql.OperationalError("deadlocked on lock resources")
        return "ok"

    assert with_deadlock_retry(fn) == "ok"
    assert len(attempts) == 3


def test_with_deadlock_retry_gives_up_after_the_retry_limit():
    def fn():
        raise pymssql.OperationalError("deadlocked on lock resources")

    with pytest.raises(pymssql.OperationalError, match="deadlocked"):
        with_deadlock_retry(fn, retries=2)


def test_with_deadlock_retry_does_not_retry_a_timeout_or_other_error():
    # re-running a slow spatial query just repeats the whole wait
    attempts = []

    def fn():
        attempts.append(1)
        raise pymssql.OperationalError("Timeout: Request failed to complete in 15000ms")

    with pytest.raises(pymssql.OperationalError):
        with_deadlock_retry(fn)
    assert len(attempts) == 1


def test_intersection_rules_within_the_nearby_radius_are_answered_from_the_nearby_search():
    assert answerable_from_nearby(_rule(buffer_metres=10_000), 20_000)
    # needs a wider radius than the shared fetch covers
    assert not answerable_from_nearby(_rule(buffer_metres=30_000), 20_000)
    # bordering is a different query shape
    assert not answerable_from_nearby(_rule(logic_type="bordering", host_category="Parish, town and community councils"), 20_000)
    # Railways is left out of the shared fetch, and "every category" implicitly includes it
    assert not answerable_from_nearby(_rule(categories=("Railways",)), 20_000)
    assert not answerable_from_nearby(_rule(categories=()), 20_000)


def test_meets_intersection_condition_mirrors_the_sql_category_and_widened_distance_filter():
    rule = _rule(buffer_metres=1_000)
    assert meets_intersection_condition(_match("a", 1_000 + DISTANCE_MARGIN_METRES), rule)
    assert not meets_intersection_condition(_match("a", 1_000 + DISTANCE_MARGIN_METRES + 1), rule)
    assert not meets_intersection_condition(_match("a", 0, category="Police and crime commissioners"), rule)
    assert not meets_intersection_condition(_match("a", 0, category=None), rule)
    # no categories means every category
    assert meets_intersection_condition(_match("a", 0, category=None), _rule(categories=()))


def test_consultees_sort_nearest_first_then_by_id():
    consultees = [Consultee(ConsulteeArea(area_id, {}), distance) for area_id, distance in [("c", 5), ("b", 0), ("a", 0)]]
    assert [consultee.area.id for consultee in sorted(consultees, key=_nearest_first)] == ["a", "b", "c"]


def test_recording_matches_keeps_the_nearest_measured_distance_and_each_reason_once():
    consultee = Consultee(ConsulteeArea("a", {}), None)
    consultee.record(AreaMatch(ConsulteeArea("a", {}), None), ConditionReason("bordering"))
    assert consultee.distance_metres is None

    consultee.record(AreaMatch(ConsulteeArea("a", {}), 900), ConditionReason("hospital"))
    consultee.record(AreaMatch(ConsulteeArea("a", {}), 400), NearbyReason(20_000))
    consultee.record(AreaMatch(ConsulteeArea("a", {}), 700), NearbyReason(20_000))

    assert consultee.distance_metres == 400
    assert consultee.reasons == [ConditionReason("bordering"), ConditionReason("hospital"), NearbyReason(20_000)]


# --- against the database ----------------------------------------------------------------------


@pytest.fixture
def areas(connection_params):
    """Insert consultee areas for one test, the same way the app's loader does (geometry made valid,
    and a 10m-simplified copy for the ruleset checks), and remove them afterwards."""
    connection = pymssql.connect(
        server=connection_params.server,
        port=connection_params.port,
        database=connection_params.database,
        user=connection_params.user,
        password=connection_params.password,
        autocommit=True,
    )

    def cleanup():
        with connection.cursor() as cursor:
            cursor.execute(
                f"DELETE FROM consultee_area WHERE id IN ({', '.join('%s' for _ in FIXTURE_IDS)})",
                tuple(FIXTURE_IDS),
            )

    def insert(*rows: tuple[str, str, str, str]):
        with connection.cursor() as cursor:
            for area_id, wkt, category, consultee in rows:
                cursor.execute(
                    """
                    INSERT INTO consultee_area (id, geometryType, geometry, geometrySimplified, consulteeCategory,
                        consultee, metadata)
                    SELECT %s, %s, g.geometry, g.geometry.Reduce(10).MakeValid(), %s, %s, '{}'
                    FROM (SELECT geography::STGeomFromText(%s, 4326).MakeValid() AS geometry) AS g
                    """,
                    (area_id, wkt.split("(", 1)[0].title(), category, consultee, wkt),
                )

    cleanup()
    try:
        yield insert
    finally:
        cleanup()
        connection.close()


def _ids(consultees: list[Consultee]) -> list[str]:
    return [consultee.area.id for consultee in consultees]


def _matched(consultees: list[Consultee]) -> list[Consultee]:
    """The consultees at least one condition matched."""
    return [consultee for consultee in consultees if any(isinstance(r, ConditionReason) for r in consultee.reasons)]


def _nearby(consultees: list[Consultee]) -> list[Consultee]:
    """The consultees the general nearby search found."""
    return [consultee for consultee in consultees if any(isinstance(r, NearbyReason) for r in consultee.reasons)]


def test_only_matches_areas_in_a_conditions_categories_within_its_buffer(connection_params, areas):
    areas((TEST_AREA_ID, "POINT(0 0)", "Railways", "Test Railway"))
    railway = [_rule(categories=("Railways",), buffer_metres=10_000)]

    assert TEST_AREA_ID in _ids(_matched(run_ruleset(connection_params, "POINT(0.001 0.001)", railway, 20_000)))
    hospital = [_rule(categories=("Hospitals operated by NHS trusts and NHS foundation trusts (England)",), buffer_metres=10_000)]
    assert TEST_AREA_ID not in _ids(_matched(run_ruleset(connection_params, "POINT(0.001 0.001)", hospital, 20_000)))
    assert TEST_AREA_ID not in _ids(_matched(run_ruleset(connection_params, "POINT(10 10)", railway, 20_000)))


def test_combines_every_conditions_matches_deduplicated_without_geometry_or_metadata(connection_params, areas):
    areas(
        (TEST_AREA_ID, "POINT(0 0)", "Railways", "Test Railway"),
        (SECOND_AREA_ID, "POINT(0 0)", "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Test Hospital"),
    )
    rules = [
        _rule(id="railway", categories=("Railways",), buffer_metres=10_000),
        _rule(id="hospital", categories=("Hospitals operated by NHS trusts and NHS foundation trusts (England)",), buffer_metres=10_000),
        _rule(id="railway-again", categories=("Railways",), buffer_metres=20_000),
    ]

    matches = _matched(run_ruleset(connection_params, "POINT(0.001 0.001)", rules, 20_000))

    assert sorted(_ids(matches)) == sorted([TEST_AREA_ID, SECOND_AREA_ID])
    # what the manage app lists a consultee by - its geometry and metadata come from its own queries
    assert set(matches[0].area.properties) == {
        "sourceId",
        "consulteeCategory",
        "consulteeGroup",
        "consulteeSubcategory",
        "consulteeSubcategoryDescription",
        "consultee",
        "region",
    }


def test_orders_matches_tied_at_the_same_distance_by_id(connection_params, areas):
    areas(
        (SECOND_AREA_ID, "POINT(0 0)", "Railways", "Test Railway 2"),
        (TEST_AREA_ID, "POINT(0 0)", "Railways", "Test Railway"),
    )
    rules = [_rule(categories=("Railways",), buffer_metres=0)]

    orderings = {tuple(_ids(_matched(run_ruleset(connection_params, "POINT(0 0)", rules, 20_000)))) for _ in range(3)}

    assert orderings == {(TEST_AREA_ID, SECOND_AREA_ID)}


def test_finds_an_area_bordering_the_host_but_not_the_host_itself(connection_params, areas):
    areas(
        (HOST_AREA_ID, _square(0, 1), "Parish, town and community councils", "Host Parish"),
        (NEIGHBOUR_AREA_ID, _square(1, 2), "Parish, town and community councils", "Neighbour Parish"),
    )
    rules = [_rule(logic_type="bordering", categories=("Parish, town and community councils",), host_category="Parish, town and community councils")]

    matches = _matched(run_ruleset(connection_params, "POINT(0.5 0.5)", rules, 20_000))

    assert HOST_AREA_ID not in _ids(matches)
    [neighbour] = [match for match in matches if match.area.id == NEIGHBOUR_AREA_ID]
    # its real distance from the site (half a degree of longitude, ~55.6km) - a neighbour of the
    # host isn't necessarily anywhere near the site itself
    assert 55_000 < neighbour.distance_metres < 56_000


def test_counts_a_small_gap_in_the_data_as_bordering_but_not_a_clear_one(connection_params, areas):
    areas(
        (HOST_AREA_ID, _square(0, 1), "Parish, town and community councils", "Host Parish"),
        # a real neighbour whose boundary, from a different source, stops 30m short
        (NEIGHBOUR_AREA_ID, _square(1 + 30 / METRES_PER_DEGREE, 2), "Parish, town and community councils", "Neighbour Across A Gap"),
        (TEST_AREA_ID, _square(-1, -300 / METRES_PER_DEGREE), "Parish, town and community councils", "Not A Neighbour"),
    )
    rules = [_rule(logic_type="bordering", categories=("Parish, town and community councils",), host_category="Parish, town and community councils")]

    ids = _ids(_matched(run_ruleset(connection_params, "POINT(0.5 0.5)", rules, 20_000)))

    assert NEIGHBOUR_AREA_ID in ids
    assert TEST_AREA_ID not in ids


@pytest.fixture
def case_boundary(connection_params):
    """Insert the test's site as a case_boundary row, as the manage app's import does (made valid,
    with a 10m-simplified copy), and remove it afterwards. Returns the row's id."""
    connection = pymssql.connect(
        server=connection_params.server,
        port=connection_params.port,
        database=connection_params.database,
        user=connection_params.user,
        password=connection_params.password,
        autocommit=True,
    )

    def cleanup():
        with connection.cursor() as cursor:
            cursor.execute("DELETE FROM case_boundary WHERE id = %s", (CASE_BOUNDARY_ID,))

    def insert(wkt: str) -> str:
        with connection.cursor() as cursor:
            cursor.execute(
                """
                INSERT INTO case_boundary (id, geometry, geometrySimplified, geometryType, caseReference, caseName)
                SELECT %s, g.geometry, g.geometry.Reduce(10).MakeValid(), 'Polygon', 'TEST-PY-HOSTS', 'Test site'
                FROM (SELECT geography::STGeomFromText(%s, 4326).MakeValid() AS geometry) AS g
                """,
                (CASE_BOUNDARY_ID, wkt),
            )
        return CASE_BOUNDARY_ID

    cleanup()
    try:
        yield insert
    finally:
        cleanup()
        connection.close()


PARISH = "Parish, town and community councils"
HOSPITAL = "Hospitals operated by NHS trusts and NHS foundation trusts (England)"
ADMIN_RULES = [
    _rule(id="host", categories=(PARISH,)),
    _rule(id="bordering", logic_type="bordering", categories=(PARISH,), host_category=PARISH),
    _rule(id="hospital", categories=(HOSPITAL,)),
]


def _site_reaching_east_to(metres_past_1_degree: float) -> str:
    """A small site in the host parish (0-1 degrees east) whose east edge stops short of, or
    crosses into, the parish east of it by `metres_past_1_degree`."""
    east = 1 + metres_past_1_degree / METRES_PER_DEGREE
    return f"POLYGON((0.9 0.4, {east} 0.4, {east} 0.5, 0.9 0.5, 0.9 0.4))"


def _three_parishes_and_a_hospital(areas):
    areas(
        (HOST_AREA_ID, _square(0, 1), PARISH, "Host Parish"),
        (NEIGHBOUR_AREA_ID, _square(1, 2), PARISH, "Parish Next Door"),
        (TEST_AREA_ID, _square(2, 3), PARISH, "Parish Beyond"),
        (SECOND_AREA_ID, "POLYGON((1 0.45, 1.01 0.45, 1.01 0.46, 1 0.46, 1 0.45))", HOSPITAL, "Hospital Next Door"),
    )


def _condition_reasons(consultees: list[Consultee]) -> dict[str, list[str]]:
    return {
        consultee.area.id: [reason.condition_id for reason in consultee.reasons if isinstance(reason, ConditionReason)]
        for consultee in consultees
    }


def test_a_parish_the_site_only_comes_near_is_not_a_host_on_actual_boundaries(connection_params, areas, case_boundary):
    _three_parishes_and_a_hospital(areas)
    # 20m short of the parish next door: inside the first pass's ~30m margin, but not touching it
    site = _site_reaching_east_to(-20)
    site_id = case_boundary(site)

    first_pass = _condition_reasons(run_ruleset(connection_params, site, ADMIN_RULES, 20_000))
    checked = _condition_reasons(run_ruleset(connection_params, site, ADMIN_RULES, 20_000, case_boundary_id=site_id))

    # the first pass takes the parish next door for a host, and the parish beyond it for a neighbour
    assert first_pass[NEIGHBOUR_AREA_ID] == ["host", "bordering"]
    assert first_pass[TEST_AREA_ID] == ["bordering"]
    # on actual boundaries it isn't a host - it still borders the host parish - and the parish beyond
    # only bordered it, so it goes
    assert checked[HOST_AREA_ID] == ["host"]
    assert checked[NEIGHBOUR_AREA_ID] == ["bordering"]
    assert TEST_AREA_ID not in checked
    # other categories keep the first pass's margin: only the administrative areas are checked
    assert checked[SECOND_AREA_ID] == ["hospital"]


def test_a_site_crossing_into_a_parish_however_little_makes_it_a_host(connection_params, areas, case_boundary):
    _three_parishes_and_a_hospital(areas)
    site = _site_reaching_east_to(5)

    checked = _condition_reasons(run_ruleset(connection_params, site, ADMIN_RULES, 20_000, case_boundary_id=case_boundary(site)))

    assert checked[NEIGHBOUR_AREA_ID] == ["host", "bordering"]
    assert checked[TEST_AREA_ID] == ["bordering"]


def test_with_no_such_case_boundary_the_first_pass_stands(connection_params, areas):
    _three_parishes_and_a_hospital(areas)
    site = _site_reaching_east_to(-20)

    checked = _condition_reasons(
        run_ruleset(connection_params, site, ADMIN_RULES, 20_000, case_boundary_id="b6666666-6666-6666-6666-666666666666")
    )

    assert checked[NEIGHBOUR_AREA_ID] == ["host", "bordering"]
    assert checked[TEST_AREA_ID] == ["bordering"]


def test_a_ruleset_with_no_bordering_conditions_checks_nothing(connection_params, areas, case_boundary):
    _three_parishes_and_a_hospital(areas)
    site = _site_reaching_east_to(-20)
    rules = [rule for rule in ADMIN_RULES if rule.logic_type != "bordering"]

    checked = _condition_reasons(run_ruleset(connection_params, site, rules, 20_000, case_boundary_id=case_boundary(site)))

    # no host categories to check: the parish within the margin keeps its first-pass match
    assert checked[NEIGHBOUR_AREA_ID] == ["host"]


def test_confirming_on_actual_boundaries_with_nothing_to_confirm_asks_nothing():
    # no hosts, or no candidates: no query - the database isn't touched (None would fail if it were)
    assert queries.areas_bordering_on_actual_boundaries(None, [], ["a"]) == set()
    assert queries.areas_bordering_on_actual_boundaries(None, ["a"], []) == set()


def test_includes_an_area_just_past_a_cut_off_but_not_one_well_past_it(connection_params, areas):
    areas(
        (TEST_AREA_ID, _point_at(1_015), "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Just Past 1km"),
        (SECOND_AREA_ID, _point_at(1_200), "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Well Past 1km"),
    )

    ids = _ids(_matched(run_ruleset(connection_params, _point_at(0), [_rule(buffer_metres=1_000)], 20_000)))

    assert TEST_AREA_ID in ids
    assert SECOND_AREA_ID not in ids


def test_drops_an_area_within_the_sites_convex_hull_reach_but_past_the_radius(connection_params, areas):
    # two points ~44km apart: the area between them is ~17km from the line joining them - which the
    # search's convex hull reaches (see find_areas_near) - but ~28km from either point
    site = "MULTIPOINT((0 0), (0.4 0))"
    areas(
        (TEST_AREA_ID, "POINT(0 0.1)", "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "11km From One Point"),
        (SECOND_AREA_ID, "POINT(0.2 0.15)", "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Between The Points"),
    )

    ids = _ids(_matched(run_ruleset(connection_params, site, [_rule(buffer_metres=20_000)], 20_000)))

    assert TEST_AREA_ID in ids
    assert SECOND_AREA_ID not in ids


def test_each_consultee_carries_every_reason_it_qualified_in_ruleset_order(connection_params, areas):
    areas(
        (TEST_AREA_ID, _point_at(500), "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Near Hospital"),
        (SECOND_AREA_ID, _point_at(5_000), "Electricity generators with compulsory purchase order powers", "Nearby Generator"),
    )
    rules = [
        _rule(id="hospital_10km", buffer_metres=10_000),
        _rule(id="hospital_1km", buffer_metres=1_000),
    ]

    result = run_ruleset(connection_params, _point_at(0), rules, 20_000)
    by_id = {match.area.id: match for match in result}

    # met both conditions, and is within the general search too - each reason once, ruleset order
    assert by_id[TEST_AREA_ID].reasons == [
        ConditionReason("hospital_10km"),
        ConditionReason("hospital_1km"),
        NearbyReason(20_000),
    ]
    # no condition asks for its category - it's only a consultee through the general search
    assert by_id[SECOND_AREA_ID].reasons == [NearbyReason(20_000)]
    assert 4_900 < by_id[SECOND_AREA_ID].distance_metres < 5_100


def test_a_bordering_match_beyond_the_nearby_search_has_only_its_condition_reason(connection_params, areas):
    areas(
        (HOST_AREA_ID, _square(0, 1), "Parish, town and community councils", "Host Parish"),
        (NEIGHBOUR_AREA_ID, _square(1, 2), "Parish, town and community councils", "Neighbour Parish"),
    )
    rules = [_rule(id="bordering", logic_type="bordering", categories=("Parish, town and community councils",), host_category="Parish, town and community councils")]

    result = run_ruleset(connection_params, "POINT(0.5 0.5)", rules, 1_000)
    [neighbour] = [match for match in result if match.area.id == NEIGHBOUR_AREA_ID]

    # ~55km away, so outside the 1km search - measured on its own
    assert neighbour.reasons == [ConditionReason("bordering")]
    assert 55_000 < neighbour.distance_metres < 56_000


def test_a_bordering_condition_without_a_host_category_matches_nothing(connection_params):
    rules = [_rule(logic_type="bordering", categories=("Parish, town and community councils",))]
    assert _matched(run_ruleset(connection_params, "POINT(0 0)", rules, 20_000)) == []


def test_all_nearby_lists_every_category_within_the_radius_except_railway(connection_params, areas):
    areas(
        (TEST_AREA_ID, "POINT(0 0)", "Electricity generators with compulsory purchase order powers", "Test Generator"),
        (SECOND_AREA_ID, "POINT(0 0)", "Railways", "Test Railway"),
    )

    nearby = _nearby(run_ruleset(connection_params, "POINT(0.001 0.001)", [], 1_000))

    # a category no condition asks for still shows up; Railway's nationwide geometry never does
    assert TEST_AREA_ID in _ids(nearby)
    assert SECOND_AREA_ID not in _ids(nearby)
    assert _nearby(run_ruleset(connection_params, "POINT(10 10)", [], 1_000)) == []


def test_a_categorys_own_nearby_radius_overrides_the_default_and_0_leaves_it_out(connection_params, areas):
    # the site is ~157m from both areas
    areas(
        (TEST_AREA_ID, "POINT(0 0)", "Electricity generators with compulsory purchase order powers", "Test Generator"),
        (SECOND_AREA_ID, "POINT(0 0)", "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Test Hospital"),
    )
    site = "POINT(0.001 0.001)"

    by_default = _nearby(run_ruleset(connection_params, site, [], 1_000))
    assert {TEST_AREA_ID, SECOND_AREA_ID} <= set(_ids(by_default))

    # a smaller radius for one category leaves it out; 0 never shows it; others keep the default
    shorter = run_ruleset(connection_params, site, [], 1_000, {"Electricity generators with compulsory purchase order powers": 100, "Hospitals operated by NHS trusts and NHS foundation trusts (England)": 0})
    assert set(_ids(_nearby(shorter))).isdisjoint({TEST_AREA_ID, SECOND_AREA_ID})

    # a larger one reaches past the default, with its own radius as the reason
    wider = run_ruleset(connection_params, site, [], 50, {"Hospitals operated by NHS trusts and NHS foundation trusts (England)": 1_000})
    hospital = next(consultee for consultee in wider if consultee.area.id == SECOND_AREA_ID)
    assert hospital.reasons == [NearbyReason(1_000)]
    assert TEST_AREA_ID not in _ids(_nearby(wider))


def test_nearby_radius_for_uses_the_category_radius_with_the_distance_margin():
    assert nearby_radius_for(_match("a", 1_000 + DISTANCE_MARGIN_METRES), 1_000, {}) == 1_000
    assert nearby_radius_for(_match("a", 1_001 + DISTANCE_MARGIN_METRES), 1_000, {}) is None
    assert nearby_radius_for(_match("a", 4_000), 1_000, {"Hospitals operated by NHS trusts and NHS foundation trusts (England)": 5_000}) == 5_000
    assert nearby_radius_for(_match("a", 0), 1_000, {"Hospitals operated by NHS trusts and NHS foundation trusts (England)": 0}) is None
    # an unmeasured match (a bordering one) isn't nearby
    assert nearby_radius_for(_match("a", None), 1_000, {}) is None
    # an uncategorised area takes the default
    assert nearby_radius_for(_match("a", 10, category=None), 1_000, {"Hospitals operated by NHS trusts and NHS foundation trusts (England)": 0}) == 1_000


def _polygon_wkt(geometry: dict) -> str:
    def ring(points):
        return "(" + ", ".join(f"{x} {y}" for x, y, *_ in points) + ")"

    def polygon(rings):
        return "(" + ", ".join(ring(points) for points in rings) + ")"

    if geometry["type"] == "Polygon":
        return "POLYGON" + polygon(geometry["coordinates"])
    return "MULTIPOLYGON(" + ", ".join(polygon(rings) for rings in geometry["coordinates"]) + ")"


def test_finds_consultees_across_several_categories_for_a_real_project(connection_params, areas):
    # EN0110019 (EcoPower Suffolk Solar) - its real 181-vertex boundary from the checked-in sample
    # export, so this exercises a real shape rather than a convenient fixture
    features = json.loads(SAMPLE_BOUNDARIES.read_text())["features"]
    [project] = [feature for feature in features if feature["properties"].get("caseReference") == "EN0110019"]
    site_wkt = _polygon_wkt(project["geometry"])
    areas(
        (TEST_AREA_ID, site_wkt, "County councils (upper-tier authorities)", "Suffolk County Council"),
        (SECOND_AREA_ID, site_wkt, "Police and crime commissioners", "Suffolk Constabulary"),
        (HOST_AREA_ID, "POINT(1.1828714294908717 52.38917544689788)", "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Hartismere Hospital"),
    )
    rules = [
        _rule(id="county", categories=("County councils (upper-tier authorities)",), buffer_metres=0),
        _rule(id="police", categories=("Police and crime commissioners",), buffer_metres=0),
        _rule(id="hospital", categories=("Hospitals operated by NHS trusts and NHS foundation trusts (England)",), buffer_metres=10_000),
    ]

    result = run_ruleset(connection_params, site_wkt, rules, 20_000)

    ids = _ids(_matched(result))
    for fixture in (TEST_AREA_ID, SECOND_AREA_ID, HOST_AREA_ID):
        assert fixture in ids
        assert fixture in _ids(_nearby(result))
    # ids come back lowercase, as the manage app's own (Prisma) queries see them
    assert all(match.area.id == match.area.id.lower() for match in result)
    uuid.UUID(ids[0])


def test_point_count_counts_each_x_y_pair():
    assert point_count("POINT (1 2)") == 1
    assert point_count("POLYGON ((0 0, 1 0, 1 1, 0 0))") == 4
    assert point_count("MULTILINESTRING ((-1.5 52.5, -1.4 52.6), (1e-3 2E+1, 3 4))") == 4


def test_bounding_box_is_the_rectangle_around_the_site_grown_by_its_margin():
    box = bounding_box("LINESTRING (0 0, 1 1)")
    margin = queries.BOUNDING_BOX_MARGIN_METRES / queries.METRES_PER_DEGREE
    west, south, east, north = -margin, -margin, 1 + margin, 1 + margin
    numbers = [float(number) for number in box.removeprefix("POLYGON((").removesuffix("))").replace(",", " ").split()]
    # anticlockwise from the south-west corner, closed - longitude margins wider than latitude's
    # away from the equator, here a hair wider at 1 degree north
    assert numbers[1::2] == pytest.approx([south, south, north, north, south])
    assert numbers[0] == pytest.approx(west, rel=1e-3) and numbers[2] == pytest.approx(east, rel=1e-3)
    assert numbers[0] < west and numbers[2] > east
    assert numbers[0:2] == numbers[8:10]


def test_a_detailed_site_is_screened_around_a_covering_outline_identifying_what_its_outline_does(
    connection_params, areas
):
    areas(
        (TEST_AREA_ID, _point_at(1_015), "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Just Past 1km"),
        # within the covering outline's reach of 1km, but not the site's
        (SECOND_AREA_ID, _point_at(1_400), "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Well Past 1km"),
    )
    rules = [_rule(buffer_metres=1_000)]
    site = _point_at(0)

    outline = screen(connection_params, site, rules, 1_000)
    covered = screen(connection_params, site, rules, 1_000, bounding_box_above_points=0)

    assert outline.site_screened_as == "outline"
    assert covered.site_screened_as == "simplifiedOutline"
    identified = [(c.area.id, c.distance_metres, c.reasons) for c in _matched(covered.consultees)]
    assert identified == [(c.area.id, c.distance_metres, c.reasons) for c in _matched(outline.consultees)]
    assert [area_id for area_id, _, _ in identified] == [TEST_AREA_ID]
    assert identified[0][1] == pytest.approx(1_015, abs=1)


def test_a_bordering_match_the_covering_outline_brings_nearby_is_measured_from_the_site(connection_params, areas):
    # the site ~20.3km from the host's eastern edge: its neighbour is past the 20km nearby radius
    # from the site, though not from the covering outline
    site = _point_at(METRES_PER_DEGREE - 20_300).replace(" 0)", " 0.5)")
    areas(
        (HOST_AREA_ID, _square(0, 1), "Parish, town and community councils", "Host Parish"),
        (NEIGHBOUR_AREA_ID, _square(1, 2), "Parish, town and community councils", "Neighbour Parish"),
    )
    rules = [
        _rule(id="parish", logic_type="bordering", categories=("Parish, town and community councils",), host_category="Parish, town and community councils"),
        # so the nearby search measures from the site only what an intersection condition needs
        _rule(id="hospital", categories=("Hospitals operated by NHS trusts and NHS foundation trusts (England)",), buffer_metres=1_000),
    ]

    covered = screen(connection_params, site, rules, 20_000, bounding_box_above_points=0)

    [neighbour] = [c for c in covered.consultees if c.area.id == NEIGHBOUR_AREA_ID]
    assert covered.site_screened_as == "simplifiedOutline"
    assert neighbour.reasons == [ConditionReason("parish")]
    assert neighbour.distance_metres == pytest.approx(20_300, abs=50)


def test_a_detailed_site_with_no_covering_outline_or_when_asked_is_screened_against_its_bounding_box(
    connection_params, areas, monkeypatch
):
    # a long diagonal site, and an area in the corner of its bounding box, ~78km from the site itself
    areas((TEST_AREA_ID, "POINT(0.9 0.1)", "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "Off The Diagonal"))
    rules = [_rule(categories=("Hospitals operated by NHS trusts and NHS foundation trusts (England)",), buffer_metres=1_000)]
    site = "LINESTRING(0 0, 1 1)"

    asked = screen(connection_params, site, rules, 1_000, bounding_box=True)
    assert asked.site_screened_as == "boundingBox"
    assert TEST_AREA_ID in _ids(_matched(asked.consultees))

    covered = screen(connection_params, site, rules, 1_000, bounding_box_above_points=1)
    assert covered.site_screened_as == "simplifiedOutline"
    assert TEST_AREA_ID not in _ids(_matched(covered.consultees))
    assert screen(connection_params, site, rules, 1_000, bounding_box_above_points=2).site_screened_as == "outline"

    monkeypatch.setattr(queries, "simplified_site_and_cover", lambda _db, wkt, _above_points=None: (wkt, None))
    boxed = screen(connection_params, site, rules, 1_000, bounding_box_above_points=1)
    assert boxed.site_screened_as == "boundingBox"
    assert TEST_AREA_ID in _ids(_matched(boxed.consultees))


def test_without_holes_keeps_each_polygons_outer_ring_only():
    outer, hole, other_hole = "(0 0, 9 0, 9 9, 0 9, 0 0)", "(1 1, 1 2, 2 2, 1 1)", "(5 5, 5 6, 6 6, 5 5)"
    assert queries.without_holes(f"POLYGON ({outer}, {hole}, {other_hole})") == f"POLYGON ({outer})"
    # however it's spaced
    assert queries.without_holes(f"POLYGON({outer},{hole})") == f"POLYGON({outer})"
    # each polygon of a multipolygon, whether or not it has holes
    multi = f"MULTIPOLYGON(({outer}, {hole}), ({outer}), ({outer}, {hole}, {other_hole}))"
    assert queries.without_holes(multi) == f"MULTIPOLYGON(({outer}), ({outer}), ({outer}))"
    assert point_count(queries.without_holes(multi)) == 15


def test_without_holes_leaves_shapes_without_holes_as_they_came():
    for wkt in [
        "POINT (1 2)",
        "LINESTRING (0 0, 1 1)",
        # a multilinestring's parts look like a polygon's rings, but aren't holes
        "MULTILINESTRING ((0 0, 1 1), (2 2, 3 3))",
        "POLYGON ((0 0, 1 0, 1 1, 0 0))",
        "MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)), ((5 5, 6 5, 6 6, 5 5)))",
        "POLYGON EMPTY",
        "GEOMETRYCOLLECTION EMPTY",
        "GEOMETRYCOLLECTION (POLYGON ((0 0, 1 0, 1 1, 0 0)), POINT (5 5))",
    ]:
        assert queries.without_holes(wkt) == wkt


def test_without_holes_fills_in_each_polygon_of_a_geometry_collection():
    # what simplifying a multipolygon with holes can make (EN0210007's corridor): polygons with
    # holes, and points where holes collapsed
    outer, hole = "(0 0, 9 0, 9 9, 0 9, 0 0)", "(1 1, 1 2, 2 2, 1 1)"
    wkt = (
        f"GEOMETRYCOLLECTION (POLYGON ({outer}, {hole}), MULTIPOLYGON (({outer}, {hole}), ({outer})), "
        "POINT (5 5), MULTILINESTRING ((0 0, 1 1), (2 2, 3 3)))"
    )
    assert queries.without_holes(wkt) == (
        f"GEOMETRYCOLLECTION (POLYGON ({outer}), MULTIPOLYGON (({outer}), ({outer})), "
        # a multilinestring's second line isn't a hole, so it stays
        "POINT (5 5), MULTILINESTRING ((0 0, 1 1), (2 2, 3 3)))"
    )
    # members nested a level deeper are filled in too
    nested = f"GEOMETRYCOLLECTION(GEOMETRYCOLLECTION(POLYGON({outer},{hole})))"
    assert queries.without_holes(nested) == f"GEOMETRYCOLLECTION(GEOMETRYCOLLECTION(POLYGON({outer})))"


# a square 0.02 degrees (about 2.2km) across, with a hole in the middle holding the area below
SITE_WITH_HOLE = (
    "POLYGON((0 0, 0.02 0, 0.02 0.02, 0 0.02, 0 0), (0.005 0.005, 0.005 0.015, 0.015 0.015, 0.015 0.005, 0.005 0.005))"
)
AREA_IN_THE_HOLE = (TEST_AREA_ID, "POINT(0.01 0.01)", "Hospitals operated by NHS trusts and NHS foundation trusts (England)", "In The Hole")


def test_a_site_past_the_point_limit_is_screened_with_its_holes_filled_in(connection_params, areas):
    areas(AREA_IN_THE_HOLE)
    rules = [_rule(buffer_metres=0)]

    # as it is, the area in the hole is hundreds of metres from the site
    for limit in (None, 10):
        kept = screen(connection_params, SITE_WITH_HOLE, rules, 100, bounding_box_above_points=limit)
        assert kept.site_screened_as == "outline"
        assert TEST_AREA_ID not in _ids(_matched(kept.consultees))

    # past the limit its hole is filled: what's left is under the limit, so screened as the outline
    filled = screen(connection_params, SITE_WITH_HOLE, rules, 100, bounding_box_above_points=7)
    assert filled.site_screened_as == "outline"
    assert TEST_AREA_ID in _ids(_matched(filled.consultees))

    # and one still over it is screened around a covering outline, as before
    covered = screen(connection_params, SITE_WITH_HOLE, rules, 100, bounding_box_above_points=0)
    assert covered.site_screened_as == "simplifiedOutline"
    assert TEST_AREA_ID in _ids(_matched(covered.consultees))


def test_a_site_with_an_island_in_a_hole_is_screened_once_its_holes_are_filled_in(connection_params, areas):
    # an island of the site inside one of its holes - valid as sent, but once the hole is filled in
    # the island overlaps it, which Reduce refuses (error 24144) unless the site is made valid first.
    # 9 of 278 real boundaries were like this, Lower Thames Crossing and Heathrow West among them
    areas(AREA_IN_THE_HOLE)
    rules = [_rule(buffer_metres=0)]
    # in the hole, but away from the area in it - so only filling the hole puts that area in the site
    island = "((0.006 0.006, 0.008 0.006, 0.008 0.008, 0.006 0.008, 0.006 0.006))"
    site = (
        "MULTIPOLYGON(((0 0, 0.02 0, 0.02 0.02, 0 0.02, 0 0), "
        f"(0.005 0.005, 0.005 0.015, 0.015 0.015, 0.015 0.005, 0.005 0.005)), {island})"
    )

    for limit, screened_as in ((12, "outline"), (0, "simplifiedOutline")):
        filled = screen(connection_params, site, rules, 100, bounding_box_above_points=limit)
        assert filled.site_screened_as == screened_as
        assert TEST_AREA_ID in _ids(_matched(filled.consultees))


def test_a_site_sent_as_a_geometry_collection_has_its_holes_filled_in_too(connection_params, areas):
    # the web app sends the site's stored simplified copy, which for a multipolygon with holes can be
    # a collection - EN0210007's was six polygons with 177 holes, and three points
    areas(AREA_IN_THE_HOLE)
    rules = [_rule(buffer_metres=0)]
    site = f"GEOMETRYCOLLECTION({SITE_WITH_HOLE}, POINT(0.03 0.03))"

    filled = screen(connection_params, site, rules, 100, bounding_box_above_points=7)
    assert filled.site_screened_as == "outline"
    assert TEST_AREA_ID in _ids(_matched(filled.consultees))


def test_covering_outline_contains_the_site_and_is_simpler(connection_params):
    # a detailed zigzag, 2km long - past a low point limit the cover is built
    zigzag = "LINESTRING(" + ", ".join(f"{i * 0.0001} {0.00005 * (i % 2)}" for i in range(181)) + ")"
    with open_database(connection_params) as db:
        _site, cover = queries.simplified_site_and_cover(db, zigzag, 1)
        [row] = db.query(
            "SELECT geography::STGeomFromText(%s, 4326).STContains(geography::STGeomFromText(%s, 4326)) AS covers",
            (cover, zigzag),
        )
    assert row["covers"] is True or row["covers"] == 1
    assert point_count(cover) < point_count(zigzag)


def test_under_the_point_limit_no_cover_is_built(connection_params):
    # a mid-sized site's buffer can cost more than the round trip it saves, so the cover is only
    # computed past the limit: under it (or with none, `> NULL` never true) the query returns none
    zigzag = "LINESTRING(" + ", ".join(f"{i * 0.0001} {0.00005 * (i % 2)}" for i in range(181)) + ")"
    with open_database(connection_params) as db:
        _site, no_cover = queries.simplified_site_and_cover(db, zigzag, 1_000)
        assert no_cover is None
        _site, no_cover = queries.simplified_site_and_cover(db, zigzag, None)
        assert no_cover is None


def test_a_run_past_its_time_limit_is_stopped_on_the_database_too(connection_params):
    with open_database(connection_params, timeout_seconds=1) as db:
        with pytest.raises(RunTimedOut):
            db.query("WAITFOR DELAY '00:00:05'; SELECT 1 AS done")
        # and every query after it, without reaching the database
        with pytest.raises(RunTimedOut):
            db.query("SELECT 1 AS done")

    with open_database(connection_params) as check:
        [row] = check.query("SELECT COUNT(*) AS waiting FROM sys.dm_exec_requests WHERE command LIKE 'WAITFOR%%'")
    assert row["waiting"] == 0


def test_a_run_within_its_time_limit_is_unaffected(connection_params):
    with open_database(connection_params, timeout_seconds=30) as db:
        assert db.query("SELECT 1 AS done") == [{"done": 1}]


def test_a_bordering_condition_on_a_bounding_box_finds_the_hosts_neighbours_in_two_queries(connection_params, areas):
    areas(
        (HOST_AREA_ID, _square(0, 1), "Parish, town and community councils", "Host Parish"),
        (NEIGHBOUR_AREA_ID, _square(1, 2), "Parish, town and community councils", "Neighbour Parish"),
        (TEST_AREA_ID, _square(5, 6), "Parish, town and community councils", "Far Away Parish"),
    )
    rules = [_rule(logic_type="bordering", categories=("Parish, town and community councils",), host_category="Parish, town and community councils")]

    boxed = screen(connection_params, "POINT(0.5 0.5)", rules, 20_000, bounding_box=True)

    ids = _ids(_matched(boxed.consultees))
    # everything the outline finds - and, around the hosts, the hosts themselves - but not beyond
    assert NEIGHBOUR_AREA_ID in ids
    assert HOST_AREA_ID in ids
    assert TEST_AREA_ID not in ids
    # with no host in the box, nothing borders it
    nowhere = screen(connection_params, "POINT(40 40)", rules, 20_000, bounding_box=True)
    assert _matched(nowhere.consultees) == []


def test_dataset_table_names_a_quarters_table_or_the_one_in_use():
    assert dataset_table(None) == "consultee_area"
    assert dataset_table("2026Q4") == "consultee_area_2026Q4"
    for dataset in ("2026-Q4", "2026Q5", "26Q4", "2026Q4; DROP TABLE x"):
        with pytest.raises(UnknownDataset):
            dataset_table(dataset)


QUARTER_TABLE_AREA_ID = "b9999999-9999-9999-9999-999999999999"


@pytest.fixture
def quarter_dataset(connection_params):
    """A dataset of its own - 2099Q4's table, made as the manage app makes one - dropped afterwards."""
    connection = pymssql.connect(
        server=connection_params.server,
        port=connection_params.port,
        database=connection_params.database,
        user=connection_params.user,
        password=connection_params.password,
        autocommit=True,
    )
    with connection.cursor() as cursor:
        cursor.execute("IF OBJECT_ID('dbo.consultee_area_2099Q4', 'U') IS NOT NULL DROP TABLE dbo.consultee_area_2099Q4")
        cursor.execute("SET QUOTED_IDENTIFIER ON; EXEC dbo.create_consultee_area_dataset %s", ("2099Q4",))
        cursor.execute(
            """
            INSERT INTO dbo.consultee_area_2099Q4 (id, geometryType, geometry, geometrySimplified, consulteeCategory,
                consultee, metadata)
            SELECT %s, 'Point', g, g, 'Hospitals operated by NHS trusts and NHS foundation trusts (England)', 'Next Quarter Hospital', '{}'
            FROM (SELECT geography::Point(0.001, 0.001, 4326) AS g) AS p
            """,
            (QUARTER_TABLE_AREA_ID,),
        )
    try:
        yield "2099Q4"
    finally:
        with connection.cursor() as cursor:
            cursor.execute("DROP TABLE dbo.consultee_area_2099Q4")
        connection.close()


def test_screens_a_quarters_dataset_when_asked_rather_than_the_one_in_use(connection_params, quarter_dataset):
    rules = [_rule(categories=("Hospitals operated by NHS trusts and NHS foundation trusts (England)",), buffer_metres=1_000)]

    asked = screen(connection_params, "POINT(0 0)", rules, 1_000, dataset=quarter_dataset)
    assert _ids(_matched(asked.consultees)) == [QUARTER_TABLE_AREA_ID]
    # the dataset in use doesn't hold it
    assert QUARTER_TABLE_AREA_ID not in _ids(run_ruleset(connection_params, "POINT(0 0)", rules, 1_000))
    with pytest.raises(UnknownDataset, match="There is no 2098Q1 dataset"):
        screen(connection_params, "POINT(0 0)", rules, 1_000, dataset="2098Q1")


def test_bordering_queries_find_nothing_with_no_categories():
    # the categories guard returns before the database is asked anything
    assert queries.find_areas_bordering(None, "POINT(0 0)", "Parish, town and community councils", []) == ([], [])
    assert queries.find_areas_bordering_box(None, "POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))", "Parish, town and community councils", []) == ([], [])


def test_a_consultee_deleted_between_queries_is_dropped(monkeypatch):
    # a reference data reload mid-request can remove an area before it is measured - there is
    # nothing left to notify, so it just goes
    consultees = {"gone": Consultee(area=ConsulteeArea(id="gone", properties={}), distance_metres=None)}
    monkeypatch.setattr(queries, "measure_distances", lambda *_args: {})

    _measure_unmeasured(None, "POINT(0 0)", consultees)

    assert consultees == {}


def test_an_area_the_cover_reaches_but_the_site_cannot_is_dropped(monkeypatch):
    # distances from the covering outline are never further than from the site, so a match a
    # condition could reach via the cover is re-measured from the site - and goes entirely when
    # that measurement is past the radius and margin, not even kept as approximate
    near = [_match(TEST_AREA_ID, 0), _match(SECOND_AREA_ID, 0)]
    monkeypatch.setattr(queries, "find_areas_near", lambda *_args: near)
    monkeypatch.setattr(queries, "measure_distances", lambda *_args: {TEST_AREA_ID: 100, SECOND_AREA_ID: 2_000})

    found = _find_areas_near(None, "POINT(0 0)", "POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))", 1_000, rules=[_rule()])

    assert [match.area.id for match in found] == [TEST_AREA_ID]
    assert found[0].distance_metres == 100


def test_a_condition_that_is_neither_checked_nor_a_host_keeps_its_matches(monkeypatch):
    # the second pass only refines exact-intersection checks and bordering conditions' hosts: a
    # buffered condition is neither, so its first-pass matches carry straight through
    buffered = _rule(id="buffered", buffer_metres=5_000)
    bordering = _rule(
        id="bordering",
        logic_type="bordering",
        categories=("Neighbours",),
        host_category="Parish, town and community councils",
    )
    kept = _match("kept", 0)
    neighbour = _match("neighbour", 0, "Neighbours")
    monkeypatch.setattr(queries, "areas_intersecting_case_boundary", lambda *_args: {"host1"})
    monkeypatch.setattr(queries, "areas_bordering_on_actual_boundaries", lambda *_args: {"neighbour"})

    refined = _confirm_on_actual_boundaries(
        None,
        CASE_BOUNDARY_ID,
        [buffered, bordering],
        {"buffered": [kept], "bordering": [neighbour]},
        {"bordering": ["host1"]},
    )

    assert refined == {"buffered": [kept], "bordering": [neighbour]}
