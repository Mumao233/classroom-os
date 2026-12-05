"""Historical transcription evidence outlives its visibility as classroom content."""
from datetime import datetime, timezone
import json
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from classroom_web.domain.auth import AuthRejected
from classroom_web.domain.data import Resource, RevisionConflict
from classroom_web.infrastructure.qa_repository import PgQaRepository


@pytest.mark.parametrize('history', ['revoked_import', 'frozen_plan', 'started', 'ended'])
def test_prior_history_locks_language_without_a_capture_epoch(pg, owners, tree, history):
    classroom = tree.classroom.id
    with pg.db.transaction(owners.a) as tx:
        if history == 'revoked_import':
            sources = PgQaRepository(tx)
            imported = sources.add_source(classroom, kind='transcript_segment', object_id=uuid4(),
                                          text='Synthetic imported transcript', origin='import')
            sources.revoke_source(imported.source_id)
            assert tx.connection.scalar(text('SELECT count(*) FROM qa_sources WHERE id=:id'),
                                        dict(id=imported.source_id)) == 0
        elif history == 'frozen_plan':
            # A historical plan can outlast its audio or its confirmation window.
            tx.connection.execute(text("""INSERT INTO generation_plans
                (id,owner_id,class_session_id,kind,plan_hash,request,config,created_at,expires_at,
                 audio_manifest,audio_manifest_sha256)
                VALUES(:id,:owner,:classroom,'asr_retranscribe',:hash,'{}','{}',
                       now()-interval '1 day',now()-interval '23 hours','{}',:hash)"""),
                dict(id=uuid4(), owner=owners.a.owner_id, classroom=classroom, hash='a'*64))
        else:
            tx.catalog._cas(Resource.CLASS_SESSION, classroom, tree.classroom.revision,
                            **{history + '_at': datetime.now(timezone.utc)})

    with pg.db.transaction(owners.a) as tx:
        before = tx.catalog.get_class_session(classroom)
        assert tx.connection.scalar(text('SELECT count(*) FROM capture_epochs WHERE class_session_id=:id'),
                                    dict(id=classroom)) == 0
        with pytest.raises(AuthRejected) as caught:
            tx.catalog.update_class_session(classroom, before.revision, title='Rejected title', language='en')
        assert (caught.value.code, caught.value.status) == ('CLASS_LANGUAGE_LOCKED', 409)
        assert tx.catalog.get_class_session(classroom) == before
        # A writer that bypasses the PATCH path meets the same rule in the database.
        with pytest.raises(DBAPIError, match='classroom language is frozen'), tx.connection.begin_nested():
            tx.connection.execute(text('''UPDATE class_sessions SET language=:language, revision=revision+1
                WHERE owner_id=:owner AND id=:id'''), dict(language='zh' if before.language != 'zh' else 'en',
                                                          owner=owners.a.owner_id, id=classroom))
        assert tx.catalog.get_class_session(classroom) == before
        accepted = tx.catalog.update_class_session(classroom, before.revision,
                                                  title='Synthetic title', language=before.language)
        assert accepted.title == 'Synthetic title' and accepted.language == before.language
        with pytest.raises(RevisionConflict) as stale:
            tx.catalog.update_class_session(classroom, before.revision, language='zh')
        assert stale.value.current_revision == accepted.revision
    with pg.db.transaction(owners.b) as tx:
        assert tx.connection.scalar(text('SELECT classroom_web_catalog_has_history(:id)'), dict(id=classroom)) is False


def test_import_with_only_archived_segments_locks_the_language(pg, owners):
    with pg.db.transaction(owners.a) as tx:
        semester = tx.catalog.create_semester('Synthetic import semester')
        course = tx.catalog.create_course(semester.id, 'Synthetic import course')
        locked, free = (tx.catalog.create_class_session(course.id, title).id for title in ('archived', 'empty'))
    with pg.admin.begin() as conn:
        # Only the import columns matter here; the transfer that owns the task has its own tests.
        conn.execute(text('SET LOCAL session_replication_role=replica'))
        for classroom, revisions in ((locked, [dict(id='r', segments=[dict(text='合成')])]), (free, [dict(id='r', segments=[])])):
            conn.execute(text("""INSERT INTO portable_imported_classrooms
                (class_session_id,owner_id,task_id,original_id,original_sha256,snapshot,id_map)
                VALUES(:id,:owner,:task,:alias,:sha,CAST(:snapshot AS jsonb),'{}')"""),
                dict(id=classroom, owner=owners.a.owner_id, task=uuid4(), alias=uuid4().hex, sha='a'*64,
                     snapshot=json.dumps(dict(session=dict(revisions=revisions)))))
    with pg.db.transaction(owners.a) as tx:
        check = text('SELECT classroom_web_catalog_has_history(:id)')
        assert tx.connection.scalar(check, dict(id=locked)) is True
        assert tx.connection.scalar(check, dict(id=free)) is False
    with pg.admin.begin() as conn:  # Their task does not exist, so later restores must not meet these rows.
        conn.execute(text('DELETE FROM portable_imported_classrooms WHERE class_session_id IN (:a,:b)'), dict(a=locked, b=free))


def test_catalog_definers_hold_only_scoped_column_grants(pg):
    with pg.admin.connect() as conn:
        def allowed(role, table, column, privilege):
            return conn.scalar(text('SELECT has_column_privilege(:role,:table,:column,:privilege)'),
                               dict(role=role, table='public.' + table, column=column, privilege=privilege))

        writer = 'classroom_web_profile_writer'
        reader = 'classroom_web_catalog_history'
        runtime = 'classroom_web_runtime'
        assert allowed(writer, 'users', 'profile', 'UPDATE')
        assert allowed(reader, 'qa_sources', 'kind', 'SELECT')
        assert not allowed(reader, 'qa_source_versions', 'text', 'SELECT')
        assert not allowed(reader, 'generation_plans', 'request', 'SELECT')
        assert allowed(reader, 'portable_imported_classrooms', 'snapshot', 'SELECT')
        assert not allowed(reader, 'portable_imported_classrooms', 'id_map', 'SELECT')
        assert not allowed(writer, 'users', 'normalized_email', 'SELECT')
        assert not allowed(writer, 'mfa_credentials', 'state', 'SELECT')
        assert conn.scalar(text("""SELECT has_function_privilege('classroom_web_runtime',
            'classroom_web_catalog_session(text)','EXECUTE')""")) is False
        assert not allowed(writer, 'users', 'password_hash', 'SELECT')
        assert not allowed(writer, 'users', 'role', 'UPDATE')
        assert not allowed(runtime, 'users', 'profile', 'UPDATE')
        assert not allowed(runtime, 'capture_consent_texts', 'body', 'INSERT')
        for role in (writer, reader):
            assert conn.scalar(text("SELECT pg_has_role(:runtime,:role,'MEMBER')"),
                               dict(runtime=runtime, role=role)) is False
