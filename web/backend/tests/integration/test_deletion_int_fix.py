"""INT fix A1/A2 and C1 on a real migrated database and the synthetic S3 ledger.

A course or semester deletion keeps the moved-out classrooms it closed as they were when it
was first accepted. Receipts, retries, recovery and other devices all get that one list.
"""
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa

from classroom_web.domain.data import Gone, OwnerContext
from classroom_web.domain.deletion import DeletionIntent
from classroom_web.infrastructure.deletion_repository import PgDeletionRepository
from deletion_support import auth, d, deploy, ledger_store, one, pg, rows, services  # noqa: F401  (fixtures)
from test_authentication import BASE
from test_deletion_lifecycle import preview, status, submit


def _moved_out(m, count=2):
    """Classrooms created in m.course and moved to another course: bound to m.course's material."""
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        nearby = tx.catalog.create_course(m.semester.id, 'Synthetic nearby course')
        rooms = [tx.catalog.create_class_session(m.course.id, f'Synthetic moved {n}') for n in range(count)]
        for room in rooms:
            tx.catalog.move_class_session(room.id, 1, nearby.id)
    return sorted((str(room.id) for room in rooms))


def _snapshot(m, request_id):
    found = rows(m, 'SELECT class_session_ids FROM deletion_moved_snapshots WHERE request_id=:r', r=request_id)
    return None if not found else sorted(str(room) for room in found[0]['class_session_ids'])


def _entry(m, scope_id):
    return next(e for e in m.deploy.ledger.entries() if e.intent.scope_id == UUID(str(scope_id)))


def test_receipt_detail_and_new_keys_return_the_first_accepted_list(d):
    m = d
    moved = _moved_out(m)
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        elsewhere = tx.catalog.create_class_session(tx.catalog.create_course(m.semester.id, 'Synthetic elsewhere').id, 'Synthetic solo')
    # Every other scope names none.
    solo = submit(m, 'class_session', elsewhere.id, preview(m, 'class_session', elsewhere.id).json())
    assert solo.status_code == 202 and solo.json()['moved_class_session_ids'] == []
    shown = preview(m, 'course', m.course.id).json()
    assert [room['id'] for room in shown['moved_class_sessions']] == moved
    receipt = submit(m, 'course', m.course.id, shown)
    assert receipt.status_code == 202, receipt.text
    deletion = receipt.json()
    assert deletion['moved_class_session_ids'] == moved
    assert status(m, deletion['id'])['moved_class_session_ids'] == moved
    # The independent ledger holds the same list, apart from the physical members.
    entry = _entry(m, m.course.id)
    assert [str(room) for room in entry.intent.moved] == moved and not set(entry.intent.moved) & set(entry.intent.members)
    assert _snapshot(m, deletion['id']) == moved
    # Another key meets the existing deletion and its first list.
    again = submit(m, 'course', m.course.id, shown, str(uuid4()))
    assert again.status_code == 202 and again.json()['moved_class_session_ids'] == moved


def test_a_deletion_without_a_kept_list_stays_revoked_and_its_detail_is_refused(d):
    m = d
    _moved_out(m, 1)
    shown = preview(m, 'course', m.course.id).json()
    deletion = submit(m, 'course', m.course.id, shown).json()
    # As if accepted before 0024 kept the list: nothing proves what it closed.
    with m.pg.admin.begin() as sql:
        sql.execute(sa.text('DELETE FROM deletion_moved_snapshots WHERE request_id=:r'), dict(r=deletion['id']))
    refused = m.client.get(BASE + f'/deletions/{deletion["id"]}')
    assert refused.status_code == 503 and refused.json()['error']['code'] == 'STORAGE_UNAVAILABLE'
    again = submit(m, 'course', m.course.id, shown, str(uuid4()))
    assert again.status_code == 503 and again.json()['error']['code'] == 'STORAGE_UNAVAILABLE'
    # Read as the owner: this fixture's app mounts no catalog routes.
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx, pytest.raises(Gone):
        tx.catalog.get_course(m.course.id)


def test_a_local_revocation_keeps_its_list_while_the_ledger_is_away(d):
    m = d
    moved = _moved_out(m)
    shown = preview(m, 'course', m.course.id).json()
    key = str(uuid4())
    m.deploy.services.ledger.stop()
    try:
        assert submit(m, 'course', m.course.id, shown, key).status_code == 503
        request = one(m, 'SELECT id FROM deletion_requests WHERE owner_id=:o AND scope_id=:s', o=m.uid, s=m.course.id)['id']
        assert _snapshot(m, request) == moved
        # One of them is deleted on its own meanwhile; a recomputed list would now omit it.
        room = preview(m, 'class_session', moved[0]).json()
        assert submit(m, 'class_session', moved[0], room).status_code == 503
        assert submit(m, 'course', m.course.id, shown, key).status_code == 503
    finally:
        m.deploy.services.ledger.start()
    report = m.deletion.reconcile()
    assert report['unresolved'] == [] and m.deletion.ready
    assert [str(room) for room in _entry(m, m.course.id).intent.moved] == moved
    retried = submit(m, 'course', m.course.id, shown, key)
    assert retried.status_code == 202, retried.text
    assert retried.json()['moved_class_session_ids'] == moved
    assert status(m, retried.json()['id'])['moved_class_session_ids'] == moved


def test_a_crash_after_the_ledger_append_is_replayed_with_the_ledger_list(d, monkeypatch):
    m = d
    moved = _moved_out(m)
    shown = preview(m, 'course', m.course.id).json()
    original = PgDeletionRepository.apply
    monkeypatch.setattr(PgDeletionRepository, 'apply', lambda *a, **k: (_ for _ in ()).throw(RuntimeError('synthetic crash before commit')))
    assert submit(m, 'course', m.course.id, shown).status_code == 503
    monkeypatch.setattr(PgDeletionRepository, 'apply', original)
    assert rows(m, 'SELECT 1 FROM deletion_requests WHERE owner_id=:o', o=m.uid) == []
    report = m.deletion.reconcile()
    assert report['unresolved'] == [] and report['applied']
    request = one(m, 'SELECT id FROM deletion_requests WHERE owner_id=:o AND scope_id=:s', o=m.uid, s=m.course.id)['id']
    assert _snapshot(m, request) == moved
    assert status(m, request)['moved_class_session_ids'] == moved


def test_a_classroom_moved_out_before_the_replay_leaves_the_replay_unresolved(d, monkeypatch):
    m = d
    moved = _moved_out(m)
    shown = preview(m, 'course', m.course.id).json()
    original = PgDeletionRepository.apply
    monkeypatch.setattr(PgDeletionRepository, 'apply', lambda *a, **k: (_ for _ in ()).throw(RuntimeError('synthetic crash before commit')))
    assert submit(m, 'course', m.course.id, shown).status_code == 503
    monkeypatch.setattr(PgDeletionRepository, 'apply', original)
    # Meanwhile another classroom of the course moves out, keeping the course's material.
    late = _moved_out(m, 1)
    assert set(late).isdisjoint(moved)
    report = m.deletion.reconcile()
    assert [entry['reason'] for entry in report['unresolved']] == ['ScopeExpanded'] and not report['applied']
    assert not m.deletion.ready
    # Nothing was revoked on the strength of the accepted list.
    assert rows(m, 'SELECT 1 FROM deletion_requests WHERE owner_id=:o', o=m.uid) == []
    # An operator revokes the late classroom on its own (a local revocation that the next
    # reconciliation records in the ledger). The replay then completes with the accepted list
    # and the shared service opens again for the tests that follow.
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        PgDeletionRepository(tx, m.uid).apply(DeletionIntent.for_scope(m.uid, 'class_session', UUID(late[0])), None, 0)
    report = m.deletion.reconcile()
    assert report['unresolved'] == [] and report['applied'] and len(report['accepted']) == 1 and m.deletion.ready
    request = one(m, 'SELECT id FROM deletion_requests WHERE owner_id=:o AND scope_id=:s', o=m.uid, s=m.course.id)['id']
    assert status(m, request)['moved_class_session_ids'] == moved



def _crash_once(m, monkeypatch, kind, target):
    """Submit a deletion whose local transaction rolls back after the ledger accepted it."""
    shown = preview(m, kind, target).json()
    original = PgDeletionRepository.apply
    monkeypatch.setattr(PgDeletionRepository, 'apply', lambda *a, **k: (_ for _ in ()).throw(RuntimeError('synthetic crash before commit')))
    assert submit(m, kind, target, shown).status_code == 503
    monkeypatch.setattr(PgDeletionRepository, 'apply', original)
    assert rows(m, 'SELECT 1 FROM deletion_requests WHERE owner_id=:o', o=m.uid) == []


def test_resubmit_of_recorded_cascade_with_wider_scope_withdraws_shared_admission(d, monkeypatch):
    m = d
    shown = preview(m, 'course', m.course.id).json()
    proof = m.deletion.admission()
    conflict = submit(m, 'course', m.course.id, shown, base_revision=shown['revision'] + 1)
    assert conflict.status_code == 409 and conflict.json()['error']['code'] == 'REVISION_CONFLICT'
    assert proof is not None and m.deletion.admission() == proof

    _crash_once(m, monkeypatch, 'course', m.course.id)
    first = _entry(m, m.course.id)
    late, = _moved_out(m, 1)
    fresh = preview(m, 'course', m.course.id).json()
    assert [room['id'] for room in fresh['moved_class_sessions']] == [late]
    reply = submit(m, 'course', m.course.id, fresh)
    # The HTTP gate masks an in-flight POST when its verification was withdrawn.
    assert reply.status_code == 503 and reply.json()['error']['code'] == 'RESULT_UNKNOWN'
    assert reply.json()['error']['retryable'] is False
    assert not m.deletion.ready and m.deploy.queue.admission() is None
    denied = preview(m, 'class_session', m.classroom.id)
    assert denied.status_code == 503 and denied.json()['error']['code'] == 'SERVICE_DISABLED'
    assert rows(m, 'SELECT 1 FROM deletion_requests WHERE owner_id=:o', o=m.uid) == []
    assert _entry(m, m.course.id) == first and first.intent.moved == ()
    assert m.deletion.reconcile()['unresolved'] == [dict(generation=first.generation, reason='ScopeExpanded')]
    assert not m.deletion.ready

    # Resolve the extra room separately, then verify that only the original list was replayed.
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        PgDeletionRepository(tx, m.uid).apply(DeletionIntent.for_scope(m.uid, 'class_session', UUID(late)), None, 0)
    assert not m.deletion.reconcile()['unresolved'] and m.deletion.ready
    assert status(m, first.intent.request_id)['moved_class_session_ids'] == []


def test_a_recorded_member_found_outside_the_course_is_still_erased_by_the_replay(d, monkeypatch):
    m = d
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        nearby = tx.catalog.create_course(m.semester.id, 'Synthetic nearby course')
        room = tx.catalog.create_class_session(m.course.id, 'Synthetic member')
    _crash_once(m, monkeypatch, 'course', m.course.id)
    entry = _entry(m, m.course.id)
    assert room.id in entry.intent.members and room.id not in entry.intent.moved
    # Before the replay the member sits outside the course, still on its material: what a
    # copy from before it moved back in holds. The intent named it, so it is erased.
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        tx.catalog.move_class_session(room.id, room.revision, nearby.id)
    report = m.deletion.reconcile()
    assert report['unresolved'] == [] and report['applied'] and m.deletion.ready
    # Read as the owner (this fixture's app mounts no catalog routes): the course it sits in stays.
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        assert tx.catalog.get_course(nearby.id).id == nearby.id
        with pytest.raises(Gone):
            tx.catalog.get_class_session(room.id)
    request = one(m, 'SELECT id FROM deletion_requests WHERE owner_id=:o AND scope_id=:s', o=m.uid, s=m.course.id)['id']
    assert status(m, request)['moved_class_session_ids'] == []


def test_course_replay_at_moved_limit_allows_a_recorded_member_outside(d, monkeypatch):
    m = d
    moved, = _moved_out(m, 1)
    monkeypatch.setattr('classroom_web.infrastructure.deletion_repository.MOVED_CLASS_SESSIONS_LIMIT', 1)
    _crash_once(m, monkeypatch, 'course', m.course.id)
    intent = _entry(m, m.course.id).intent
    assert intent.moved == (UUID(moved),) and m.classroom.id in intent.members
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        nearby = tx.catalog.get_class_session(UUID(moved)).course_id
        tx.catalog.move_class_session(m.classroom.id, m.classroom.revision, nearby)
    report = m.deletion.reconcile()
    assert report['unresolved'] == [] and report['applied'] and m.deletion.ready
    assert _snapshot(m, intent.request_id) == [moved]
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        assert tx.catalog.get_course(nearby).id == nearby
        with pytest.raises(Gone):
            tx.catalog.get_class_session(m.classroom.id)
        with pytest.raises(Gone):
            tx.catalog.readable_class_session(UUID(moved))


def test_a_child_course_replay_never_closes_a_classroom_the_semester_did_not_name(d, monkeypatch):
    m = d
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        child = tx.catalog.create_course(m.semester.id, 'Synthetic child course')
        tx.catalog.create_class_session(child.id, 'Synthetic child member')
    _crash_once(m, monkeypatch, 'semester', m.semester.id)
    # Before the replay the child course moves to another semester, and a classroom made in it
    # afterwards moves on with the child's material. The semester never named that classroom.
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        other = tx.catalog.create_semester('Synthetic other semester')
        beyond = tx.catalog.create_course(other.id, 'Synthetic beyond course')
        late = tx.catalog.create_class_session(child.id, 'Synthetic late room')
        tx.catalog.move_course(child.id, tx.catalog.get_course(child.id).revision, other.id)
        tx.catalog.move_class_session(late.id, late.revision, beyond.id)
    report = m.deletion.reconcile()
    assert [entry['reason'] for entry in report['unresolved']] == ['ScopeExpanded'] and not report['applied']
    assert not m.deletion.ready
    assert rows(m, 'SELECT 1 FROM deletion_requests WHERE owner_id=:o', o=m.uid) == []
    # Revoked on its own, the classroom no longer widens the child; the replay completes and
    # the shared service opens again for the tests that follow.
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        PgDeletionRepository(tx, m.uid).apply(DeletionIntent.for_scope(m.uid, 'class_session', late.id), None, 0)
    report = m.deletion.reconcile()
    assert report['unresolved'] == [] and report['applied'] and m.deletion.ready

def test_the_kept_list_cannot_be_changed(d):
    m = d
    _moved_out(m, 1)
    deletion = submit(m, 'course', m.course.id, preview(m, 'course', m.course.id).json()).json()
    for statement in ('UPDATE deletion_moved_snapshots SET class_session_ids=ARRAY[]::uuid[]',
                      'DELETE FROM deletion_moved_snapshots'):
        with pytest.raises(sa.exc.DBAPIError):
            with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
                tx.connection.execute(sa.text(statement))
    # A second, different list for the same request is refused.
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        repo = PgDeletionRepository(tx, m.uid)
        repo.keep_moved(UUID(deletion['id']), tuple(UUID(room) for room in deletion['moved_class_session_ids']))
        with pytest.raises(Exception, match='another moved list'):
            repo.keep_moved(UUID(deletion['id']), ())


def test_the_ledger_holds_the_largest_cascade_entry(deploy):
    bucket = 'int-fix-large-' + uuid4().hex
    deploy.services.ledger.client().create_bucket(Bucket=bucket)
    owner = uuid4()
    largest = DeletionIntent.for_scope(owner, 'semester', uuid4(), members=[uuid4() for _ in range(4999)],
                                       courses=[uuid4()], moved=[uuid4() for _ in range(5000)])
    entry = ledger_store(deploy.services, bucket).append(largest)
    assert entry.intent == largest
    raw = deploy.services.ledger.client().get_object(Bucket=bucket, Key=f'ledger/v1/{entry.generation:020d}.json')['Body'].read()
    assert len(raw) > 262144
    assert ledger_store(deploy.services, bucket).entries()[-1].intent == largest


def test_stating_a_witness_voids_a_closure_taken_before_it(d):
    queue = d.deploy.queue
    earlier = queue.close_admission()
    queue.witness(d.deploy.ledger.head())
    # A verifier that closed before the statement may have read the previous witness.
    assert not queue.open_admission(earlier) and not d.deletion.ready
    assert not d.deletion.reconcile(witness=d.deploy.ledger.head())['unresolved'] and d.deletion.ready


def test_a_witness_stated_by_another_verifier_meanwhile_is_the_one_verified(d, monkeypatch):
    from classroom_web.domain.deletion import LedgerCorrupt
    queue, head = d.deploy.queue, d.deploy.ledger.head()
    close, calls = queue.close_admission, []

    def close_after_another_statement():
        calls.append(1)
        if len(calls) == 2:
            # Between this verifier's statement and its final closure, another one states a
            # head the ledger does not reach (it lost its newest entries).
            queue.witness((head[0] + 1, '0' * 64))
        return close()

    monkeypatch.setattr(queue, 'close_admission', close_after_another_statement)
    with pytest.raises(LedgerCorrupt):
        d.deletion.reconcile(witness=head)
    assert not d.deletion.ready and queue.admission() is None
    monkeypatch.undo()
    assert not d.deletion.reconcile(witness=head)['unresolved'] and d.deletion.ready
