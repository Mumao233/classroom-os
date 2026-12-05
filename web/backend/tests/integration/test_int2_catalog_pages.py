"""INT-2 keyset ordering and common projections on the guest's disposable PostgreSQL."""
from datetime import datetime, timedelta, timezone

import pytest

from classroom_web.application import catalog_reads
from classroom_web.application.catalog_reads import read_catalog
from classroom_web.domain.auth import AuthRejected
from classroom_web.domain.data import Gone, Resource, RevisionConflict
from classroom_web.infrastructure.operations_repository import PgOperationsRepository
from classroom_web.infrastructure.sync_repository import PgSyncRepository


def all_pages(tx, operation, **params):
    result = []
    cursors = set()
    while True:
        page = read_catalog(operation, tx, dict(limit=1, **params))
        result.extend(page['items'])
        cursor = page['next_cursor']
        if cursor is None:
            return result
        assert cursor not in cursors and len(cursor) <= 512
        cursors.add(cursor)
        params['cursor'] = cursor


def test_default_page_size_and_uuid_tie_breaker(pg, owners, monkeypatch):
    monkeypatch.setattr(pg.db, 'cursor_secret', b'synthetic-int2-pagination-secret-key')
    with pg.db.transaction(owners.a) as tx:
        identities = sorted(str(tx.catalog.create_semester(f'Synthetic {i}').id) for i in range(21))
        page = read_catalog('listSemesters', tx, {})
        assert [v['id'] for v in page['items']] == identities[:20]
        assert page['next_cursor']
        last = read_catalog('listSemesters', tx, {'cursor': page['next_cursor']})
        assert [v['id'] for v in last['items']] == identities[20:] and last['next_cursor'] is None


def test_course_filters_sort_ties_frozen_materials_and_current_revision(pg, owners, monkeypatch):
    monkeypatch.setattr(pg.db, 'cursor_secret', b'synthetic-int2-pagination-secret-key')
    with pg.db.transaction(owners.a) as tx:
        term = tx.catalog.create_semester('Synthetic 1')
        next_term = tx.catalog.create_semester('Synthetic 2')
        first = tx.catalog.create_course(term.id, '张力', english_name='Synthetic A%_!Z')
        second = tx.catalog.create_course(term.id, '阿' * 160)
        third = tx.catalog.create_course(next_term.id, second.name)
        old = tx.catalog.create_course(term.id, '撤下')
        tx.catalog.update_semester(term.id, 1, archived=True)
        tx.catalog.update_course(old.id, 1, archived=True)
        material = tx.catalog.update_material(first.id, 1, syllabus='Synthetic v2', glossary=[], language='en')
        started = tx.catalog.create_class_session(first.id, 'Synthetic started')
        preparing = tx.catalog.create_class_session(first.id, 'Synthetic preparing')
        # Stored date predates creation; preparing classes use their creation date for list sorting.
        stamp = datetime(2020, 1, 1, tzinfo=timezone.utc)
        tx.catalog._cas(Resource.CLASS_SESSION, started.id, 1, started_at=stamp)
        semesters = all_pages(tx, 'listSemesters')
        assert [v['id'] for v in semesters] == sorted([str(term.id), str(next_term.id)])
        assert next(v for v in semesters if v['id'] == str(term.id))['archived'] is True
        courses = all_pages(tx, 'listCourses')
        assert [v['id'] for v in courses] == [str(first.id), *sorted([str(second.id), str(third.id)])]
        assert courses[0]['last_class_session_at'] == stamp.isoformat()
        assert courses[0]['class_session_count'] == 2
        assert all(v['last_class_session_at'] is None for v in courses[1:])
        assert courses[0] == read_catalog('getCourse', tx, {'course_id': first.id})
        assert courses[0] == PgSyncRepository(tx).course(first.id)
        assert [v['id'] for v in all_pages(tx, 'listCourses', sort='name')] == [
            *sorted([str(second.id), str(third.id)]), str(first.id)]
        assert all_pages(tx, 'listCourses', q=' a%_!z ', semester_id=term.id) == [courses[0]]
        assert [v['id'] for v in all_pages(tx, 'listCourses', archived=True)] == [str(old.id)]
        classes = all_pages(tx, 'listClassSessions', course_id=first.id)
        assert [v['id'] for v in classes] == [str(preparing.id), str(started.id)]
        assert classes[0]['started_at'] is None
        assert classes[1] == read_catalog('getClassSession', tx, {'class_session_id': started.id, 'revision': 2})
        assert classes[1]['started_at'] == stamp.isoformat()
        materials = all_pages(tx, 'listCourseMaterials', course_id=first.id)
        assert [(v['id'], v['revision']) for v in materials] == [
            (str(material.id), 2), (str(first.current_material_version_id), 1)]
        for op, key, target in [('getSemester', 'semester_id', term.id), ('getCourse', 'course_id', first.id),
                                ('getClassSession', 'class_session_id', started.id)]:
            with pytest.raises(RevisionConflict) as conflict:
                read_catalog(op, tx, {key: target, 'revision': 1})
            assert conflict.value.current_revision == 2


def test_cursor_binds_owner_parent_operation_filters_and_sort_even_after_expiry(pg, owners, monkeypatch):
    monkeypatch.setattr(pg.db, 'cursor_secret', b'synthetic-int2-pagination-secret-key')
    with pg.db.transaction(owners.a) as tx:
        term = tx.catalog.create_semester('A')
        other = tx.catalog.create_semester('B')
        tx.catalog.create_course(term.id, 'One')
        tx.catalog.create_course(term.id, 'Two')
        params = dict(semester_id=term.id, limit=1)
        cursor = read_catalog('listCourses', tx, params)['next_cursor']
        name_cursor = read_catalog('listCourses', tx, dict(params, sort='name'))['next_cursor']
        assert cursor
        for changes in ({'sort': 'name'}, {'q': 'One'}, {'archived': True}, {'semester_id': other.id},
                        {'cursor': cursor + 'A'}):
            with pytest.raises(AuthRejected) as error:
                read_catalog('listCourses', tx, {**params, 'cursor': cursor, **changes})
            assert (error.value.code, error.value.status) == ('VALIDATION_FAILED', 422)
        with pytest.raises(AuthRejected) as error:
            read_catalog('listSemesters', tx, {'cursor': cursor})
        assert error.value.status == 422
        monkeypatch.setattr(catalog_reads, 'CURSOR_LIFETIME', timedelta(seconds=-1))
        expired = read_catalog('listCourses', tx, params)['next_cursor']
        with pytest.raises(AuthRejected) as error:
            read_catalog('listCourses', tx, dict(params, cursor=expired))
        assert (error.value.code, error.value.status) == ('CURSOR_EXPIRED', 409)
        tx.tombstones.revoke(Resource.SEMESTER, term.id, 1, ledger_sequence=1)
        with pytest.raises(Gone):
            read_catalog('listCourses', tx, dict(params, sort='name', cursor=name_cursor))
    with pg.db.transaction(owners.b) as tx:
        for token in (cursor, expired):
            with pytest.raises(AuthRejected) as error:
                read_catalog('listCourses', tx, dict(params, cursor=token))
            assert (error.value.code, error.value.status) == ('VALIDATION_FAILED', 422)


def test_material_history_pages_stop_at_the_byte_budget(pg, owners, tree, monkeypatch):
    monkeypatch.setattr(pg.db, 'cursor_secret', b'synthetic-int2-pagination-secret-key')
    monkeypatch.setattr(catalog_reads, 'MATERIAL_PAGE_BYTES', 10_000)
    with pg.db.transaction(owners.a) as tx:
        # Revisions 2 to 5 from oldest to newest: small, small, over budget alone, medium.
        for revision, size in enumerate((4_000, 4_000, 20_000, 9_000), 1):
            tx.catalog.update_material(tree.course.id, revision, syllabus='x'*size, glossary=[], language='auto')
        params, pages = dict(course_id=tree.course.id, limit=100), []
        while True:
            page = read_catalog('listCourseMaterials', tx, params)
            pages.append([item['revision'] for item in page['items']])
            if page['next_cursor'] is None:
                break
            params['cursor'] = page['next_cursor']
        assert pages == [[5], [4], [3, 2, 1]]
        assert [item['revision'] for item in all_pages(tx, 'listCourseMaterials', course_id=tree.course.id)] == [5, 4, 3, 2, 1]


def test_moved_class_with_revoked_material_ancestor_is_absent_from_every_projection(pg, owners, tree):
    readers = dict(courses=True, classrooms=True, transcripts=False, reviews=False)
    with pg.db.transaction(owners.a) as tx:
        destination = tx.catalog.create_course(tree.semester.id, 'Synthetic destination')
        tx.catalog.move_class_session(tree.classroom.id, 1, destination.id)
        search = PgOperationsRepository(tx)
        assert search.search({'q': tree.classroom.title}, readers)['items'][0]['title'] == tree.classroom.title
        tx.tombstones.revoke(Resource.COURSE, tree.course.id, 1, ledger_sequence=1)
        assert read_catalog('listClassSessions', tx, {}) == {'items': [], 'next_cursor': None}
        assert read_catalog('getCourse', tx, dict(course_id=destination.id))['class_session_count'] == 0
        assert search.search({'q': tree.classroom.title}, readers)['items'] == []
        with pytest.raises(Gone):
            read_catalog('getClassSession', tx, dict(class_session_id=tree.classroom.id))
        with pytest.raises(Gone):
            read_catalog('listCourseMaterials', tx, dict(course_id=tree.course.id))
