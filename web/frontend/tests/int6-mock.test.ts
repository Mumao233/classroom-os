import { describe, expect, it } from 'vitest';
import type { components } from '../src/generated/openapi';
import { createMockBackend } from '../src/mock/backend';

type S = components['schemas'];
const ENDED = 'c0000000-0000-4000-8000-000000000001';

describe('INT-6 mock: AI results and explicit retries', () => {
  function rig() {
    const backend = createMockBackend({ now: () => '2026-10-28T08:00:00Z' });
    let n = 0;
    const call = (method: string, path: string, body?: unknown, account: 'A' | 'B' = 'A') => backend.handle(account, method, path, new URLSearchParams(), body, `33333333-3333-4333-8333-${String(++n).padStart(12, '0')}`)!;
    const ask = (request: Partial<S['GenerationPlanRequest']>) => {
      const plan = call('POST', `/class-sessions/${ENDED}/generation-plans`, { scope: 'recent120', seen_sources: [], include_images: false, accept_partial_scope: false, ...request }).body as S['GenerationPlan'];
      return { plan, task: call('POST', `/generation-plans/${plan.id}/execute`, { plan_sha256: plan.plan_sha256, confirmed_destination_revision: plan.destination.configuration_revision, confirm_send: true, confirm_images: false, confirm_partial_scope: true, confirm_original_snapshot: false }).body as S['Task'] };
    };
    const task = (id: string) => call('GET', `/tasks/${id}`).body as S['Task'];
    return { backend, call, ask, task };
  }

  it('a finished explanation links its task, answer and the sources it cites', () => {
    const { backend, call, ask, task } = rig();
    const { plan, task: sent } = ask({ kind: 'ai_explanation' });
    backend.advanceTask('A', sent.id, 'succeeded');
    const done = task(sent.id);
    const answer = call('GET', `/questions/${done.result_id}`).body as S['Question'];
    expect(answer).toMatchObject({ task_id: sent.id, source_snapshot_id: plan.source_snapshot!.id, state: 'succeeded' });
    const snapshot = call('GET', `/source-snapshots/${answer.source_snapshot_id}`).body as S['SourceSnapshot'];
    expect(answer.cited_source_ids.length).toBeGreaterThan(0);
    for (const alias of answer.cited_source_ids) expect(snapshot.items.some(item => item.alias === alias)).toBe(true);
    expect(call('GET', `/questions/${done.result_id}`, undefined, 'B').status).toBe(404);
  });

  it('a failed or unknown question gets one new attempt and keeps the original', () => {
    const { backend, call, ask, task } = rig();
    const { task: sent } = ask({ kind: 'ai_question', question: '为什么？' });
    const body = { reason: 'x', confirm_duplicate_billing: false, original_attempt_id: sent.attempt_id };
    expect(call('POST', `/tasks/${sent.id}/retry`, body).status).toBe(409);
    backend.advanceTask('A', sent.id, 'running');
    backend.advanceTask('A', sent.id, 'unknown');
    expect(call('POST', `/tasks/${sent.id}/retry`, body).status).toBe(422);
    const reply = call('POST', `/tasks/${sent.id}/retry`, { ...body, confirm_duplicate_billing: true });
    expect(reply.status).toBe(202);
    const next = reply.body as S['Task'];
    expect(next).toMatchObject({ kind: 'ai_question', parent_task_id: sent.id, state: 'queued' });
    expect(next.attempt_id).not.toBe(sent.attempt_id);
    expect(call('POST', `/tasks/${sent.id}/retry`, { ...body, confirm_duplicate_billing: true }).status).toBe(409);
    backend.advanceTask('A', next.id, 'succeeded');
    expect(task(sent.id).state).toBe('unknown');
    const answer = call('GET', `/questions/${task(next.id).result_id}`).body as S['Question'];
    expect(answer).toMatchObject({ question: '为什么？', task_id: next.id, state: 'succeeded' });
    expect(answer.cited_source_ids.length).toBeGreaterThan(0);
  });
});
