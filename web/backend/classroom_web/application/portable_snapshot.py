"""Read owner-authorized classroom snapshots for the provider-free export worker."""
from contextlib import contextmanager
from itertools import count, groupby

from PIL import Image, UnidentifiedImageError

from .media import identifier, stored
from ..domain.auth import AuthRejected
from ..domain.data import Resource
from ..domain.media import ObjectUnavailable
from ..domain.portable import PORTABLE_V21, canonical_hash
from ..domain.portable_export import ArchiveAsset, ArchiveClassroom


def scope_members(life, tx, scope, scope_id):
    if scope == 'class_session':
        return (tx.catalog.readable_class_session(scope_id).id,)
    if scope == 'account':
        if scope_id != life.owner:
            raise AuthRejected('NOT_FOUND', 404)
    elif scope == 'course':
        tx.catalog._load(Resource.COURSE, scope_id, share=True)
    else:
        raise AuthRejected('VALIDATION_FAILED', 422)
    rows = life.rows('''SELECT s.id FROM class_sessions s
        JOIN courses c ON (s.owner_id,s.course_id)=(c.owner_id,c.id)
        JOIN semesters t ON (c.owner_id,c.semester_id)=(t.owner_id,t.id)
        WHERE s.owner_id=:owner AND s.deleted_at IS NULL AND c.deleted_at IS NULL AND t.deleted_at IS NULL
            AND classroom_web_qa_class_live(s.id)
            AND (CAST(:course AS uuid) IS NULL OR s.course_id=:course)
        ORDER BY s.id LIMIT :limit''', course=scope_id if scope == 'course' else None,
        limit=PORTABLE_V21.files // 2 + 1).all()
    if len(rows) > PORTABLE_V21.files // 2:
        raise AuthRejected('CAPACITY_EXCEEDED', 413)
    if not rows:
        raise AuthRejected('SOURCE_UNAVAILABLE', 409)
    return tuple(row['id'] for row in rows)


class ExportSnapshot:
    def __init__(self, transfers, owner, pulse):
        self.transfers = transfers
        self.owner = owner
        self.pulse = pulse

    @contextmanager
    def _open_media(self, asset_id, original):
        self.pulse()
        with self.transfers._transaction(self.owner) as (_, repo, _):
            pinned = stored(repo.asset(asset_id, available=True))
            if pinned != original:
                raise AuthRejected('SOURCE_CHANGED', 409)
        with self.transfers._spool() as output:
            for offset in range(0, pinned.byte_length, 1_000_000):
                try:
                    block = self.transfers.media.store.read(
                        pinned, offset, min(pinned.byte_length - 1, offset + 999_999))
                except ObjectUnavailable:
                    raise AuthRejected('STORAGE_UNAVAILABLE', 503) from None
                output.write(block)
            output.seek(0)
            yield output

    def _read(self, classroom_id):
        with self.transfers._transaction(self.owner) as (life, repo, _):
            clazz = repo.tx.catalog.readable_class_session(classroom_id)
            history = life.rows('''SELECT snapshot,id_map FROM portable_imported_classrooms
                WHERE owner_id=:owner AND class_session_id=:id''', id=classroom_id).one_or_none()
            sources = life.rows('''SELECT s.id,s.start_ms,s.end_ms,v.text,v.revision,v.content_sha256
                FROM qa_sources s JOIN qa_source_versions v
                  ON (s.owner_id,s.id,s.current_revision_id)=(v.owner_id,v.source_id,v.id)
                WHERE s.owner_id=:owner AND s.class_session_id=:id AND s.kind='transcript_segment'
                AND classroom_web_current_transcript(s.owner_id,s.class_session_id,s.origin,s.id,:adopted)
                ORDER BY s.id LIMIT 513''', id=classroom_id, adopted=clazz.adopted_transcript_version_id).all()
            images = life.rows('''SELECT id FROM media_assets
                WHERE owner_id=:owner AND class_session_id=:id AND kind='slide' AND status='committed'
                AND access_revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())
                ORDER BY id LIMIT :limit''', id=classroom_id, limit=PORTABLE_V21.files + 1).all()
            notes = life.rows('''SELECT d.id,d.title,d.revision AS document_revision,r.body_markdown,r.personal_note,r.revision,r.source_snapshot_id
                FROM review_documents d JOIN review_revisions r
                    ON (d.owner_id,d.id,coalesce(d.latest_personal_revision_id,d.adopted_revision_id))=
                       (r.owner_id,r.document_id,r.id)
                WHERE d.owner_id=:owner AND d.class_session_id=:id ORDER BY d.id LIMIT 513''',
                id=classroom_id).all()
            if max(len(sources), len(notes)) > 512 or len(images)>PORTABLE_V21.files:
                raise AuthRejected('CAPACITY_EXCEEDED', 413)
            evidence = {}
            for note in notes:
                if note['source_snapshot_id'] is not None:
                    evidence[note['id']] = life.rows('''SELECT source_id,revision_id,frozen_text,source_hash AS content_sha256
                        FROM source_items WHERE owner_id=:owner AND snapshot_id=:id ORDER BY source_key''',
                        id=note['source_snapshot_id']).all()
                    if not evidence[note['id']]:
                        raise AuthRejected('SOURCE_UNAVAILABLE', 409)
            available = {row['id']: repo.asset(row['id'], available=True) for row in images}
            versions = life.rows('''SELECT s.id,s.asset_id,v.id AS version_id,v.title,v.start_ms,v.end_ms,
                    v.rotation,v.removed,v.revision
                FROM slides s JOIN slide_versions v ON (s.owner_id,s.id)=(v.owner_id,v.slide_id)
                WHERE s.owner_id=:owner AND s.class_session_id=:id AND s.asset_id=ANY(:assets)
                ORDER BY s.id,v.revision LIMIT :limit''', id=classroom_id,
                assets=list(available), limit=PORTABLE_V21.files + 1).all()
            if len(versions) > PORTABLE_V21.files:
                raise AuthRejected('CAPACITY_EXCEEDED', 413)
        return clazz, history, sources, available, notes, evidence, versions

    def read(self, classroom_id, *, allow_missing, include_images=True):
        self.pulse()
        clazz, history, sources, images, notes, evidence, versions = self._read(classroom_id)
        session, media, mappings = {}, [], {}
        if history is not None:
            session = history['snapshot']['session']
            media = history['snapshot']['media']
            mappings = history['id_map']
            native = set(mappings.get('native_slides', {}))
            if native:
                # Pages the import restored as native slides are exported from their live versions
                # below; the archived copy would repeat them and outlive an edit or a revocation.
                pages = [page for page in session.get('slides', ()) if page.get('id') in native]
                paths = {item.get('path') for page in pages for item in (*page.get('versions', ()), page)}
                session['slides'] = [page for page in session.get('slides', ()) if page.get('id') not in native]
                media = [item for item in media if not (item['kind'] == 'image' and item.get('original_path') in paths)]
        session.update(id=clazz.id.hex, title=clazz.title)
        session.setdefault('created_at', clazz.created_at.isoformat())
        self._refresh_segments(session, mappings.get('segments', {}), sources)
        self._refresh_notes(session, mappings.get('review', {}), notes, evidence)
        dependencies = {('media', identity) for identity in images}
        dependencies.update(('transcript', row['id']) for row in sources)
        dependencies.update(('transcript', item['source_id']) for selection in evidence.values() for item in selection)
        by_path = {}
        used = set()
        aliases = {item['id'] for item in media if item['kind'] == 'image'}
        alias_numbers = count()

        def next_alias():
            alias = next(f'P{number:04d}' for number in alias_numbers if f'P{number:04d}' not in aliases)
            aliases.add(alias)
            return alias

        if not include_images:
            self._append_slides(session, versions, images, next_alias, None, by_path, used)
            session['web_media'] = [dict(id=image_id.hex, mime_type=asset['mime_type'],
                                         sha256=asset['sha256'], byte_length=asset['byte_length'])
                                    for image_id,asset in images.items()]
            return ArchiveClassroom(session, (), ()), dependencies
        for item in media:
            if item['kind'] != 'image':
                item.pop('archive_path', None)
                item['availability'] = 'not_included'
                continue
            link = mappings.get('slides', {}).get(item['original_path'])
            image_id = identifier(link['id']) if link else None
            asset = images.get(image_id)
            if asset is None:
                item.pop('archive_path', None)
                item['availability'] = 'missing'
                if not allow_missing:
                    raise AuthRejected('SOURCE_UNAVAILABLE', 409)
                continue
            if asset['sha256'] != item['sha256']:
                raise AuthRejected('SOURCE_CHANGED', 409)
            used.add(image_id)
            by_path[item['archive_path']] = self._asset(item['archive_path'], asset)
        self._append_slides(session, versions, images, next_alias, media, by_path, used)
        for image_id, asset in images.items():
            if image_id in used:
                continue
            extension = {'image/jpeg': 'jpg', 'image/png': 'png'}.get(asset['mime_type'])
            if extension is None or asset['byte_length'] > PORTABLE_V21.part_bytes:
                raise AuthRejected('SOURCE_UNAVAILABLE', 409)
            alias = next_alias()
            original = f'slides/{image_id.hex}.{extension}'
            path = f'assets/{asset["sha256"]}.{extension}'
            member = self._asset(path, asset)
            try:
                with member.open_stream() as source, Image.open(source) as probe:
                    width, height = probe.size
            except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
                raise AuthRejected('SOURCE_UNAVAILABLE', 409) from None
            row = dict(id=alias, path=original, version=asset['revision'], mime_type=asset['mime_type'],
                       sha256=asset['sha256'], width=width, height=height)
            session.setdefault('web_images', []).append(row)
            media.append(dict(kind='image', id=alias, version=row['version'], sha256=row['sha256'],
                              original_path=original, archive_path=path, availability='available', size=member.size))
            by_path.setdefault(path, member)
        return ArchiveClassroom(session, tuple(media), tuple(by_path.values())), dependencies

    def _append_slides(self, session, versions, images, next_alias, media, by_path, used):
        for _, revisions in groupby(versions, key=lambda row: row['id']):
            alias = next_alias()
            history = []
            for row in revisions:
                asset = images[row['asset_id']]
                extension = {'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp'}[asset['mime_type']]
                original = f'slides/{row["version_id"].hex}.{extension}'
                history.append(dict(id=alias, path=original, version=row['revision'], sha256=asset['sha256'],
                    mime_type=asset['mime_type'], title=row['title'], rotation=int(row['rotation']),
                    removed=row['removed'], start=row['start_ms']/1000,
                    end=None if row['end_ms'] is None else row['end_ms']/1000))
                used.add(row['asset_id'])
                if media is not None:
                    # The existing v2.1 interchange reader supports PNG/JPEG and
                    # classroom offsets up to seven days. Reading exports preserve
                    # the original metadata even outside these archive limits.
                    if extension == 'webp' or max(row['start_ms'], row['end_ms'] or 0) > 604800000:
                        raise AuthRejected('SOURCE_UNAVAILABLE', 409)
                    path = f'assets/{asset["sha256"]}.{extension}'
                    by_path.setdefault(path, self._asset(path, asset))
                    media.append(dict(kind='image', id=alias, version=row['revision'], sha256=asset['sha256'],
                        original_path=original, archive_path=path, availability='available', size=asset['byte_length']))
            current = history.pop()
            session.setdefault('slides', []).append(dict(current, versions=history))

    @staticmethod
    def _refresh_segments(session, mappings, sources):
        visible = {str(row['id']): row for row in sources}
        mapped = {row['id'] for row in mappings.values() if 'revision_id' in row}
        if not mapped.issubset(visible):
            raise AuthRejected('SOURCE_UNAVAILABLE', 409)
        for inherited in session.get('segments', ()):
            link = mappings.get(inherited['id'])
            current = visible.get(link['id']) if link else None
            if current is None or current['text'] == inherited['text']:
                continue
            original = dict(inherited)
            session.setdefault('revisions', []).append(
                dict(id='imported-' + current['id'].hex, segments=[original]))
            inherited.update(text=current['text'],
                             version=original.get('version', 0) + current['revision'] - 1)
            if 'content_hash' in inherited:
                inherited['content_hash'] = canonical_hash({k:v for k,v in inherited.items() if k != 'content_hash'})
        web = session.setdefault('web_transcript', [])
        for inherited in web:
            link = mappings.get(inherited['id'])
            current = visible.get(link['id']) if link else None
            if current is not None and inherited['sha256'] != current['content_sha256']:
                inherited.update(text=current['text'], version=inherited['version'] + current['revision'] - 1,
                                 sha256=current['content_sha256'])
        web.extend(dict(id=row['id'].hex, text=row['text'], start_ms=row['start_ms'], end_ms=row['end_ms'],
                        version=row['revision'], sha256=row['content_sha256'])
                   for row in sources if str(row['id']) not in mapped)

    @staticmethod
    def _refresh_notes(session, mappings, notes, evidence):
        native = {identity:row['id'] for identity,row in mappings.items() if row.get('native')}
        # Existing import rows written before this flag are recognized by the
        # native Review document with their mapped identity.
        web = session.setdefault('web_notes', [])
        by_key = {'web_note:' + entry['id']: entry for entry in web}
        visible_ids = {str(row['id']) for row in notes}
        if set(native.values()) - visible_ids:
            raise AuthRejected('SOURCE_UNAVAILABLE', 409)
        archived_web = {mappings[key]['id']: entry for key,entry in by_key.items() if key in mappings}
        archived_legacy = {row['id']:key for key,row in mappings.items() if key.startswith(('cards:', 'notes:'))}
        for row in notes:
            review_id = str(row['id'])
            inherited = archived_web.get(review_id)
            current = dict(title=row['title'], body=row['body_markdown'], personal_note=row['personal_note'])
            if inherited is not None:
                inherited.update(current, version=inherited['version'] + row['revision'] - 1)
                continue
            legacy = archived_legacy.get(review_id)
            if legacy is not None and row['document_revision'] <= 2:
                continue
            selected = [dict(source_id=item['source_id'].hex, revision_id=item['revision_id'].hex,
                             frozen_text=item['frozen_text'], content_sha256=item['content_sha256'])
                        for item in evidence.get(row['id'], ())]
            if legacy:
                current['legacy_review_key'] = legacy
            web.append(dict(id=row['id'].hex, version=row['revision'], evidence=selected, **current))

    def _asset(self, path, asset):
        return ArchiveAsset(path, asset['byte_length'], asset['sha256'],
                            lambda: self._open_media(asset['id'], stored(asset)))
