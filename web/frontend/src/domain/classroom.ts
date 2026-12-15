import type { components } from '../generated/openapi';
import { isClassComplete, type PresentedFlows } from './flows';

/** Pure PR-10a classroom logic: no DOM, network, storage or runtime imports. */
type S = components['schemas'];

export function preparationQuotaLines(quota: S['QuotaView']): string[] {
  const asr = quota.buckets.find(bucket => bucket.kind === 'asr_month_ms');
  const interaction = quota.buckets.find(bucket => bucket.kind === 'interactive_month_count');
  const lines = [
    asr ? `本月转写额度剩余约 ${Math.floor(asr.remaining / 60000)} 分钟` : '暂无本月转写额度信息',
    interaction ? `本月问答与解释额度剩余 ${interaction.remaining} 次` : '暂无本月问答与解释额度信息',
  ];
  // A disabled group covers every member. An enabled group can still have paused services.
  if (!quota.asr_enabled) lines.push('新的转写请求已暂停');
  if (!quota.ai_enabled) lines.push('新的 AI 请求已暂停');
  return lines;
}

// ---------------------------------------------------------------- transcript timeline

/** One live segment as projected from transcript events (shape owned by the capture runtime). */
export type LiveSegmentInput = { classroomId: string; streamId: string; segmentId: string; sequence: number; revision: number; text: string; status: 'partial' | 'final'; startMs: number | null; endMs: number | null; segmentRevisionId?: string | null; versionId?: string | null };
export type TimelineEntry = { key: string; segmentId: string; status: 'partial' | 'final'; text: string; startMs: number | null; endMs: number | null; revision: number; sequence: number | null; segmentRevisionId: string | null };

/**
 * Durable server segments and live events merge by segment ID; the higher revision wins, and an
 * older or duplicate delivery never replaces a newer one. A partial is shown only while no final
 * exists for the same segment. Entries are ordered by their original time, so a late or
 * reconnect-replayed final is inserted where it belongs instead of being appended. Once a version is
 * adopted (`shown` names it), live finals of any other version are no longer part of the record.
 */
export function buildTimeline(classroomId: string, server: readonly S['TranscriptSegment'][], live: readonly LiveSegmentInput[], shown: readonly S['TranscriptVersion'][] = []): TimelineEntry[] {
  const replaced = (item: LiveSegmentInput) => !!item.versionId && shown.some(version => version.adopted) && !shown.some(version => version.id === item.versionId);
  const finals = new Map<string, TimelineEntry>();
  for (const item of server) {
    if (item.class_session_id !== classroomId || item.kind !== 'machine' || item.status !== 'final') continue;
    const previous = finals.get(item.id);
    if (!previous || item.revision > previous.revision) finals.set(item.id, { key: `final:${item.id}`, segmentId: item.id, status: 'final', text: item.text, startMs: item.start_ms, endMs: item.end_ms, revision: item.revision, sequence: null, segmentRevisionId: item.segment_revision_id });
  }
  for (const item of live) {
    if (item.classroomId !== classroomId || item.status !== 'final' || replaced(item)) continue;
    const previous = finals.get(item.segmentId);
    if (!previous || item.revision > previous.revision) finals.set(item.segmentId, { key: `final:${item.segmentId}`, segmentId: item.segmentId, status: 'final', text: item.text, startMs: item.startMs, endMs: item.endMs, revision: item.revision, sequence: item.sequence, segmentRevisionId: item.segmentRevisionId ?? null });
    else if (previous.sequence === null) previous.sequence = item.sequence;
  }
  const partials = live.filter(item => item.classroomId === classroomId && item.status === 'partial' && !finals.has(item.segmentId))
    .map(item => ({ key: `partial:${item.segmentId}`, segmentId: item.segmentId, status: 'partial' as const, text: item.text, startMs: item.startMs, endMs: null, revision: item.revision, sequence: item.sequence, segmentRevisionId: null }));
  return [...finals.values(), ...partials].sort(compareEntries);
}

function compareEntries(a: TimelineEntry, b: TimelineEntry): number {
  // Unknown time positions are never given a fabricated time; they stay after timed entries.
  if (a.startMs === null || b.startMs === null) {
    if (a.startMs !== b.startMs) return a.startMs === null ? 1 : -1;
  } else if (a.startMs !== b.startMs) return a.startMs - b.startMs;
  if (a.status !== b.status) return a.status === 'final' ? -1 : 1;
  return (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) || a.segmentId.localeCompare(b.segmentId);
}

/**
 * The thought group being spoken: the newest final segment and those before it, back to the first pause.
 * Nothing in the transcript marks one, so the pause is a product rule. One request cites at most twelve sources.
 */
export const THOUGHT_GROUP_PAUSE_MS = 1500;
export const MAX_CITED_SOURCES = 12;
export type TimedFinal = TimelineEntry & { startMs: number; endMs: number; segmentRevisionId: string };
export function currentThoughtGroup(entries: readonly TimelineEntry[]): TimedFinal[] {
  const finals = entries.filter((entry): entry is TimedFinal => entry.status === 'final' && entry.startMs !== null && entry.endMs !== null && entry.segmentRevisionId !== null && entry.text.trim() !== '');
  const group: TimedFinal[] = [];
  for (const entry of [...finals].reverse()) {
    if (group.length === MAX_CITED_SOURCES || (group[0] && group[0].startMs - entry.endMs >= THOUGHT_GROUP_PAUSE_MS)) break;
    group.unshift(entry);
  }
  return group;
}

const COVERAGE_NOTE: Record<string, string | null> = {
  unaligned_boundary_segment: '范围边界上有一段话没有说完，未纳入',
  source_has_no_classroom_time: '没有时间位置的内容未纳入',
  not_visible_at_question: '提交时还看不到的内容未纳入',
  empty_source: '没有文字的片段未纳入',
  duplicate_excerpt: '重复的内容只保留一次',
  input_budget: '内容超过一次请求的长度上限',
  entry_limit: `内容超过一次请求的 ${MAX_CITED_SOURCES} 处来源上限`,
  partial_source_coverage: '所选范围只纳入了一部分',
  no_lexical_match: '没有找到与问题用词直接对应的内容',
  // Leaving out what the chosen window does not cover is the request itself.
  outside_time_window: null,
};
/** Server coverage codes in words. Text that is not a code is shown as it is; an unknown code is not. */
export function coverageNotes(reasons: readonly string[]): string[] {
  const notes = reasons.map(reason => Object.hasOwn(COVERAGE_NOTE, reason) ? COVERAGE_NOTE[reason]! : /^[a-z0-9_]+$/.test(reason) ? '部分来源未纳入' : reason);
  return [...new Set(notes.filter((note): note is string => note !== null))];
}

export function formatClock(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '--:--';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

// ---------------------------------------------------------------- layout

export type PanelKey = 'transcript' | 'explanation' | 'qa';
export type LayoutMode = 'three' | 'two' | 'one';
/** PRD p18 initial minimum readable widths (CSS px) and the separator width counted in the container. */
export const MIN_WIDTH: Record<PanelKey, number> = { transcript: 440, explanation: 280, qa: 320 };
export const SEPARATOR_PX = 12;
export const THREE_COLUMN_MIN = 1160;
export const TWO_COLUMN_MIN = 720;
export const DEFAULT_RATIOS: Record<PanelKey, number> = { transcript: 0.44, explanation: 0.25, qa: 0.31 };
export type LayoutPrefs = { ratios: Record<PanelKey, number>; collapsed: { explanation: boolean; qa: boolean } };
export const defaultLayout = (): LayoutPrefs => ({ ratios: { ...DEFAULT_RATIOS }, collapsed: { explanation: false, qa: false } });

/** Breakpoints use the classroom container width (not the viewport) and must fit minimum widths. */
export function layoutMode(containerWidth: number): LayoutMode {
  const threeNeeds = MIN_WIDTH.transcript + MIN_WIDTH.explanation + MIN_WIDTH.qa + 2 * SEPARATOR_PX;
  if (containerWidth >= Math.max(THREE_COLUMN_MIN, threeNeeds)) return 'three';
  // The auxiliary column hosts either tab, so it needs the larger of the two minimums.
  if (containerWidth >= Math.max(TWO_COLUMN_MIN, MIN_WIDTH.transcript + Math.max(MIN_WIDTH.explanation, MIN_WIDTH.qa) + SEPARATOR_PX)) return 'two';
  return 'one';
}

/** Pixel widths for the visible three-column panels; ratios are initial values, minimums always win. */
export function columnWidths(containerWidth: number, prefs: LayoutPrefs): Record<PanelKey, number> {
  const visible = visiblePanels(prefs);
  const separators = (visible.length - 1) * SEPARATOR_PX;
  const free = Math.max(0, containerWidth - separators);
  const total = visible.reduce((sum, key) => sum + prefs.ratios[key], 0) || 1;
  const widths: Record<PanelKey, number> = { transcript: 0, explanation: 0, qa: 0 };
  for (const key of visible) widths[key] = Math.round((prefs.ratios[key] / total) * free);
  // Raise any panel below its minimum by taking width from panels that have room to spare.
  for (const key of visible) {
    let deficit = MIN_WIDTH[key] - widths[key];
    for (const donor of visible) {
      if (deficit <= 0) break;
      if (donor === key) continue;
      const spare = widths[donor] - MIN_WIDTH[donor];
      const give = Math.max(0, Math.min(spare, deficit));
      widths[donor] -= give; widths[key] += give; deficit -= give;
    }
  }
  return widths;
}

export function visiblePanels(prefs: LayoutPrefs): PanelKey[] {
  return (['transcript', 'explanation', 'qa'] as const).filter(key => key === 'transcript' || !prefs.collapsed[key]);
}

/**
 * Move the separator between two adjacent visible panels by deltaPx (keyboard or pointer). The
 * result keeps both panels at or above their minimum width and returns normalised ratios.
 */
export function moveSeparator(containerWidth: number, prefs: LayoutPrefs, left: PanelKey, right: PanelKey, deltaPx: number): LayoutPrefs {
  const widths = columnWidths(containerWidth, prefs);
  const pair = widths[left] + widths[right];
  const nextLeft = Math.min(pair - MIN_WIDTH[right], Math.max(MIN_WIDTH[left], widths[left] + deltaPx));
  const next = { ...widths, [left]: nextLeft, [right]: pair - nextLeft };
  const visible = visiblePanels(prefs);
  const sum = visible.reduce((total, key) => total + next[key], 0) || 1;
  const ratios = { ...prefs.ratios };
  for (const key of visible) ratios[key] = next[key] / sum;
  return { ...prefs, ratios };
}

/** Restores stored layout values defensively: invalid or tampered values fall back to defaults. */
export function parseLayout(raw: string | null): LayoutPrefs {
  const fallback = defaultLayout();
  if (!raw) return fallback;
  try {
    const value = JSON.parse(raw) as Partial<LayoutPrefs>;
    const ratios = value.ratios ?? fallback.ratios;
    const valid = (['transcript', 'explanation', 'qa'] as const).every(key => typeof ratios[key] === 'number' && ratios[key] > 0.05 && ratios[key] < 0.95);
    return {
      ratios: valid ? { transcript: ratios.transcript, explanation: ratios.explanation, qa: ratios.qa } : fallback.ratios,
      collapsed: { explanation: value.collapsed?.explanation === true, qa: value.collapsed?.qa === true },
    };
  } catch { return fallback; }
}

// ---------------------------------------------------------------- processing page

export type ProcessingTone = 'success' | 'info' | 'warning' | 'danger';
export type ProcessingItem = { key: string; tone: ProcessingTone; title: string; detail: string };
export type ProcessingInput = {
  session: Omit<S['ClassSession'], 'flows'> & { flows: PresentedFlows };
  /** A page-only draft can coexist with another outstanding generation or conflict. */
  unsavedEdit?: boolean;
  /** Every capture epoch's manifest, read to the last page; null while not (fully) read or after a failure. */
  manifests: readonly S['AudioManifest'][] | null;
  /** The read failed because some epoch's audio expired or was deleted (GONE): no refresh brings it back. */
  manifestsUnavailable?: boolean;
  /** Stop confirmed by the server (capture_ended_at set) versus only stopped in this page. */
  localStopPending: boolean;
  /** Chunks this device still holds that the server has not durably acknowledged. */
  localPendingChunks: number;
  /** Locally observed input loss can precede any upload, even with a complete manifest. */
  interruptedEpochs?: number;
  /** Confirmed audio whose transcription only this page asks for, and recovered audio nobody asked to transcribe. */
  localTranscription?: { waiting: boolean; recovered: number; blocked: string | null };
  tasks: readonly S['Task'][];
};
export type ProcessingAssessment = {
  items: ProcessingItem[];
  /** Every flow finished independently; never inferred from capture alone. */
  complete: boolean;
  /** Leaving is safe only for work the server has already accepted. */
  canLeaveSafely: boolean;
  leaveWarning: string | null;
  /** Known gaps that make a summary partial, shown before any request is prepared. */
  missing: string[];
  unknownTasks: S['Task'][];
};

const STOPPED: Record<string, string> = {
  QUOTA_EXCEEDED: '本月的语音识别额度已用完。', BUDGET_BLOCKED: '语音识别服务因预算限制已暂停。', SERVICE_DISABLED: '语音识别服务暂未开放。',
  PROVIDER_FAILED: '语音识别连续失败。', RESULT_UNKNOWN: '有一次语音识别请求的结果未知，可能已经计费。继续转写会再次请求，可能重复计费。',
  CONSENT_REQUIRED: '采集授权说明已更新，原来的授权不再用于转写。',
};
/** Why transcription stopped, for the code the capture session reports. */
export const transcriptionStopText = (code: string) => STOPPED[code] ?? '服务没有接受转写请求。';

const countRanges = (ranges: ReadonlyArray<{ first_seq: number; last_seq: number }>) => ranges.reduce((n, range) => n + range.last_seq - range.first_seq + 1, 0);

export function assessProcessing(input: ProcessingInput): ProcessingAssessment {
  const { session, manifests } = input;
  const items: ProcessingItem[] = [];
  const missing: string[] = [];
  const interrupted = (input.interruptedEpochs ?? 0) > 0;
  if (interrupted) {
    items.push({ key: 'input', tone: 'warning', title: '音频输入发生过中断',
      detail: `本页检测到 ${input.interruptedEpochs} 次输入中断，缺失时长待核对。此记录仅保留在当前页面，刷新后将丢失。` });
    missing.push('音频输入中断，原音可能不完整');
  }
  const stopped = session.capture_ended_at !== null;
  if (input.localStopPending || !stopped) {
    items.push({ key: 'stop', tone: 'warning', title: '停止范围尚未被服务端确认', detail: input.localStopPending ? '本机已停止采集，但服务端还没有记录停止范围。联网后请重试确认。' : '课堂仍在采集中。' });
    missing.push('停止范围尚未确认');
  } else {
    items.push({ key: 'stop', tone: 'success', title: '已停止新的采集', detail: `服务端记录的有效采集时长 ${formatClock(session.effective_capture_ms)}${session.known_gap_count ? `，已知中断 ${session.known_gap_count} 段` : ''}${session.unknown_gap_count ? `，未知缺口 ${session.unknown_gap_count} 段` : ''}。` });
  }
  if (input.localPendingChunks > 0) {
    items.push({ key: 'local', tone: 'danger', title: `本机仍有 ${input.localPendingChunks} 个音频分片待上传`, detail: '这些音频只在本机，服务器尚未接收。关闭浏览器不会继续上传，请保持页面打开直到确认。' });
    missing.push(`本机 ${input.localPendingChunks} 个分片待上传`);
  }
  const waiting = input.localTranscription?.waiting === true;
  const recovered = input.localTranscription?.recovered ?? 0;
  if (waiting) {
    items.push({ key: 'submit', tone: 'warning', title: '还有录音没有提交转写', detail: '录音已保存在服务器，由本页分段提交转写。请保持页面打开，直到全部提交。' });
    missing.push('部分录音尚未提交转写');
  }
  const blocked = input.localTranscription?.blocked ?? null;
  if (blocked !== null) {
    items.push({ key: 'blocked', tone: 'danger', title: '部分录音没有转写', detail: `${transcriptionStopText(blocked)}录音已保存在服务器。` });
    missing.push('部分录音没有转写');
  }
  if (recovered > 0) {
    items.push({ key: 'recovered', tone: 'warning', title: `恢复上传的 ${recovered} 个音频分片没有转写`, detail: '采集中断后才上传的录音只会保存，不会自动转写。转写会使用语音识别额度。' });
    missing.push(`恢复上传的 ${recovered} 个音频分片没有转写`);
  }
  // Chunk numbers restart in every capture epoch, so gaps are counted and named per epoch. Without
  // the whole list (not read, failed, or empty) the audio is never reported complete.
  const gaps = (manifests ?? []).map((item, index) => ({ index, count: countRanges(item.missing_ranges), ranges: item.missing_ranges })).filter(item => item.count > 0);
  const interval = (range: { first_seq: number; last_seq: number }) => range.first_seq === range.last_seq ? `${range.first_seq}` : `${range.first_seq}–${range.last_seq}`;
  const missingChunks = gaps.reduce((n, item) => n + item.count, 0);
  const audioListed = manifests !== null && manifests.length > 0;
  if (manifests === null) {
    if (stopped && input.manifestsUnavailable) { items.push({ key: 'manifest', tone: 'warning', title: '部分原音已过保留期限或已删除', detail: '这部分原音无法再读取，刷新也不能恢复。相关内容只能按部分范围生成总结。' }); missing.push('部分原音已不可读取'); }
    else if (stopped) { items.push({ key: 'manifest', tone: 'info', title: '暂未取得服务端音频清单', detail: '稍后刷新查看。读取完整前不会标记原音完整。' }); missing.push('服务端音频清单尚未读取'); }
  } else if (manifests.length === 0) {
    if (stopped) { items.push({ key: 'manifest', tone: 'warning', title: '服务端没有这节课的原音记录', detail: '没有可确认的原音分片，相关内容不会进入完整总结。' }); missing.push('服务端没有原音记录'); }
  } else if (missingChunks > 0) {
    // Sequence numbers restart in every epoch, so each interval is shown with its own epoch.
    const where = gaps.map(item => `${manifests.length > 1 ? `第 ${item.index + 1} 段采集` : ''}缺分片 ${item.ranges.map(interval).join('、')}（${item.count} 个）`).join('；');
    items.push({ key: 'manifest', tone: 'warning', title: `服务端记录缺少 ${missingChunks} 个分片`, detail: `${where}。缺失范围的原音尚未持久确认，相关内容不会进入完整总结。` });
    missing.push(`原音缺少 ${missingChunks} 个分片`);
  } else if (session.flows.upload === 'durable') {
    // One class-wide verdict: every epoch read without a gap and the server's upload flow durable
    // (an epoch's seal is a separate fact; a resumed-over epoch may stay unsealed).
    const known = manifests.map(item => item.audio_expires_at === null ? NaN : Date.parse(item.audio_expires_at)).filter(value => !Number.isNaN(value));
    const unknown = known.length < manifests.length;
    const earliest = known.length ? new Date(Math.min(...known)).toISOString().slice(0, 10) : null;
    // One shared, fully known deadline is stated as such; otherwise only the earliest known one, with no
    // promise about the others.
    const uniform = !unknown && new Set(known).size === 1;
    const detail = earliest === null ? '原音已持久保存，保留期限未知。'
      : uniform ? `原音保留至 ${earliest}，到期后不能再播放或重新识别。`
        : `已知最早到期的原音保留至 ${earliest}；${unknown ? '部分段落的保留期限未知；' : ''}到期的部分不能再播放或重新识别。`;
    items.push({ key: 'manifest', tone: 'success', title: manifests.length > 1 ? `服务端已确认全部 ${manifests.length} 段采集的原音分片` : '服务端已确认全部原音分片', detail });
  }
  if (manifests?.some(item => item.unknown_provider_ranges.length > 0)) items.push({ key: 'provider', tone: 'warning', title: '部分音频送达转写服务的结果不明', detail: '这部分不会自动重发，以免重复计费。' });
  // The class-wide upload flow is the server's own verdict: until it is durable the material stays partial.
  if (stopped && !input.localStopPending && input.localPendingChunks === 0 && session.flows.upload !== 'durable' && audioListed && missingChunks === 0) {
    items.push({ key: 'upload', tone: 'warning', title: '服务端仍有原音未持久确认', detail: '服务端的上传状态尚未变为已确认。确认前只能按部分范围生成总结。' });
    missing.push('部分原音尚未持久确认');
  }
  const asr = session.flows.asr;
  if (asr === 'succeeded') items.push({ key: 'asr', tone: 'success', title: '转写已完成', detail: '正式字幕已保存。' });
  else if (asr === 'failed' || asr === 'unknown') { items.push({ key: 'asr', tone: asr === 'failed' ? 'danger' : 'warning', title: asr === 'failed' ? '转写失败' : '转写结果未知', detail: '未完成的部分不会自动重新识别。' }); missing.push('转写未完成'); }
  else { items.push({ key: 'asr', tone: 'info', title: asr === 'idle' ? '转写未开始' : '转写仍在处理', detail: '可以等待，也可以对已有内容生成部分范围总结。' }); missing.push('转写仍在处理'); }
  const sync = session.flows.sync;
  if (sync !== 'synced') {
    const [title, detail] = {
      conflict: ['有版本冲突待处理', '请对照版本后再决定如何处理。'],
      failed: ['同步失败', '请检查提交结果和当前权限。'],
      local_only: ['仍有内容未同步', '本设备有加密草稿待提交。'],
      syncing: ['同步中', '正在等待服务端确认。'],
      editing: ['当前页面有未保存的修改', '请在原编辑器中保存后再关闭页面。'],
      unconfirmed: ['同步状态待核对', '联网后请核对提交结果和本设备上的草稿。'],
    }[sync];
    items.push({ key: 'sync', tone: sync === 'failed' || sync === 'conflict' ? 'danger' : 'warning', title, detail });
  }
  const unknownTasks = input.tasks.filter(task => task.state === 'unknown');
  for (const task of unknownTasks) items.push({ key: `task:${task.id}`, tone: 'warning', title: '有任务结果未知，可能已计费', detail: '请先核对结果，系统不会自动重试。' });
  const failed = input.tasks.filter(task => task.state === 'failed');
  if (failed.length) items.push({ key: 'failed', tone: 'danger', title: `${failed.length} 个任务失败`, detail: '失败任务保留原记录。' });
  // All five flows (AI included) plus every task: a queued, running, failed or unknown task is unfinished work.
  const unfinishedTasks = input.tasks.filter(task => task.state === 'queued' || task.state === 'running' || task.state === 'failed' || task.state === 'unknown' || task.state === 'cancel_requested');
  const complete = !input.unsavedEdit && stopped && !input.localStopPending && input.localPendingChunks === 0 && !waiting && recovered === 0 && blocked === null && isClassComplete(session.flows)
    && unfinishedTasks.length === 0 && audioListed && missingChunks === 0 && !interrupted;
  // The server does not tell which stored audio was never transcribed: only this page knows, until it is closed.
  const undecided = recovered > 0 || blocked !== null;
  const unsavedEdit = input.unsavedEdit || sync === 'editing';
  const canLeaveSafely = !unsavedEdit && stopped && !input.localStopPending && input.localPendingChunks === 0 && !waiting && !undecided;
  const captureWarning = input.localPendingChunks > 0 ? `本机仍有 ${input.localPendingChunks} 个音频分片未上传，离开或关闭页面可能丢失。`
    : input.localStopPending ? '停止范围尚未被服务端确认，离开前请先重试确认。'
      : waiting ? '还有录音没有提交转写，离开或关闭页面后这部分不会继续转写。'
        : undecided ? '部分录音还没有转写。录音已保存在服务器，但关闭或刷新后，本页不再显示哪些录音没有转写，也不能再从这里转写它们。' : null;
  const leaveWarning = unsavedEdit ? (captureWarning ?? '') + '这节课还有修改仅保留在当前页面。请先保存再关闭。' : captureWarning;
  return { items, complete, canLeaveSafely, leaveWarning, missing, unknownTasks };
}

/** The later calls of a summary in several batches. They are parts of their root, not requests of their own. */
export const batchMembers = (tasks: readonly S['Task'][]) => new Set(tasks.flatMap(task => (task.batch_tasks ?? []).flatMap(batch => batch.task_id !== null && batch.task_id !== task.id ? [batch.task_id] : [])));

export const TASK_LABEL: Record<S['Task']['kind'], string> = {
  asr_live: '实时转写', asr_retranscribe: '重新转写', ai_question: 'AI 问答', ai_explanation: 'AI 解释', review_summary: '课堂总结', export: '导出', import: '导入', delete: '删除',
};
export const TASK_STATE_LABEL: Record<S['Task']['state'], string> = {
  queued: '排队中', running: '生成中', succeeded: '已完成', failed: '失败', unknown: '结果未知，可能已计费', cancel_requested: '正在取消', cancelled: '已取消',
};

/** Microyuan strings from the contract → readable yuan without floating-point rounding surprises. */
export function formatYuan(microyuan: string | null): string {
  if (microyuan === null || !/^(0|[1-9][0-9]*)$/.test(microyuan)) return '—';
  // Exact decimal from the integer string: at least two places, sub-cent digits kept (never rounded down).
  const padded = microyuan.padStart(7, '0');
  const yuan = padded.slice(0, -6).replace(/^0+(?=\d)/, '');
  const fraction = padded.slice(-6).replace(/0+$/, '').padEnd(2, '0');
  return `¥${yuan}.${fraction}`;
}

// ---------------------------------------------------------------- drafts

/**
 * In-memory drafts scoped by account epoch and classroom. Switching layout, panels, focus mode or
 * routes keeps them; another classroom never sees them; an account change discards the store.
 * Private text is deliberately not written to localStorage.
 */
export function createDraftStore() {
  const values = new Map<string, string>();
  // User edits only. Parts of a personal draft share a slot. A copied version, retry key or pending command is not an edit.
  const edits = new Map<string, string>();
  const listeners = new Set<() => void>();
  let version = 0;
  const notify = () => { version++; listeners.forEach(listener => listener()); };
  return {
    get: (classroomId: string, field: string) => values.get(`${classroomId}\u0000${field}`) ?? '',
    set: (classroomId: string, field: string, value: string, editedGroup?: string) => {
      const key = `${classroomId}\u0000${field}`;
      // Clearing an existing note is also an edit. A later successful save clears its marker
      // explicitly, even when the submitted field was already empty.
      if ((values.get(key) ?? '') === value && (editedGroup || !edits.has(key))) return;
      if (value) values.set(key, value); else values.delete(key);
      if (editedGroup) edits.set(key, classroomId + '\u0000' + editedGroup);
      else edits.delete(key);
      notify();
    },
    submitted: (classroomId: string, field: string, sent: string) => {
      const key = classroomId + '\u0000' + field;
      if (values.get(key) === sent && edits.delete(key)) notify();
    },
    pendingEdits: (classroomId?: string) => {
      if (!classroomId) return new Set(edits.values()).size;
      const prefix = classroomId.toLowerCase() + '\u0000';
      return new Set([...edits.values()].filter(value => value.toLowerCase().startsWith(prefix))).size;
    },
    clearClass: (classroomId: string) => {
      const prefix = classroomId.toLowerCase() + '\u0000';
      let changed = false;
      for (const fields of [values, edits]) {
        for (const key of fields.keys()) {
          if (key.toLowerCase().startsWith(prefix)) { fields.delete(key); changed = true; }
        }
      }
      if (changed) notify();
    },
    clear: () => { values.clear(); edits.clear(); notify(); },
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    version: () => version,
  };
}
export type DraftStore = ReturnType<typeof createDraftStore>;
