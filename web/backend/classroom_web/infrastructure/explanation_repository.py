"""On-demand explanation plans use Question results and immutable classroom sources."""
from uuid import UUID

from ..domain.auth import AuthRejected
from ..domain.qa import ContextSelection, QaRejected, SlideEntry, input_token_bound
from .capture_repository import PgCaptureRepository
from .qa_repository import PgQaRepository
from .slide_repository import PgSlideRepository


def _slide_entry(index, row, owner_id):
    return SlideEntry(alias=f'S{index}', owner_id=owner_id, **{key: row[key] for key in
        ('class_session_id', 'source_id', 'revision_id', 'asset_id', 'content_sha256',
         'start_ms', 'end_ms', 'rotation')})


def frozen_slides(tx, snapshot):
    slide_ids = snapshot['scope'].get('slide_ids', [])
    versions = snapshot['source_ids']
    if len(slide_ids) != len(versions) or not 1 <= len(versions) <= 12:
        raise QaRejected('SOURCE_UNAVAILABLE', 409)
    repository = PgSlideRepository(tx)
    try:
        return tuple(_slide_entry(i, repository.source_version(snapshot['class_session_id'],
            UUID(identity), version), tx.catalog.owner_id)
            for i, (identity, version) in enumerate(zip(slide_ids, versions), 1))
    except AuthRejected:
        raise QaRejected('SOURCE_UNAVAILABLE', 404) from None


class PgExplanationRepository(PgQaRepository):
    task_kind = 'ai_explanation'

    @staticmethod
    def transcript_filter(classroom):
        return f"(s.kind='transcript_segment' AND {PgQaRepository.transcript_filter(classroom)})"

    def freeze_request(self, request, config):
        scope = request.get('scope')
        prompts = dict(recent30='请解释最近 30 秒的课堂转写。', recent120='请解释最近 120 秒的课堂转写。',
                       thought_group='请解释所选正式转写片段的意群。', slides='请解释所选课堂课件。')
        if (request.get('kind') != self.task_kind or scope not in prompts
                or request.get('include_images') is not (scope == 'slides')):
            raise QaRejected('UNSUPPORTED_SCOPE', 422)
        if 'question' in request:
            raise QaRejected('VALIDATION_FAILED', 422)
        if not config['billing_required'] or config['destination']['provider'] not in ('fake', 'mock'):
            raise QaRejected('SERVICE_DISABLED', 503)
        return dict(request, question=prompts[scope], prompt_version='int5-explanation-1')

    def prepare_selection(self, classroom, request, config, asked_at):
        scope, seen = request['scope'], request.get('seen_sources', [])
        if scope == 'thought_group':
            if (not seen or any(item['kind'] != 'transcript_segment' for item in seen)
                    or len({item['id'] for item in seen}) != len(seen)):
                raise QaRejected('SOURCE_UNAVAILABLE', 409)
            # The explicitly selected, currently adopted final segments supply
            # the boundary. No wall-clock duration implies a thought group.
            selection, anchor = super().prepare_selection(classroom, dict(request, scope='all',
                start_ms=None, end_ms=None), config, asked_at)
            entries = selection.entries
            if any(entry.source.start_ms is None or entry.source.end_ms is None for entry in entries):
                raise QaRejected('SOURCE_UNAVAILABLE', 409)
            start = min(entry.source.start_ms for entry in entries)
            end = max(entry.source.end_ms for entry in entries)
            if request.get('start_ms', start) != start or request.get('end_ms', end) != end:
                raise QaRejected('SOURCE_UNAVAILABLE', 409)
            return selection, anchor
        if scope != 'slides':
            if any(item['kind'] != 'transcript_segment' for item in seen):
                raise QaRejected('UNSUPPORTED_SCOPE', 422)
            timeline_end = (0 if 'anchor_ms' in request else
                            PgCaptureRepository(self.tx, self.owner_id).timeline_end(classroom.id))
            return super().prepare_selection(classroom, request, config, asked_at, timeline_end=timeline_end)
        if any(key in request for key in ('start_ms', 'end_ms')):
            raise QaRejected('UNSUPPORTED_SCOPE', 422)
        try:
            rows = PgSlideRepository(self.tx).source_versions(classroom.id, seen)
        except AuthRejected as error:
            raise QaRejected(error.code, error.status) from None
        if not rows:
            raise QaRejected('SOURCE_UNAVAILABLE', 409)
        if len(rows) > 12:
            raise QaRejected('CONTEXT_INSUFFICIENT', 409)
        entries = tuple(_slide_entry(i, row, self.owner_id) for i, row in enumerate(rows, 1))
        bound = input_token_bound(self.prompt(request), entries, purpose=self.task_kind)
        if bound > config['input_token_budget']:
            raise QaRejected('CONTEXT_INSUFFICIENT', 409)
        return ContextSelection(entries=entries, token_bound=bound, scope_complete=True, reasons=()), request.get('anchor_ms')

    def selection_changed(self, snapshot_id, class_id):
        snapshot = self._snapshot_row(snapshot_id)
        if snapshot['scope']['scope'] != 'slides':
            return super().selection_changed(snapshot_id, class_id)
        return self._rows('''SELECT EXISTS (SELECT FROM slide_versions v JOIN slides s
            ON s.owner_id=v.owner_id AND s.id=v.slide_id WHERE s.owner_id=:owner
            AND v.id=ANY(:ids) AND s.current_version_id<>v.id) AS changed''',
            ids=snapshot['source_ids']).one()['changed']
