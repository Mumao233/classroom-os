import { useRef, useState } from 'react';
import type { components } from '../../generated/openapi';
import { ApiClientError, type ApiClient } from '../../api/client';
import { describeError, useAppData, useInvalidateAccount } from '../../features/data';
import { isDefinitiveRejection, textDigest, useClassQuestions, useClassroomShell, useDraft, useQuestion, useTasks } from '../../features/classroom';
import { TASK_LABEL, TASK_STATE_LABEL, batchMembers, formatYuan, type TimedFinal } from '../../domain/classroom';
import { Citations } from '../Citations';
import { MathText } from '../../ui/MathText';
import { PlanDialog } from './PlanDialog';
import styles from './classroom.module.css';

type S = components['schemas'];
type Scope = S['GenerationPlanRequest']['scope'];

/**
 * Prepare a frozen plan (no dispatch, no charge) and open the confirmation dialog. When the chosen range does
 * not fit one request, the plan of the part that fits is prepared; the dialog then says what is left out and
 * sends it only after its own confirmation.
 */
function usePlanFlow(classId: string) {
  const { api } = useAppData();
  const invalidate = useInvalidateAccount();
  const [plan, setPlan] = useState<{ value: S['GenerationPlan']; scope: Scope; submitted?: () => void } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<S['Task'] | null>(null);
  const prepare = async (build: () => S['GenerationPlanRequest'] | Promise<S['GenerationPlanRequest']>, submitted?: () => void) => {
    setBusy(true); setError(null); setSubmitted(null);
    try {
      const request = await build();
      let value: S['GenerationPlan'];
      try { value = await api.createPlan(classId, request, crypto.randomUUID()); }
      catch (caught) {
        if (!(caught instanceof ApiClientError) || caught.status !== 409 || caught.code !== 'CONTEXT_INSUFFICIENT' || request.accept_partial_scope) throw caught;
        value = await api.createPlan(classId, { ...request, accept_partial_scope: true }, crypto.randomUUID());
      }
      setPlan({ value, scope: request.scope, submitted });
    } catch (caught) { setError(caught); } finally { setBusy(false); }
  };
  const dialog = <PlanDialog key={plan?.value.id ?? 'none'} plan={plan?.value ?? null} scope={plan?.scope ?? 'all'} onClose={() => setPlan(null)}
    onExecuted={task => { plan?.submitted?.(); setPlan(null); setSubmitted(task); void invalidate(); }} />;
  return { prepare, dialog, error, busy, submitted };
}

const RETRYABLE = new Set<S['Task']['kind']>(['ai_question', 'ai_explanation', 'review_summary']);

/** The exact attempt to repeat: of a summary in several batches, the one whose batch failed or is unknown. */
async function attemptToRetry(api: ApiClient, task: S['Task']): Promise<string | null> {
  if ((task.batch_tasks?.length ?? 0) < 2) return task.attempt_id;
  const batch = task.batch_tasks!.find(item => item.task_id !== null && (item.state === 'failed' || item.state === 'unknown'));
  return batch ? (await api.task(batch.task_id!)).attempt_id : null;
}

/** An explicit new attempt of a failed or unknown request. The original stays as it is, with its costs. */
function RetryTask({ task }: { task: S['Task'] }) {
  const { api, online } = useAppData();
  const invalidate = useInvalidateAccount();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [gone, setGone] = useState(false);
  // Kept until a definitive answer: a lost reply is asked for again, never sent as a second attempt.
  const pending = useRef<{ key: string; body: S['RetryTask'] } | null>(null);
  const charged = task.may_have_charged || task.state === 'unknown' || task.provider_outcome === 'unknown' || task.settled_cost_microyuan !== null;
  const retry = async () => {
    setBusy(true); setError(null); setGone(false);
    try {
      if (!pending.current) {
        const attempt = await attemptToRetry(api, task);
        if (!attempt) { setGone(true); return; }
        pending.current = { key: crypto.randomUUID(), body: { reason: '用户在课堂页确认重试', confirm_duplicate_billing: charged, original_attempt_id: attempt } };
      }
      await api.retryTask(task.id, pending.current.body, pending.current.key);
      pending.current = null;
      void invalidate();
    } catch (caught) {
      if (isDefinitiveRejection(caught)) { pending.current = null; void invalidate(); }
      setError(caught);
    } finally { setBusy(false); }
  };
  return <div className={styles.stack}>
    {charged && <label className={`${styles.checkbox} ${styles.small}`}><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /><span>我知道原请求可能已收费，重试可能重复计费</span></label>}
    <div className={styles.row}><button type="button" className={styles.buttonSecondary} disabled={!online || busy || (charged && !confirmed)} onClick={() => void retry()}>{busy ? '正在提交…' : '重试'}</button></div>
    {gone && <p className={styles.small} role="status">没有可以重试的请求，请重新准备。</p>}
    {error !== null && <p className={styles.error} role="alert">{describeError(error)}</p>}
  </div>;
}

export function TaskList({ classId, kinds, emptyText }: { classId: string; kinds: ReadonlyArray<S['Task']['kind']>; emptyText: string }) {
  const tasks = useTasks(classId);
  const { api } = useAppData();
  const invalidate = useInvalidateAccount();
  const [checked, setChecked] = useState<Record<string, S['TaskReconcile'] | 'error'>>({});
  const items = (tasks.data?.items ?? []).filter(task => kinds.includes(task.kind));
  if (tasks.isPending) return <p className={styles.muted} role="status">正在读取任务…</p>;
  if (tasks.isError) return <p className={styles.error} role="alert">{describeError(tasks.error)}</p>;
  if (!items.length) return <p className={`${styles.small} ${styles.muted}`}>{emptyText}</p>;
  const reconcile = async (task: S['Task']) => {
    try { const result = await api.reconcileTask(task.id, crypto.randomUUID()); setChecked(value => ({ ...value, [task.id]: result })); void invalidate(); }
    catch { setChecked(value => ({ ...value, [task.id]: 'error' })); }
  };
  // A later batch also names its summary as parent. Only the summary itself is retried.
  const batches = batchMembers(tasks.data?.items ?? []);
  const retried = new Set((tasks.data?.items ?? []).filter(task => !batches.has(task.id)).map(task => task.parent_task_id));
  return <ul className={styles.list} data-testid="task-list">{items.map(task => {
    const result = checked[task.id];
    return <li key={task.id} className={styles.listItem} data-task-state={task.state}>
      <div><strong>{TASK_LABEL[task.kind]}</strong> · <span className={task.state === 'unknown' ? styles.toneWarning : task.state === 'failed' ? styles.toneDanger : ''}>{TASK_STATE_LABEL[task.state]}</span>
        <p className={`${styles.small} ${styles.muted}`}>费用上限 {formatYuan(task.maximum_cost_microyuan)}{task.settled_cost_microyuan ? `，已结算 ${formatYuan(task.settled_cost_microyuan)}` : ''}{task.may_have_charged && !task.settled_cost_microyuan ? '，可能已产生费用' : ''}</p>
        {result && result !== 'error' && <p className={styles.small} role="status">已核对：{TASK_STATE_LABEL[result.state]}。{result.provider_query_supported ? '' : '服务暂不支持远端查询，'}没有重新发送请求。</p>}
        {result === 'error' && <p className={styles.error} role="alert">核对失败，请稍后再试。没有重新发送请求。</p>}
        {RETRYABLE.has(task.kind) && (task.state === 'failed' || task.state === 'unknown') && (task.attempt_id !== null || task.batch_tasks) && (retried.has(task.id) ? <p className={`${styles.small} ${styles.muted}`}>已有新的重试任务。</p> : !batches.has(task.id) && <RetryTask task={task} />)}
      </div>
      {task.state === 'unknown' && <button type="button" className={styles.buttonSecondary} onClick={() => void reconcile(task)}>核对结果</button>}
    </li>;
  })}</ul>;
}

const EXPLAIN_SCOPES: Array<{ scope: Scope; label: string }> = [{ scope: 'recent30', label: '最近 30 秒' }, { scope: 'recent120', label: '最近 2 分钟' }, { scope: 'thought_group', label: '当前意群' }, { scope: 'slides', label: '课件' }];

/** One finished explanation: the whole answer and the sources it cites. */
function Explanation({ classId, questionId }: { classId: string; questionId: string }) {
  const question = useQuestion(classId, questionId);
  return <li className={styles.listItem} data-testid="explanation"><div>
    {question.isPending ? <p role="status" className={styles.muted}>正在读取解释…</p>
      : question.isError ? <p className={styles.error} role="alert">{describeError(question.error)}</p>
        : <><strong><MathText text={question.data.question}/></strong>
          <p className={styles.answer}><MathText text={question.data.answer_markdown ?? ''}/></p>
          <Citations snapshotId={question.data.source_snapshot_id} aliases={question.data.cited_source_ids} /></>}
  </div></li>;
}

/** UI-CLASS-09 on-demand explanation: a request is prepared only when the user picks a scope. */
export function ExplanationPanel({ classId, blockedReason, transcriptReason, slidesAvailable, thoughtGroup }: { classId: string; blockedReason: string | null; transcriptReason: string | null; slidesAvailable: boolean; thoughtGroup: readonly TimedFinal[] }) {
  const flow = usePlanFlow(classId);
  const tasks = useTasks(classId);
  const answers = (tasks.data?.items ?? []).filter(task => task.kind === 'ai_explanation' && task.state === 'succeeded' && task.result_id !== null)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const scopeReason = (scope: Scope) => blockedReason ?? (scope === 'slides' ? (slidesAvailable ? null : '还没有可解释的课件图片。') : transcriptReason ?? (scope === 'thought_group' && !thoughtGroup.length ? '最新的字幕没有时间位置，不能按意群解释。' : null));
  // A thought group is exactly the segments named here; the server never guesses its boundary.
  const explain = (scope: Scope) => flow.prepare(async () => ({ kind: 'ai_explanation', scope, include_images: scope === 'slides', accept_partial_scope: false,
    seen_sources: scope !== 'thought_group' ? [] : await Promise.all(thoughtGroup.map(async item => ({ kind: 'transcript_segment' as const, id: item.segmentId, revision_id: item.segmentRevisionId, content_sha256: await textDigest(item.text) }))) }));
  const notes = [...new Set(EXPLAIN_SCOPES.map(item => scopeReason(item.scope)).filter((reason): reason is string => reason !== null))];
  return <div className={styles.stack}>
    <p className={`${styles.small} ${styles.muted}`}>按需解释：选择范围后先显示将发送的内容与费用，确认后才请求。自动解释默认关闭。</p>
    <div className={styles.row} role="group" aria-label="解释范围">{EXPLAIN_SCOPES.map(item => <button key={item.scope} type="button" className={styles.buttonSecondary} disabled={scopeReason(item.scope) !== null || flow.busy}
      onClick={() => void explain(item.scope)}>解释{item.label}</button>)}</div>
    {notes.map(note => <p key={note} className={`${styles.small} ${styles.muted}`}>{note}</p>)}
    {flow.error !== null && <p className={styles.error} role="alert">{describeError(flow.error)}</p>}
    {flow.submitted && <p className={styles.small} role="status">已提交解释请求，完成后显示在下方。</p>}
    <TaskList classId={classId} kinds={['ai_explanation']} emptyText="还没有解释请求。" />
    {answers.length > 0 && <ul className={styles.list} aria-label="本节课的解释">{answers.map(task => <Explanation key={task.id} classId={classId} questionId={task.result_id!} />)}</ul>}
    {flow.dialog}
  </div>;
}

/** Questions keep their draft across layout, focus mode and navigation; drafts are per classroom. */
export function QaPanel({ classId, disabled, disabledReason }: { classId: string; disabled: boolean; disabledReason: string | null }) {
  const [draft, setDraft] = useDraft(classId, 'question');
  const { drafts } = useClassroomShell();
  const flow = usePlanFlow(classId);
  const questions = useClassQuestions(classId);
  // Explanations are stored like questions; they have their own panel.
  const tasks = useTasks(classId);
  const explanations = new Set((tasks.data?.items ?? []).filter(task => task.kind === 'ai_explanation').map(task => task.id));
  const items = (questions.data?.items ?? []).filter(item => !explanations.has(item.task_id)).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const submit = () => void flow.prepare(() => ({ kind: 'ai_question', scope: 'recent120', question: draft.trim(), seen_sources: [], include_images: false, accept_partial_scope: false }),
    () => drafts.submitted(classId, 'question', draft));
  return <div className={styles.stack}>
    <div className={styles.field}>
      <label htmlFor={`question-${classId}`}>向 AI 提问（基于最近 2 分钟的正式字幕）</label>
      <textarea id={`question-${classId}`} value={draft} maxLength={2000} onChange={event => setDraft(event.target.value, event.target.value ? 'question' : undefined)} disabled={disabled} />
      <span className={styles.hint}>草稿只保存在当前页面会话中，切换布局或页面不会丢失。</span>
    </div>
    <div className={styles.row}><button type="button" className={styles.button} disabled={disabled || flow.busy || !draft.trim()} onClick={submit}>准备发送</button></div>
    {disabled && disabledReason && <p className={`${styles.small} ${styles.muted}`}>{disabledReason}</p>}
    {flow.error !== null && <p className={styles.error} role="alert">{describeError(flow.error)}</p>}
    {flow.submitted && <p className={styles.small} role="status">问题已提交，回答完成后显示在下方。</p>}
    {questions.isError ? <p className={styles.error} role="alert">{describeError(questions.error)}</p> : items.length === 0 ? <p className={`${styles.small} ${styles.muted}`}>本节课还没有问题。</p>
      : <ul className={styles.list} aria-label="本节课的问题">{items.map(item => <li key={item.id} className={styles.listItem} data-question-state={item.state}><div>
        <strong><MathText text={item.question}/></strong>
        <p className={`${styles.small} ${item.state === 'unknown' ? styles.toneWarning : styles.muted}`}>{TASK_STATE_LABEL[item.state]}{item.understood ? ' · 已理解' : ''}</p>
        {item.answer_markdown && <p className={styles.answer}><MathText text={item.answer_markdown}/></p>}
        <Citations snapshotId={item.source_snapshot_id} aliases={item.cited_source_ids} />
      </div></li>)}</ul>}
    <TaskList classId={classId} kinds={['ai_question']} emptyText="" />
    {flow.dialog}
  </div>;
}
