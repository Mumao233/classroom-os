"""Live classroom pages and immutable revisions in the authenticated owner's transaction."""
from uuid import UUID, uuid4

from ..application.media import fingerprint
from ..domain.auth import AuthRejected
from ..domain.data import RevisionConflict
from .media_repository import PgMediaRepository
from .operations_repository import PgOperationsRepository
from .task_sources import PgTaskSources


_VERSIONS = """
SELECT s.id,s.class_session_id,s.asset_id,s.created_at,v.id AS version_id,v.revision,
       v.created_at AS updated_at,v.start_ms,v.end_ms,v.title,v.rotation,v.removed,
       a.sha256 AS content_sha256,s.current_version_id
FROM media_assets a JOIN slides s ON (a.owner_id,a.id)=(s.owner_id,s.asset_id)
JOIN slide_versions v ON (v.owner_id,v.slide_id)=(s.owner_id,s.id)
WHERE s.owner_id=:owner
"""
_CURRENT = " AND v.id=s.current_version_id"


def _view(row):
    return dict(id=str(row['id']), asset_id=str(row['asset_id']), version_id=str(row['version_id']),
                class_session_id=str(row['class_session_id']), revision=row['revision'],
                title=row['title'], start_ms=row['start_ms'], end_ms=row['end_ms'],
                rotation=row['rotation'], removed=row['removed'],
                created_at=row['created_at'].isoformat(), updated_at=row['updated_at'].isoformat())


def _source(row):
    return dict(source_id=row['id'], revision_id=row['version_id'], asset_id=row['asset_id'],
                class_session_id=row['class_session_id'], current_revision_id=row['current_version_id'],
                rotation=row['rotation'], content_sha256=row['content_sha256'], start_ms=row['start_ms'],
                end_ms=row['end_ms'], title=row['title'], visible_at=row['updated_at'])


def _integral_times(body):
    """An OpenAPI integer may arrive as 1000.0 or 2e3: exact integral values become ints before
    hashing and storage, fractional ones stay floats and are refused by ``_append``."""
    if not isinstance(body, dict):
        return body
    out = dict(body)
    for field in ('start_ms', 'end_ms'):
        value = out.get(field)
        if type(value) is float and value.is_integer() and abs(value) <= 2**53:
            out[field] = int(value)
    return out


class PgSlideRepository:
    def __init__(self, tx):
        self.tx = tx
        self.media = PgMediaRepository(tx, tx.catalog.owner_id)

    def _class(self, classroom):
        PgTaskSources(self.tx.connection, self.media.owner_id).authorize(classroom, {'schema_version': 1})

    def _row(self, slide_id, version_id=None):
        sql = _VERSIONS + ' AND s.id=:id' + (_CURRENT if version_id is None else ' AND v.id=:version')
        row = self.media.execute(sql, id=slide_id, version=version_id).mappings().one_or_none()
        if row is None:
            raise AuthRejected('NOT_FOUND', 404)
        return row

    def _asset(self, classroom, asset):
        # Match the full attachment identity before returning upload state.
        row = self.media.execute("""SELECT status,access_revoked_at,deleted_at,
                (expires_at<=clock_timestamp() OR hard_expire_at<=clock_timestamp()) AS expired
            FROM media_assets WHERE owner_id=:owner AND class_session_id=:room AND id=:id
            AND kind='slide' AND mime_type LIKE 'image/%' FOR SHARE""",
            room=classroom, id=asset).mappings().one_or_none()
        if (row is None or row['access_revoked_at'] or row['deleted_at'] or row['expired']
                or row['status'] in ('delete_pending','delete_failed','deleted')):
            raise AuthRejected('NOT_FOUND', 404)
        if row['status'] != 'committed':
            raise AuthRejected('SOURCE_UNAVAILABLE', 409)

    def _append(self, slide, version, revision, values):
        start, end = values['start_ms'], values['end_ms']
        if (type(start) is not int or not 0 <= start < 2**63
                or (end is not None and (type(end) is not int or not start <= end < 2**63))
                or '\x00' in values['title']):
            raise AuthRejected('VALIDATION_FAILED', 422)
        self.media.execute("""INSERT INTO slide_versions
            (id,owner_id,slide_id,revision,title,start_ms,end_ms,rotation,removed)
            VALUES(:version,:owner,:slide,:revision,:title,:start,:end,:rotation,:removed)""",
            version=version, slide=slide, revision=revision, title=values['title'],
            start=start, end=end, rotation=values['rotation'], removed=values['removed'])

    def create(self, classroom_id, body, key):
        body = _integral_times(body)
        self._class(classroom_id)
        self._asset(classroom_id, UUID(body['asset_id']))
        digest = fingerprint({'class_session_id': str(classroom_id), 'body': body})
        receipt = self.media.receipt('createSlide', key, digest, require_v4=False)
        if receipt:
            return _view(self._row(receipt['resource_id'], UUID(receipt['response_body']['version_id'])))
        slide, version = uuid4(), uuid4()
        self.media.execute("""INSERT INTO slides(id,owner_id,class_session_id,asset_id,current_version_id)
            VALUES(:id,:owner,:room,:asset,:version)""", id=slide, room=classroom_id,
            asset=UUID(body['asset_id']), version=version)
        self._append(slide, version, 1, dict(body, rotation='0', removed=False))
        self.media.remember('createSlide', key, digest, 'slide', slide, {'version_id': str(version)}, 201)
        return _view(self._row(slide, version))

    def update(self, slide_id, body, key):
        body = _integral_times(body)
        first = self._row(slide_id)
        self._class(first['class_session_id'])
        self._asset(first['class_session_id'], first['asset_id'])
        digest = fingerprint({'slide_id': str(slide_id), 'body': body})
        receipt = self.media.receipt('updateSlide', key, digest, require_v4=False)
        if receipt:
            return _view(self._row(slide_id, UUID(receipt['response_body']['version_id'])))
        # Lock the pointer separately: if another writer advanced it while we
        # waited, the following statement must see the newly committed version.
        locked = self.media.execute("""SELECT current_version_id FROM slides
            WHERE owner_id=:owner AND id=:id FOR UPDATE""", id=slide_id).scalar_one_or_none()
        if locked is None:
            raise AuthRejected('NOT_FOUND', 404)
        current = self._row(slide_id, locked)
        if current['revision'] != body['base_revision']:
            raise RevisionConflict(current['revision'])
        values = {field: body.get(field, current[field]) for field in ('start_ms','end_ms','title','removed')}
        delta = {'left': -90, 'right': 90, None: 0}[body.get('rotate')]
        values['rotation'] = str((int(current['rotation']) + delta) % 360)
        version = uuid4()
        self._append(slide_id, version, current['revision'] + 1, values)
        self.media.execute('UPDATE slides SET current_version_id=:version WHERE owner_id=:owner AND id=:id',
                           version=version, id=slide_id)
        self.media.remember('updateSlide', key, digest, 'slide', slide_id, {'version_id': str(version)}, 200)
        return _view(self._row(slide_id, version))

    def list(self, classroom_id, limit=50, cursor=None):
        pages = PgOperationsRepository(self.tx)
        scope = ['listSlides', str(classroom_id), 'start_ms,id']
        start, after = -1, UUID(int=0)
        if cursor is not None:
            stamp, identity = pages.page_anchor(cursor, scope)
            start, after = int(stamp), UUID(identity)
        self._class(classroom_id)
        rows = self.media.execute(_VERSIONS + _CURRENT + """
            AND s.class_session_id=:room AND (v.start_ms,s.id)>(:start,:after)
            ORDER BY v.start_ms,s.id LIMIT :limit""",
            room=classroom_id, start=start, after=after, limit=limit+1).mappings().all()
        next_cursor = None
        if len(rows) > limit:
            last = rows[limit-1]
            next_cursor = pages.page_cursor(scope, last['start_ms'], last['id'])
        return {'items': [_view(row) for row in rows[:limit]], 'next_cursor': next_cursor}

    def source_versions(self, classroom_id, seen_sources=None):
        self._class(classroom_id)
        refs = seen_sources or []
        query = _VERSIONS + """ AND s.class_session_id=:room AND NOT v.removed
            AND EXISTS (SELECT FROM slide_versions live WHERE live.id=s.current_version_id AND NOT live.removed)"""
        params = {'room': classroom_id}
        if refs:
            if any(ref['kind'] != 'slide_version' for ref in refs):
                raise AuthRejected('SOURCE_UNAVAILABLE', 409)
            params['versions'] = [UUID(ref['revision_id']) for ref in refs]
            query += ' AND v.id=ANY(:versions)'
        else:
            query += _CURRENT
        query += ' ORDER BY v.start_ms,s.id,v.id'
        if not refs:
            # Twelve aliases fit an interactive snapshot. A thirteenth proves
            # overflow so the caller can reject the preview without truncation.
            query += ' LIMIT 13'
        rows = self.media.execute(query + ' FOR SHARE OF a,s', **params).mappings().all()
        if refs:
            expected = {(ref['id'], ref['revision_id']): ref['content_sha256'] for ref in refs}
            if len({ref['id'] for ref in refs}) != len(refs):
                raise AuthRejected('VALIDATION_FAILED', 422)
            if len(rows) != len(refs) or any((str(r['id']), str(r['version_id'])) not in expected for r in rows):
                raise AuthRejected('NOT_FOUND', 404)
            if any(expected[str(r['id']), str(r['version_id'])] != r['content_sha256'] for r in rows):
                raise AuthRejected('SOURCE_CHANGED', 409)
        return [_source(row) for row in rows]

    def source_version(self, classroom_id, source_id, revision_id):
        self._class(classroom_id)
        # Hiding a page from future selection preserves an existing citation.
        # The media/ancestor policies still gate every read of its frozen version.
        row = self.media.execute(_VERSIONS + """ AND s.class_session_id=:room AND s.id=:slide
            AND v.id=:version AND NOT v.removed
            FOR SHARE OF a,s""", room=classroom_id, slide=source_id, version=revision_id).mappings().one_or_none()
        if row is None:
            raise AuthRejected('NOT_FOUND', 404)
        return _source(row)
