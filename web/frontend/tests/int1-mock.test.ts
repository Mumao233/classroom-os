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
    for (const request of [{ kind: 'ai_question', question: '为什么？' }, { kind: 'ai_explanation' }] as const) {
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
    const { backend, call, code, prepare, finish } = rig();
    const plan = prepare({ kind: 'ai_question', question: '为什么？' });
    const task = finish(plan);
    const reads = [`/source-snapshots/${plan.source_snapshot!.id}`, `/generation-plans/${plan.id}`, `/questions/${task.result_id}`];
    const store = backend.classroomStore('A');
    const id = plan.source_snapshot!.source_refs[0].id;
    store.segmentHistory.push(store.segments.find(item => item.id === id)!);
    store.segments = store.segments.map(item => item.id === id ? { ...item, segment_revision_id: '73100000-0000-4000-8000-0000000000aa', text: '修订后（合成）' } : item);
    for (const path of reads) expect(call('GET', path).status, path).toBe(200);
    store.segments = store.segments.filter(item => item.id !== id);
    for (const path of reads) {
      const reply = call('GET', path);
      expect(code(reply), path).toBe('SOURCE_UNAVAILABLE');
      expect(JSON.stringify(reply.body)).not.toContain('特征');
    }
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
