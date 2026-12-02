"""Upgrade a populated 0019 database, including moved and revoked classrooms."""
import pytest
import sqlalchemy as sa

from classroom_web.domain.data import Resource
from classroom_web.infrastructure.repositories import PgTombstoneRepository
from classroom_web.infrastructure.schema import tables
from classroom_web.infrastructure.task_schema import tables as task_tables
from historical_catalog import Pre0020Catalog, snapshot
from test_task_migrations import previous_schema, upgrade, version


def test_frozen_language_backfill_preserves_rows_revisions_tombstones_and_events(previous_schema):
    database = previous_schema
    upgrade(database, "0019_search_operations")
    owner = database.owner_id
    with database.engine.begin() as connection:
        connection.execute(sa.text("SELECT set_config('app.owner_id', :owner, true)"), {"owner": str(owner)})
        catalog = Pre0020Catalog(connection, owner)
        source = catalog.create_course(database.semester_id, "Synthetic source", language="en")
        first = catalog.create_class_session(source.id, "Uses material v1")
        catalog.update_material(source.id, 1, syllabus="", glossary=[], language="zh")
        second = catalog.create_class_session(source.id, "Revoked after using v2")
        destination = catalog.create_course(database.semester_id, "Synthetic destination", language="mixed")
        connection.execute(sa.text("""UPDATE class_sessions SET course_id=:destination,
            revision=revision+1, updated_at=clock_timestamp() WHERE owner_id=:owner AND id=:id"""),
            {"id": first.id, "destination": destination.id, "owner": owner})
        PgTombstoneRepository(catalog).revoke(Resource.CLASS_SESSION, second.id, 1, 992)
        assert catalog.get_class_session(first.id).course_material_version_id == source.current_material_version_id

    tracked = tables | {"outbox_events": task_tables["outbox_events"]}
    before = snapshot(database, tracked)
    assert all("language" not in row for row in before["class_sessions"])
    upgrade(database, "0020_catalog")
    upgrade(database, "0020_catalog")
    assert version(database) == "0020_catalog"
    after = snapshot(database, tracked)
    languages = {row["id"]: row.pop("language") for row in after["class_sessions"]}
    assert languages == {database.classroom_id: "auto", first.id: "en", second.id: "zh"}
    assert after == before


def test_upgrade_stops_before_changing_a_course_that_points_below_its_highest_material(previous_schema):
    database = previous_schema
    upgrade(database, "0019_search_operations")
    point = sa.text("UPDATE courses SET current_material_version_id=:material,revision=revision+1 WHERE id=:id")
    with database.engine.begin() as connection:
        connection.execute(sa.text("SELECT set_config('app.owner_id', :owner, true)"), {"owner": str(database.owner_id)})
        catalog = Pre0020Catalog(connection, database.owner_id)
        course = catalog.create_course(database.semester_id, "Synthetic pointer", language="en")
        newest = catalog.update_material(course.id, 1, syllabus="Synthetic v2", glossary=[], language="en")
        connection.execute(point, {"material": course.current_material_version_id, "id": course.id})
        # Deleting the semester leaves the course row alone, and nobody can repair that course any more.
        semester = catalog.create_semester("Synthetic deleted semester")
        hidden = catalog.create_course(semester.id, "Synthetic hidden pointer", language="en")
        catalog.update_material(hidden.id, 1, syllabus="Synthetic v2", glossary=[], language="en")
        connection.execute(point, {"material": hidden.current_material_version_id, "id": hidden.id})
        PgTombstoneRepository(catalog).revoke(Resource.SEMESTER, semester.id, 1, 993)
    with pytest.raises(sa.exc.DBAPIError) as stopped:
        upgrade(database, "0020_catalog")
    assert stopped.value.orig.sqlstate == "55000" and str(course.id) in str(stopped.value.orig)
    assert str(hidden.id) not in str(stopped.value.orig)
    assert version(database) == "0019_search_operations"
    with database.engine.begin() as connection:
        connection.execute(sa.text("SELECT set_config('app.owner_id', :owner, true)"), {"owner": str(database.owner_id)})
        connection.execute(point, {"material": newest.id, "id": course.id})
    upgrade(database, "0020_catalog")
    assert version(database) == "0020_catalog"
