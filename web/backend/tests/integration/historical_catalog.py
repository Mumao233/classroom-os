"""Classroom fixtures for databases pinned before 0020."""
from uuid import uuid4

import sqlalchemy as sa

from classroom_web.infrastructure.repositories import PgCatalogRepository
from classroom_web.infrastructure.schema import tables


class Pre0020Catalog(PgCatalogRepository):
    """Use the historical columns and the material-bound language on an old database."""

    def _query(self, table, resource_id):
        query = super()._query(table, resource_id)
        if table is tables["class_sessions"]:
            material = tables["course_material_versions"]
            language = sa.select(material.c.language).where(
                material.c.owner_id == table.c.owner_id,
                material.c.id == table.c.course_material_version_id).scalar_subquery()
            fields = [column for column in table.c if column.name != "language"]
            query = query.with_only_columns(*fields, language.label("language"))
        return query

    def create_class_session(self, course_id, title):
        course = self.get_course(course_id)
        identity = uuid4()
        self.connection.execute(sa.text("""
            INSERT INTO class_sessions(id,owner_id,course_id,title,course_material_version_id,capture_status)
            VALUES (:id,:owner,:course,:title,:material,'not_started')"""),
            dict(id=identity, owner=self.owner_id, course=course_id, title=title,
                 material=course.current_material_version_id))
        return self.get_class_session(identity)


def snapshot(database, selected):
    with database.engine.connect() as connection:
        result = {}
        for name, table in selected.items():
            if name == "class_sessions":
                query = sa.text("SELECT * FROM class_sessions ORDER BY id")
            else:
                query = sa.select(table).order_by(table.c.id)
            result[name] = [dict(row) for row in connection.execute(query).mappings()]
        return result
