"""Current catalog DTOs and their owner-scoped SQL sources."""
from sqlalchemy import text

from ..domain.data import Gone, RevisionConflict
from .qa_repository import _stamp


LIVE_SEMESTERS = """
    SELECT e.* FROM semesters e
    WHERE e.owner_id=:owner AND e.deleted_at IS NULL AND NOT classroom_web_tombstoned('semester',e.id)
"""
LIVE_COURSES = f"""
    SELECT c.* FROM courses c
    JOIN ({LIVE_SEMESTERS}) e ON (e.owner_id,e.id)=(c.owner_id,c.semester_id)
    WHERE c.deleted_at IS NULL AND NOT classroom_web_tombstoned('course',c.id)
"""
LIVE_CLASSES = """
    SELECT s.*, (SELECT CASE WHEN count(*)=0 THEN s.started_at ELSE min(epoch.wall_started_at) END
           FROM capture_epochs epoch
           WHERE (epoch.owner_id,epoch.class_session_id)=(s.owner_id,s.id)) AS effective_start
    FROM class_sessions s WHERE s.owner_id=:owner AND s.deleted_at IS NULL AND classroom_web_qa_class_live(s.id)
"""
COURSE_ROWS = f"""
    SELECT c.*, counts.class_session_count, counts.last_class_session_at
    FROM ({LIVE_COURSES}) c
    CROSS JOIN LATERAL (
        SELECT count(*) AS class_session_count, max(s.effective_start) AS last_class_session_at
        FROM ({LIVE_CLASSES}) s WHERE s.course_id=c.id
    ) counts
"""
MATERIAL_ROWS = f"""
    SELECT m.* FROM course_material_versions m
    JOIN ({LIVE_COURSES}) c ON (c.owner_id,c.id)=(m.owner_id,m.course_id)
    WHERE NOT classroom_web_tombstoned('course_material_version',m.id)
"""


def class_rows(selected):
    """Hydrate the selected page (or one detail) with the original class_view flows."""
    return f"""
        SELECT p.*, capture.*, gaps.*, chunks.upload,
            (SELECT state FROM asr_streams WHERE owner_id=p.owner_id AND class_session_id=p.id
                ORDER BY created_at DESC,id DESC LIMIT 1) AS asr,
            (SELECT state FROM tasks WHERE owner_id=p.owner_id AND class_session_id=p.id
                AND kind IN ('ai_question','ai_explanation','review_summary')
                ORDER BY created_at DESC,id DESC LIMIT 1) AS ai
        FROM ({selected}) p
        CROSS JOIN LATERAL (
            SELECT max(e.wall_ended_at) AS ended, max(s.hard_expire_at) AS expiry,
                sum(coalesce(e.end_sample,s.last_sample)) AS samples,
                bool_or(e.status='recording') AS recording,bool_or(e.status='paused') AS paused
            FROM capture_epochs e JOIN capture_epoch_state s ON (s.owner_id,s.epoch_id)=(e.owner_id,e.id)
            WHERE e.owner_id=p.owner_id AND e.class_session_id=p.id
        ) capture
        CROSS JOIN LATERAL (
            SELECT count(*) FILTER(WHERE kind='known_missing') AS known,
                count(*) FILTER(WHERE kind='unknown') AS unknown
            FROM capture_gaps WHERE owner_id=p.owner_id AND class_session_id=p.id
        ) gaps
        CROSS JOIN LATERAL (
            SELECT CASE WHEN count(*)=0 THEN 'pending'
                WHEN bool_and(a.status='committed') THEN 'durable'
                WHEN bool_or(a.status IN ('staging','verified')) THEN 'uploading' ELSE 'failed' END AS upload
            FROM audio_chunks c JOIN media_assets a ON (a.owner_id,a.id)=(c.owner_id,c.asset_id)
            WHERE c.owner_id=p.owner_id AND c.class_session_id=p.id
        ) chunks
    """


def _base(row):
    return dict(id=str(row['id']), revision=row['revision'], created_at=_stamp(row['created_at']),
                updated_at=_stamp(row.get('updated_at', row['created_at'])))


def semester_view(row):
    return dict(_base(row), name=row['name'], academic_year=row['academic_year'],
                starts_on=_stamp(row['start_date']), ends_on=_stamp(row['end_date']),
                archived=row['archived_at'] is not None)


def course_view(row):
    return dict(_base(row), semester_id=str(row['semester_id']), name=row['name'],
                english_name=row['english_name'] or '', language=row['language'], teacher=row['teacher'] or '',
                room=row['room'] or '', color_token=row['color_token'], icon_token=row['icon_key'],
                archived=row['archived_at'] is not None, class_session_count=row['class_session_count'],
                last_class_session_at=_stamp(row['last_class_session_at']))


def material_view(row):
    return dict(_base(row), course_id=str(row['course_id']), syllabus=row['syllabus'],
                glossary=row['glossary'], language=row['language'], content_sha256=row['content_sha256'])


def class_view(row):
    capture = ('recording' if row['recording'] else 'paused' if row['paused']
               else 'ended' if row['ended'] is not None else 'idle')
    transcript = row['adopted_transcript_version_id']
    return dict(_base(row), course_id=str(row['course_id']), title=row['title'], language=row['language'],
                started_at=_stamp(row['effective_start']), audio_expires_at=_stamp(row['expiry'] or row['audio_expires_at']),
                capture_ended_at=_stamp(row['ended'] or row['ended_at']) if capture == 'ended' else None,
                adopted_transcript_version_id=str(transcript) if transcript else None,
                flows=dict(capture=capture, upload=row['upload'], asr=row['asr'] or 'idle',
                           ai=row['ai'] or 'idle', sync='synced'),
                effective_capture_ms=int(row['samples'] or 0)//16,
                known_gap_count=row['known'], unknown_gap_count=row['unknown'], deleted_at=None)


PROJECTIONS = {
    'semester': (LIVE_SEMESTERS, semester_view),
    'course': (COURSE_ROWS, course_view),
    'class_session': (LIVE_CLASSES, class_view),
    'course_material_version': (MATERIAL_ROWS, material_view),
}


def catalog_detail(tx, kind, resource_id, revision=None):
    source, project = PROJECTIONS[kind]
    query = f'SELECT * FROM ({source}) live WHERE id=:id'
    if kind == 'class_session':
        query = class_rows(query)
    row = tx.connection.execute(text(query), dict(owner=tx.catalog.owner_id, id=resource_id)).mappings().one_or_none()
    if row is None:
        # The live query hid the row. Distinguish a missing/foreign ID from an
        # owner's tombstone, including one left after physical cleanup.
        loads = {'semester': tx.catalog.get_semester, 'course': tx.catalog.get_course,
                 'class_session': tx.catalog.get_class_session, 'course_material_version': tx.catalog.get_material}
        loads[kind](resource_id)
        raise Gone('resource or bound ancestor revoked')
    if revision is not None and revision != row['revision']:
        raise RevisionConflict(row['revision'])
    return project(row)
