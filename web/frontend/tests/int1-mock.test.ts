import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { components } from '../src/generated/openapi';
import { createMockBackend } from '../src/mock/backend';
import { meta } from '../src/mock/fixtures';

type S = components['schemas'];
const ENDED = 'c0000000-0000-4000-8000-000000000001';

describe('INT-1 mock follows contract 0.5.0', () => {
  function rig() {
    const backend = createMockBackend({ now: () => '2026-10-28T08:00:00Z' });
    let n = 0;
    const call = (method: string, path: string, body?: unknown) => backend.handle('A', method, path, new URLSearchParams(), body, `44444444-4444-4444-8444-${String(++n).padStart(12, '0')}`)!;
    const code = (reply: { body: unknown }) => (reply.body as S['Error']).error?.code;
    const prepare = (request: Partial<S['GenerationPlanRequest']>) => call('POST', `/class-sessions/${ENDED}/generation-plans`, { scope: 'all', seen_sources: [], include_images: false, accept_partial_scope: false, ...request }).body as S['GenerationPlan'];
    const finish = (plan: S['GenerationPlan']) => {
      const task = call('POST', `/generation-plans/${plan.id}/execute`, { plan_sha256: plan.plan_sha256, confirmed_destination_revision: plan.destination.configuration_revision, confirm_send: true, confirm_images: plan.contains_images, confirm_partial_scope: true, confirm_original_snapshot: false }).body as S['Task'];
      return backend.advanceTask('A', task.id, 'succeeded')!;
    };
    return { backend, call, code, prepare, finish };
  }

  it('result_id of every successful AI task opens the promised object', () => {
    const { call, prepare, finish } = rig();
    for (const request of [{ kind: 'ai_question', question: '为什么？' }, { kind: 'ai_explanation', scope: 'recent120' }] as const) {
      const task = finish(prepare(request));
      const question = call('GET', `/questions/${task.result_id}`).body as S['Question'];
      expect(question).toMatchObject({ id: task.result_id, task_id: task.id, state: 'succeeded' });
      const snapshot = call('GET', `/source-snapshots/${question.source_snapshot_id}`).body as S['SourceSnapshot'];
      expect(snapshot.items.map(item => item.alias)).toEqual(expect.arrayContaining(question.cited_source_ids));
    }
    const summary = finish(prepare({ kind: 'review_summary' }));
    const document = call('GET', `/review-documents/${summary.result_id}`).body as S['ReviewDocument'];
    expect(document).toMatchObject({ id: summary.result_id, kind: 'summary' });
    expect(call('GET', `/review-revisions/${document.candidate_revision_ids[0]}`).status).toBe(200);
  });

  it('an explanation takes only its four scopes, without a question or stray images', () => {
    const { call, code } = rig();
    const base = { kind: 'ai_explanation', seen_sources: [], include_images: false, accept_partial_scope: false };
    for (const request of [{ scope: 'all' }, { scope: 'recent30', question: '为什么？' }, { scope: 'recent30', include_images: true }])
      expect(code(call('POST', `/class-sessions/${ENDED}/generation-plans`, { ...base, ...request }))).toBe('VALIDATION_FAILED');
  });

  it('an explanation sends only the slides it names', () => {
    const { backend, call, code, prepare } = rig();
    const store = backend.classroomStore('A');
    const slide = store.slides.find(item => item.class_session_id === ENDED)!;
    const other = { ...slide, id: '76000000-0000-4000-8000-000000000002', version_id: '76100000-0000-4000-8000-000000000002', start_ms: 50_000 };
    store.slides.push(other);
    const request = { kind: 'ai_explanation', scope: 'slides', include_images: true } as const;
    const all = prepare(request).source_snapshot!.source_refs;
    expect(all).toHaveLength(2);
    const named = all.find(ref => ref.id === other.id)!;
    expect(prepare({ ...request, seen_sources: [named] }).source_snapshot!.items).toMatchObject([{ alias: 'S1', source_id: other.id }]);
    expect(code(call('POST', `/class-sessions/${ENDED}/generation-plans`, { ...request, accept_partial_scope: false, seen_sources: [{ ...named, content_sha256: '0'.repeat(64) }] }))).toBe('SOURCE_CHANGED');
  });

  it('interactive requests cite at most twelve sources and say so', () => {
    const { backend, call, code, prepare } = rig();
    const store = backend.classroomStore('A');
    const line = store.segments.find(item => item.class_session_id === ENDED)!;
    for (let n = 0; n < 12; n++) {
      const tail = `0000000001${String(n).padStart(2, '0')}`;
      store.segments.push({ ...line, id: `73000000-0000-4000-8000-${tail}`, segment_revision_id: `73100000-0000-4000-8000-${tail}`, text: `第 ${n} 段（合成）`, start_ms: 60_000 + n * 1000, end_ms: 60_500 + n * 1000 });
    }
    const request = { kind: 'ai_question', scope: 'all', question: '为什么？' } as const;
    expect(code(call('POST', `/class-sessions/${ENDED}/generation-plans`, { ...request, seen_sources: [], include_images: false, accept_partial_scope: false }))).toBe('CONTEXT_INSUFFICIENT');
    const snapshot = prepare({ ...request, accept_partial_scope: true }).source_snapshot!;
    expect(snapshot.items.map(item => item.alias)).toEqual(Array.from({ length: 12 }, (_, n) => `S${n + 1}`));
    expect(snapshot).toMatchObject({ scope_complete: false });
  });

  it('the preview snapshot opens before anything is sent, and default questions open from the list', () => {
    const { call, prepare } = rig();
    const plan = prepare({ kind: 'ai_question', question: '为什么？' });
    expect(call('GET', `/source-snapshots/${plan.source_snapshot!.id}`).status).toBe(200);
    const questions = (call('GET', '/questions').body as { items: S['Question'][] }).items;
    expect(questions).toHaveLength(3);
    for (const question of questions) for (const path of [`/questions/${question.id}`, `/source-snapshots/${question.source_snapshot_id}`]) expect(call('GET', path).status, path).toBe(200);
  });

  it('a task known only from an event still opens its question and snapshot', () => {
    const { backend, call } = rig();
    const id = '6a000000-0000-4000-8000-000000000001';
    backend.projectTask('A', { id, classId: ENDED, state: 'unknown', revision: 1, mayHaveCharged: true });
    const task = backend.advanceTask('A', id, 'succeeded')!;
    expect(call('GET', `/questions/${task.result_id}`).body).toMatchObject({ task_id: id, state: 'succeeded' });
    expect(call('GET', `/source-snapshots/${task.source_snapshot_id}`).status).toBe(200);
  });

  it('a slide has one digest, its image bytes, whatever its rotation', () => {
    const { backend, call, prepare } = rig();
    const slide = backend.classroomStore('A').slides.find(item => item.class_session_id === ENDED)!;
    const asset = backend.classroomStore('A').assets.find(item => item.id === slide.asset_id)!;
    call('PATCH', `/slides/${slide.id}`, { base_revision: slide.revision, rotate: 'right' });
    const snapshot = prepare({ kind: 'ai_explanation', scope: 'slides', include_images: true }).source_snapshot!;
    expect(snapshot.source_refs.map(ref => ref.content_sha256)).toEqual([asset.sha256]);
    expect(snapshot.items).toMatchObject([{ content_sha256: asset.sha256, rotation: '90' }]);
    // The slide starts at 0:40 and has no end.
    expect(snapshot).toMatchObject({ start_ms: 40_000, end_ms: null });
  });

  it('frozen text is refused once a source is gone, and kept when it was only revised', () => {
    const { backend, call, code, finish } = rig();
    // The same key replays the receipt of the first prepare.
    const prepareAgain = () => backend.handle('A', 'POST', `/class-sessions/${ENDED}/generation-plans`, new URLSearchParams(), { kind: 'ai_question', scope: 'all', question: '为什么？', seen_sources: [], include_images: false, accept_partial_scope: false }, '55555555-5555-4555-8555-555555555555')!;
    const plan = prepareAgain().body as S['GenerationPlan'];
    const task = finish(plan);
    const reads = [`/source-snapshots/${plan.source_snapshot!.id}`, `/generation-plans/${plan.id}`, `/questions/${task.result_id}`];
    const store = backend.classroomStore('A');
    const id = plan.source_snapshot!.source_refs[0].id;
    store.segmentHistory.push(store.segments.find(item => item.id === id)!);
    store.segments = store.segments.map(item => item.id === id ? { ...item, segment_revision_id: '73100000-0000-4000-8000-0000000000aa', text: '修订后（合成）' } : item);
    for (const path of reads) expect(call('GET', path).status, path).toBe(200);
    store.segments = store.segments.filter(item => item.id !== id);
    for (const reply of [...reads.map(path => call('GET', path)), call('PATCH', `/questions/${task.result_id}`, { base_revision: 2, understood: true }), prepareAgain()]) {
      expect([reply.status, code(reply)]).toEqual([404, 'SOURCE_UNAVAILABLE']);
      expect(JSON.stringify(reply.body)).not.toContain('特征');
    }
    expect((call('GET', '/questions').body as { items: S['Question'][] }).items.map(item => item.id)).not.toContain(task.result_id);
  });

  it('capture needs agreement to exactly the texts Meta publishes', () => {
    const { call, code } = rig();
    const created = call('POST', '/class-sessions', { course_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', title: '合成' }).body as S['ClassSession'];
    const consents = meta.capture_consents;
    const body = { device_id: 'a2000000-0000-4000-8000-000000000001', microphone_consent_version: consents.microphone.version, recovery_consent_version: consents.recovery.version, asr_consent_version: consents.asr.version, confirm_takeover: false, expected_lease_id: null };
    for (const name of ['microphone_consent_version', 'recovery_consent_version', 'asr_consent_version']) {
      const reply = call('POST', `/class-sessions/${created.id}/capture/acquire`, { ...body, [name]: 'mock-old-0' });
      expect([reply.status, code(reply)]).toEqual([403, 'CONSENT_REQUIRED']);
    }
    expect(call('POST', `/class-sessions/${created.id}/capture/acquire`, body).status).toBeLessThan(300);
  });

  it('positive source examples carry the digest of their own excerpt', () => {
    const examples = JSON.parse(readFileSync(resolve(process.cwd(), '../../docs/web-alpha/architecture/contracts/examples.json'), 'utf8'));
    const found: string[] = [];
    const visit = (value: unknown) => {
      if (typeof value !== 'object' || value === null) return;
      const item = value as Record<string, unknown>;
      if (typeof item.excerpt === 'string' && typeof item.excerpt_sha256 === 'string') { found.push(item.excerpt); expect(item.excerpt_sha256).toBe(createHash('sha256').update(item.excerpt, 'utf8').digest('hex')); }
      Object.values(item).forEach(visit);
    };
    for (const example of examples.cases) if (example.expected_valid) visit(example.value);
    expect(found.length).toBeGreaterThan(1);
  });
});
