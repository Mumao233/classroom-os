"""K7. Real catalog writes between cascade preview, listing and confirmation."""
import pytest
import sqlalchemy as sa

from classroom_web.domain.data import OwnerContext
from deletion_support import auth, d, deploy, new_user, pg, rows, services  # noqa: F401 (fixtures)
from test_deletion_lifecycle import preview, submit


def _check_stale(m, shown):
    kind, target = shown['scope_type'], shown['scope_id']
    latest = preview(m, kind, target).json()
    for key in ('revision', 'class_session_count', 'media_bytes'):
        assert shown[key] == latest[key]
    assert shown.get('moved_class_sessions') == latest.get('moved_class_sessions')
    rejected = submit(m, kind, target, shown)
    assert rejected.status_code == 422 and rejected.json()['error']['code'] == 'VALIDATION_FAILED'
    assert m.deletion.ready
    assert not rows(m, 'SELECT id FROM deletion_requests WHERE owner_id=:o', o=m.uid)
    assert not any(e.intent.owner_id == m.uid for e in m.deploy.ledger.entries())
    assert submit(m, kind, target, latest).status_code == 202


def _outside(m):
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        other = tx.catalog.create_semester('Synthetic outside semester')
        course = tx.catalog.create_course(other.id, 'Synthetic outside course')
        room = tx.catalog.create_class_session(course.id, 'External material')
        return course, room


def test_archive_switch_between_active_and_archived_pages_requires_new_semester_preview(d):
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        course = tx.catalog.update_course(d.course.id, d.course.revision, archived=True)
    shown = preview(d, 'semester', d.semester.id).json()
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        tx.catalog.update_course(course.id, course.revision, archived=False)
    _check_stale(d, shown)


def test_a_new_course_still_counts_after_the_listed_room_moves_back_out(d):
    outside, room = _outside(d)
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        empty = tx.catalog.create_semester('Originally empty')
    shown = preview(d, 'semester', empty.id).json()
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        late = tx.catalog.create_course(empty.id, 'Added after preview')
        inside = tx.catalog.move_class_session(room.id, room.revision, late.id)
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        tx.catalog.move_class_session(room.id, inside.revision, outside.id)
    _check_stale(d, shown)
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        assert tx.catalog.readable_class_session(room.id).course_id == outside.id


@pytest.mark.parametrize('kind', ['course', 'semester'])
def test_equal_count_swap_of_two_external_classrooms(d, kind):
    outside, first = _outside(d)
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        second = tx.catalog.create_class_session(outside.id, 'Other outside lesson')
        inside = tx.catalog.move_class_session(first.id, first.revision, d.course.id)
    shown = preview(d, kind, getattr(d, kind).id).json()
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        tx.catalog.move_class_session(first.id, inside.revision, outside.id)
        tx.catalog.move_class_session(second.id, second.revision, d.course.id)
    _check_stale(d, shown)


@pytest.mark.parametrize('kind', ['course', 'semester'])
def test_classroom_leaves_and_rejoins_between_preview_and_confirmation(d, kind):
    outside, _ = _outside(d)
    shown = preview(d, kind, getattr(d, kind).id).json()
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        moved = tx.catalog.move_class_session(d.classroom.id, d.classroom.revision, outside.id)
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        tx.catalog.move_class_session(moved.id, moved.revision, d.course.id)
    _check_stale(d, shown)


@pytest.mark.parametrize('visit', ['classroom', 'course', 'pruned'])
def test_temporary_visit_changes_neither_final_members_nor_their_revisions(d, visit):
    outside, room = _outside(d)
    kind = 'semester' if visit == 'course' else 'course'
    shown = preview(d, kind, getattr(d, kind).id).json()
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        if visit == 'course':
            moved = tx.catalog.move_course(outside.id, outside.revision, d.semester.id)
        else:
            moved = tx.catalog.move_class_session(room.id, room.revision, d.course.id)
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        if visit == 'course':
            tx.catalog.move_course(outside.id, moved.revision, outside.semester_id)
        else:
            tx.catalog.move_class_session(room.id, moved.revision, outside.id)
    if visit == 'pruned':
        # Remove only the two visit events. The old last catalog event is once
        # again visible as the maximum, but the owner clock must still advance.
        with d.pg.admin.begin() as sql:
            removed = sql.execute(sa.text("""DELETE FROM outbox_events
                WHERE owner_id=:owner AND aggregate_type='class_session' AND aggregate_id=:id
                  AND event_type='object.changed' AND aggregate_revision>:before
                RETURNING event_sequence"""), dict(owner=d.uid, id=room.id, before=room.revision))
            assert len(removed.all()) == 2
    _check_stale(d, shown)


def test_other_owner_catalog_and_unrelated_event_do_not_stale_a_course_preview(d):
    other = new_user(d)
    shown = preview(d, 'course', d.course.id).json()
    with d.pg.db.transaction(OwnerContext(other.uid)) as tx:
        term = tx.catalog.create_semester('Other account')
        course = tx.catalog.create_course(term.id, 'Other course')
        tx.catalog.create_class_session(course.id, 'Other classroom')
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        tx.catalog.create_semester('Unrelated empty semester')
    assert submit(d, 'course', d.course.id, shown).status_code == 202


@pytest.mark.parametrize('kind', ['course', 'semester'])
def test_disabled_bulk_move_neither_transfers_nor_deletes_children(d, kind):
    # PR-04b R6. This verifies refusal, not the success path exercised by the UI mock.
    destination, _ = _outside(d)
    target = getattr(d, kind).id
    move_to = destination.id if kind == 'course' else destination.semester_id
    shown = preview(d, kind, target).json()
    proof = d.deletion.admission()
    reply = submit(d, kind, target, shown, mode='move_children', destination_id=str(move_to))
    assert reply.status_code == 503 and reply.json()['error']['code'] == 'SERVICE_DISABLED'
    assert proof is not None and d.deletion.admission() == proof
    assert not rows(d, 'SELECT id FROM deletion_requests WHERE owner_id=:o', o=d.uid)
    assert not any(e.intent.owner_id == d.uid for e in d.deploy.ledger.entries())
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        assert tx.catalog.get_course(d.course.id).semester_id == d.semester.id
        assert tx.catalog.readable_class_session(d.classroom.id).course_id == d.course.id
