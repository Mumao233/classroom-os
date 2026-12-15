import { useEffect, useMemo, useRef, useState, type RefObject, type UIEvent } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { components } from '../../generated/openapi';
import { ApiClientError } from '../../api/client';
import { ALPHA_BETA } from '../../app/access';
import { NoteTitle, RevisionMark } from './NoteMarks';
import {
  audioState, formatMs, kindLabel, lineDiff, markdownBlocks, newestFirst, readingRevision, resolveSource, revisionRole, revisionText, roleLabel, sourceStatusText,
  type Block, type Doc, type Revision,
} from '../../domain/review';
import { coverageNotes } from '../../domain/classroom';
import { describeError, isConflict, isTransportFailure, readableCache, ReadOnlyWhile, useAppData, useCourse, useInvalidateAccount, usePreferences } from '../../features/data';
import { personalEditorAccess } from '../../features/revocation';
import { Citations } from '../Citations';
import { MathText } from '../../ui/MathText';
import { isDefinitiveRejection, useClassSession, useClassroomShell, useDraft, useMarks, useSlides } from '../../features/classroom';
import { useClassSegments, useReadingMemory, useReviewDocument, useReviewRevisions, useSourceSnapshot } from '../../features/review';
import { DataSourceNote, OfflineBanner } from '../common';
import { FeedbackLink } from '../../features/feedback/FeedbackLink';
import { autoQueueOn, readerDenied, useOfflineReview, useOfflineState, type OfflineReviewCopy } from '../../features/offline-review';
import pages from '../pages.module.css';
import styles from './review.module.css';

type S = components['schemas'];
/** A definitive rejection ends an intent: the next attempt gets a new key. A lost or ambiguous reply is replayed with the same key. */
const answered = isDefinitiveRejection;

/**
 * UI-REVIEW-04…09: one reading page for every entry (global, course, class). The reader opens the
 * adopted version, else the latest personal revision, else the newest candidate shown as such.
 * AI candidates are never adopted implicitly; every write carries base_revision.
 */
export function ReviewReader() {
  const { documentId = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const app = useAppData();
  const client = useQueryClient();
  const invalidate = useInvalidateAccount();
  const document = useReviewDocument(documentId);
  const revisions = useReviewRevisions(documentId);
  // Cached content stays readable only after a transport failure, and then read-only (no server writes).
  const doc = readableCache(document);
  const stale = document.isError || revisions.isError;
  const online = app.online && !stale;
  const session = useClassSession(doc?.class_session_id ?? '');
  const course = useCourse(session.data?.course_id ?? '', Boolean(session.data));
  const memory = useReadingMemory();
  // PR-11c: a search hit opens the exact revision it matched (`?revision=`); an id that is not among the
  // readable revisions simply falls back to the default revision, never to cached text.
  const [searchParams] = useSearchParams();
  const [selectedId, setSelectedId] = useState<string | null>(() => searchParams.get('revision'));
  // A new navigation to a revision link (e.g. another hit while this reader stays mounted) selects it;
  // navigating to the document without one (e.g. Back) returns to its default revision. A manual
  // selection holds until the next navigation.
  const linkedRevision = searchParams.get('revision');
  const [appliedLink, setAppliedLink] = useState(location.key);
  if (location.key !== appliedLink) {
    setAppliedLink(location.key);
    setSelectedId(linkedRevision);
  }
  const [showSources, setShowSources] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'warning' | 'danger'; text: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Feedback excerpts come only from the shown revision's own text (body and cards): text selected elsewhere
  // (the comparison, which shows other revisions, or the source panel, whose items can be removed on their
  // own) would be bound to a revision it does not depend on alone.
  const reading = useRef<HTMLElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [documentId]);

  const readableRevisions = readableCache(revisions);
  // The personal editor (which may hold text copied from a version) opens only on readable versions: not
  // after a refusal, and not while the re-read after one is pending.
  const editorAccess = personalEditorAccess(revisions);
  const list = useMemo(() => [...(readableRevisions?.items ?? [])].sort(newestFirst), [readableRevisions]);
  const opening = doc ? readingRevision(doc, list) : null;
  // A mark names one immutable revision. If it disappeared, never silently
  // present another version as its target. Manual version selection still works.
  const markedLink = ALPHA_BETA && searchParams.has('mark') && selectedId === linkedRevision;
  const shown = list.find(item => item.id === selectedId) ?? (markedLink ? null : opening?.revision) ?? null;
  const back = (location.state as { from?: string } | null)?.from;
  // INT-7: keep what is shown in the encrypted learning cache; read it back when the server is away.
  // A refusal of either read counts: the server checks the revisions' source access apart from the document's.
  const denied = readerDenied([document, revisions], isTransportFailure);
  // A cold query starts without data even online. Start the encrypted read only
  // after both access checks settle, so a pending response cannot grant a
  // fallback or consume the only read before the transport failure arrives.
  const missing = !document.isPending && !revisions.isPending && !denied
    && ((!doc && document.isError && isTransportFailure(document.error))
      || (!shown && revisions.isError && isTransportFailure(revisions.error)));
  const listed = revisions.status === 'success' ? { items: revisions.data.items, at: revisions.dataUpdatedAt } : null;
  const offlineCopy = useOfflineReview(app.offline, { documentId, document: doc ?? undefined, shown, reachable: app.online && !document.isError,
    denied, linkedRevision, openingRevisionId: opening?.revision.id ?? null, missing, listed });

  const understoodKey = useRef<{ fingerprint: string; key: string } | null>(null);
  const understood = useMutation({
    mutationFn: (next: boolean) => {
      const body = { base_revision: doc!.revision, understood: next };
      const fingerprint = JSON.stringify(body);
      if (!understoodKey.current || understoodKey.current.fingerprint !== fingerprint) understoodKey.current = { fingerprint, key: crypto.randomUUID() };
      return app.api.updateReviewDocument(documentId, body, understoodKey.current.key);
    },
    onSuccess: updated => { understoodKey.current = null; client.setQueryData(['account', app.accountKey, 'review-document', documentId], updated); void invalidate(); setNotice({ tone: 'success', text: updated.understood ? '已标记为已理解。' : '已改回尚未理解。' }); },
    onError: error => { if (answered(error)) understoodKey.current = null; if (isConflict(error)) void document.refetch(); setNotice({ tone: 'warning', text: isConflict(error) ? '这份资料已在其他设备更新，理解状态未改动。请核对后再切换。' : describeError(error) }); },
  });
  const adoptKey = useRef<{ target: string; base: number; key: string } | null>(null);
  const adopt = useMutation({
    mutationFn: (target: Revision) => {
      // One intent, one key: a retry of the same choice on the same base reuses it.
      if (!adoptKey.current || adoptKey.current.target !== target.id || adoptKey.current.base !== doc!.revision) adoptKey.current = { target: target.id, base: doc!.revision, key: crypto.randomUUID() };
      return app.api.adoptReviewRevision(documentId, { base_revision: doc!.revision, revision_id: target.id }, adoptKey.current.key);
    },
    onSuccess: updated => { client.setQueryData(['account', app.accountKey, 'review-document', documentId], updated); adoptKey.current = null; void invalidate(); setSelectedId(updated.adopted_revision_id); setNotice({ tone: 'success', text: '已采用所选版本。其他版本都保留，可以随时切回。' }); },
    onError: error => {
      if (answered(error)) adoptKey.current = null;
      if (isConflict(error)) { void document.refetch(); void revisions.refetch(); }
      setNotice({ tone: 'warning', text: isConflict(error) ? '这份资料已在其他地方更新（可能已采用了别的版本）。没有改动，请核对最新状态后再决定。' : describeError(error) });
    },
  });

  if (document.isPending) return <main id="main-content" className={styles.page}><p role="status" className={pages.muted}>正在读取复习资料…</p></main>;
  if (offlineCopy && missing && (!markedLink || offlineCopy.revision.id === linkedRevision)) return <OfflineCopy copy={offlineCopy} />;
  if (!doc) return <main id="main-content" className={styles.page}><div className={`${pages.banner} ${pages.bannerDanger}`} role="alert"><div>{describeError(document.error)} <Link to="/review">返回复习</Link></div></div></main>;

  const role = shown ? revisionRole(doc, shown) : null;
  const sourceNote = sourceStatusText[doc.source_status];
  return <main id="main-content" className={styles.page}>
    <div className={pages.heading}>
      <div className={pages.wrap}>
        <p>{course.data?.name ?? '课程'} · {session.data?.title || '课堂'} · {kindLabel[doc.kind]}</p>
        <h1 ref={heading} tabIndex={-1}>{doc.title || '未命名'}</h1>
        {ALPHA_BETA && doc.kind === 'note' && editorAccess === 'open' &&
          <ReadOnlyWhile stale={stale}><NoteTitle doc={doc} /></ReadOnlyWhile>}
        <p data-testid="document-state">{doc.understood ? '已理解' : '尚未理解'} · {doc.adopted_revision_id ? '已有采用版本' : doc.latest_personal_revision_id ? '只有个人稿' : '尚未采用任何版本'}</p>
      </div>
      <div className={pages.row}>
        {back ? <button type="button" className={pages.buttonGhost} onClick={() => navigate(-1)}>返回上一页</button> : <Link className={pages.buttonGhost} to="/review">返回复习</Link>}
        <Link className={pages.buttonSecondary} to={`/classrooms/${doc.class_session_id}/review`}>本课复习</Link>
        <button type="button" className={pages.buttonSecondary} aria-pressed={doc.understood} disabled={!online || understood.isPending} onClick={() => understood.mutate(!doc.understood)} data-testid="toggle-understood">
          {doc.understood ? '改回尚未理解' : '标记为已理解'}</button>
        <FeedbackLink within={reading} className={pages.buttonGhost} source={{ object_type: doc.kind === 'card' ? 'card' : 'review_document', object_id: doc.id, class_session_id: doc.class_session_id, locator: `review/${doc.id}`, revision_id: shown?.id ?? null }} />
      </div>
    </div>
    <DataSourceNote />
    {document.isError && <div className={`${pages.banner} ${pages.bannerWarning}`} role="status" data-testid="document-refresh-error">{describeError(document.error)}</div>}
    <OfflineBanner scope="复习资料仍可阅读已加载的内容；" />
    {sourceNote && <div className={`${pages.banner} ${pages.bannerWarning}`} role="status" data-testid="source-status">{sourceNote}</div>}
    {notice && <div className={`${pages.banner} ${notice.tone === 'danger' ? pages.bannerDanger : notice.tone === 'warning' ? pages.bannerWarning : ''}`} role={notice.tone === 'success' ? 'status' : 'alert'} data-testid="review-notice">{notice.text}</div>}

    <section className={pages.panel} aria-labelledby="versions-heading">
      <div className={pages.sectionHead}><h2 id="versions-heading">版本</h2>
        <div className={pages.row}><button type="button" className={pages.buttonSecondary} aria-pressed={comparing} onClick={() => setComparing(value => !value)} disabled={list.length < 2}>比较版本</button></div></div>
      <p className={`${pages.small} ${pages.muted}`}>AI 生成的内容都是候选，只有你选择“采用”后才会成为采用版本；保存个人稿不会覆盖任何版本。</p>
      {revisions.isError && <p role="alert" className={pages.error}>{describeError(revisions.error)}</p>}
      {!readableRevisions && revisions.isError ? null : revisions.isPending ? <p role="status" className={pages.muted}>正在读取版本…</p> :
        <ul className={styles.versions} data-testid="version-list">{list.map(item => {
          const itemRole = revisionRole(doc, item);
          return <li key={item.id} className={styles.version} aria-current={shown?.id === item.id} data-revision-id={item.id} data-role={itemRole}>
            <span><strong>{roleLabel[itemRole]}</strong> · {item.created_at.slice(0, 16).replace('T', ' ')}{item.source_snapshot_id ? ' · 有冻结来源' : ''}</span>
            <button type="button" className={pages.buttonGhost} onClick={() => setSelectedId(item.id)} aria-label={`查看${roleLabel[itemRole]}（${item.created_at.slice(0, 16).replace('T', ' ')}）`}>查看</button>
            {itemRole !== 'adopted' && <button type="button" className={pages.buttonSecondary} disabled={!online || adopt.isPending} onClick={() => adopt.mutate(item)} data-testid={`adopt-${item.id}`}>采用此版本</button>}
          </li>;
        })}</ul>}
      {comparing && <Compare revisions={list} doc={doc} />}
    </section>

    {markedLink && !shown ? <p role="status" className={pages.muted}>{revisions.isPending ? '正在读取标记所在版本…' : '标记所在版本暂不可用。你可以从版本列表中选择其他版本。'}</p> :
    <ReadOnlyWhile stale={stale}>{shown ? <ReadingArea key={shown.id} area={reading} doc={doc} revision={shown} role={role!} showSources={showSources} setShowSources={setShowSources} memory={memory} session={session.data} />
      : <div className={pages.empty}><h3>还没有可阅读的版本</h3><p>生成的候选或保存的个人稿会出现在这里。</p></div>}
    {ALPHA_BETA && doc.kind === 'note' && shown && editorAccess === 'open' &&
      <RevisionMark doc={doc} revision={shown} revisions={list} select={setSelectedId} />}

    {editorAccess === 'checking' ? <div className={pages.empty} data-testid="editor-checking"><p role="status">正在读取版本，个人稿编辑稍后可用。</p></div> :
    editorAccess !== 'open' ? <div className={pages.empty} data-testid="editor-hidden"><h3>个人稿编辑暂不可用</h3><p>{editorAccess === 'denied' ? '版本来源已不可访问，从版本复制的内容不再显示。' : '版本暂时无法读取，从版本复制的内容不显示。'}你写的草稿保留在本机，恢复访问后可继续编辑。</p></div> :
    <PersonalEditor doc={doc} basis={shown} onQueued={() => setNotice({ tone: 'success', text: '个人稿已加密保存在本设备。联网后在账号与安全页解锁草稿，即会提交为新的个人版本。' })} onSaved={revision => { setSelectedId(revision.id); setNotice({ tone: 'success', text: '个人稿已保存为新版本；采用版本和 AI 候选保持不变。' }); }}
      onConflict={() => { void document.refetch(); void revisions.refetch(); setNotice({ tone: 'warning', text: '这份资料已在其他地方更新。你提交的内容已另存为未生效的个人稿（见版本列表），编辑框里的草稿也保留；看过最新版本后，可以选择基于最新版本再保存。' }); }} />}</ReadOnlyWhile>}
  </main>;
}

function ReadingArea({ area, doc, revision, role, showSources, setShowSources, memory, session }: {
  area: RefObject<HTMLElement | null>; doc: Doc; revision: Revision; role: ReturnType<typeof revisionRole>; showSources: boolean; setShowSources: (value: boolean) => void;
  memory: ReturnType<typeof useReadingMemory>; session: S['ClassSession'] | undefined;
}) {
  const app = useAppData();
  const preferences = usePreferences();
  const client = useQueryClient();
  const font = preferences.data?.reading_font_px ?? 17;
  const reader = useRef<HTMLDivElement>(null);
  const timer = useRef<number | null>(null);
  const lastOffset = useRef<number | null>(null);
  useEffect(() => {
    const offset = memory.read().positions[doc.id];
    if (reader.current && offset) reader.current.scrollTop = offset;
    memory.remember(doc.id, offset ?? 0);
    // Restore once per opened revision; the memory object is recreated on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id, revision.id]);
  // Leaving the reader flushes the latest offset (a pending debounced write would otherwise be lost).
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); if (lastOffset.current !== null) memory.remember(doc.id, lastOffset.current); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []);
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const top = event.currentTarget.scrollTop;
    lastOffset.current = top;
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => memory.remember(doc.id, top), 250);
  };
  const setFont = useMutation({
    mutationFn: (next: number) => app.api.updatePreferences({ base_revision: preferences.data!.revision, reading_font_px: next }),
    onSuccess: updated => client.setQueryData(['account', app.accountKey, 'preferences'], updated),
    onError: () => void preferences.refetch(),
  });
  const sections = revision.structured_content?.notes ?? [];
  return <div className={styles.readerLayout} data-sources={showSources ? 'open' : 'closed'}>
    <section ref={area} aria-labelledby="reading-heading" className={pages.stack} style={{ minWidth: 0 }}>
      <div className={pages.spread}>
        <h2 id="reading-heading" style={{ margin: 0, fontSize: 17 }}>{roleLabel[role]}</h2>
        <div className={pages.row}>
          <button type="button" className={pages.buttonGhost} aria-label="缩小字号" disabled={!preferences.data || font <= 14 || setFont.isPending || !app.online} onClick={() => setFont.mutate(font - 1)}>A−</button>
          <span className={pages.small} data-testid="reading-font">{font}px</span>
          <button type="button" className={pages.buttonGhost} aria-label="放大字号" disabled={!preferences.data || font >= 32 || setFont.isPending || !app.online} onClick={() => setFont.mutate(font + 1)}>A+</button>
          <button type="button" className={pages.buttonSecondary} aria-expanded={showSources} aria-controls="source-panel" onClick={() => setShowSources(!showSources)} data-testid="toggle-sources">{showSources ? '收起来源' : '查看来源'}</button>
        </div>
      </div>
      {role === 'candidate' && <p className={`${pages.small} ${pages.warning}`} data-testid="candidate-warning">这是尚未采用的 AI 候选。阅读不会改变采用状态。</p>}
      {sections.length > 1 && <nav aria-label="目录"><ul className={styles.toc}>{sections.map((section, index) => <li key={index}><a href={`#section-${index}`} onClick={event => { event.preventDefault(); reader.current?.querySelector(`#section-${index}`)?.scrollIntoView({ block: 'start' }); }}><MathText text={section.title}/></a></li>)}</ul></nav>}
      <RevisionBody doc={doc} revision={revision} reader={reader} fontSize={font} onScroll={onScroll} />
    </section>
    {showSources && <SourcePanel revision={revision} session={session} classId={doc.class_session_id} />}
  </div>;
}

/** The text of one revision: structured sections or Markdown, the personal note, and its study cards. Shared by the online reader and the offline copy. */
function RevisionBody({ doc, revision, reader, fontSize, onScroll }: { doc: Doc; revision: Revision; reader?: RefObject<HTMLDivElement | null>; fontSize?: number; onScroll?: (event: UIEvent<HTMLDivElement>) => void }) {
  const sections = revision.structured_content?.notes ?? [];
  const cards = revision.structured_content?.cards ?? [];
  return <>
    <div ref={reader} className={styles.reader} style={fontSize ? { fontSize } : undefined} tabIndex={0} role="region" aria-label="正文" onScroll={onScroll} data-testid="reader">
      {sections.length > 0 ? sections.map((section, index) => <section key={index} id={`section-${index}`}>
        <h2><MathText text={section.title}/></h2>
        <p><MathText text={section.body}/></p>
        {section.supplement && <p className={pages.muted}><MathText text={section.supplement}/></p>}
        <SourceLabels revision={revision} ids={section.source_ids} missing={section.missing} />
      </section>) : <Markdown blocks={markdownBlocks(revision.body_markdown)} />}
      {revision.personal_note && <p className={pages.muted}>备注：<MathText text={revision.personal_note}/></p>}
    </div>
    {cards.length > 0 && <CardDeck doc={doc} revision={revision} cards={cards} />}
  </>;
}

/** INT-7: a review document read from the encrypted learning cache while the server is away. Read-only. */
function OfflineCopy({ copy }: { copy: OfflineReviewCopy }) {
  const { document: doc, revision } = copy;
  const [notice, setNotice] = useState<string | null>(null);
  return <main id="main-content" className={styles.page}>
    <div className={pages.heading}><div className={pages.wrap}>
      <p>{kindLabel[doc.kind]} · 本机离线副本</p>
      <h1 tabIndex={-1}>{doc.title || '未命名'}</h1>
    </div><div className={pages.row}><Link className={pages.buttonGhost} to="/review">返回复习</Link></div></div>
    <div className={`${pages.banner} ${pages.bannerWarning}`} role="status" data-testid="offline-copy">暂时无法连接服务。这是本设备加密保存的{roleLabel[revisionRole(doc, revision)]}，联网后显示最新内容。草稿已解锁时，可以基于它写个人稿并加密保存在本设备。</div>
    {notice && <div className={pages.banner} role="status" data-testid="review-notice">{notice}</div>}
    {/* Read-only: every server write below (card marks and the like) is disabled as when offline. */}
    <ReadOnlyWhile stale><section className={pages.panel}><RevisionBody doc={doc} revision={revision} /></section></ReadOnlyWhile>
    {/* Offline, the editor can only queue (and only with drafts unlocked); every other write stays disabled. */}
    <PersonalEditor doc={doc} basis={revision} fromCopy onSaved={() => undefined} onConflict={() => undefined}
      onQueued={() => setNotice('个人稿已加密保存在本设备。联网后在账号与安全页解锁草稿，即会提交为新的个人版本。')} />
  </main>;
}

function Markdown({ blocks }: { blocks: Block[] }) {
  if (blocks.length === 0) return <p className={pages.muted}>（空白内容）</p>;
  return <>{blocks.map((block, index) => {
    if (block.type === 'code') return <pre key={index} style={{ whiteSpace: 'pre-wrap' }}>{block.text}</pre>;
    if (block.type === 'list') return <ul key={index}>{block.items.map((item, i) => <li key={i}><MathText text={item}/></li>)}</ul>;
    const Tag = block.type === 'paragraph' ? 'p' : block.level === 2 ? 'h2' : 'h3';
    return <Tag key={index}><MathText text={block.text}/></Tag>;
  })}</>;
}

function SourceLabels({ revision, ids, missing }: { revision: Revision; ids: readonly string[]; missing: readonly string[] }) {
  return <>
    <Citations snapshotId={revision.source_snapshot_id} aliases={ids} label="来源标签" />
    {missing.length > 0 && <p className={`${pages.small} ${pages.warning}`}>缺失：{missing.join('；')}</p>}
  </>;
}

/** UI-REVIEW-05: one card at a time; reveal, previous/next, sources, "没懂" mark; never padded. */
function CardDeck({ doc, revision, cards }: { doc: Doc; revision: Revision; cards: S['ReviewCard'][] }) {
  const app = useAppData();
  const invalidate = useInvalidateAccount();
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const marks = useMarks(doc.class_session_id);
  const card = cards[Math.min(index, cards.length - 1)];
  // A card is identified by its position in this immutable revision (titles may repeat).
  const position = Math.min(index, cards.length - 1);
  const noteOf = (at: number) => `复习卡片 #${at + 1}：${cards[at].title}`;
  // Marked state is per card of this revision: restored from existing marks, updated only for the card marked.
  const [marked, setMarked] = useState<ReadonlySet<string>>(new Set());
  const markedHere = marked.has(noteOf(position)) || (marks.data?.items ?? []).some(item => item.kind === 'unclear' && item.anchor.kind === 'review_revision' && item.anchor.revision_id === revision.id && item.note === noteOf(position));
  // One key per card-mark intent, reused for an ambiguous retry until success or a definitive rejection.
  const markKeys = useRef(new Map<number, string>());
  const typeLabel: Record<S['ReviewCard']['type'], string> = { concept: '概念', derivation: '推导', example: '例题', pitfall: '易错点' };
  const mark = useMutation({
    mutationFn: async () => {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(revision.body_markdown)));
      const content = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
      if (!markKeys.current.has(position)) markKeys.current.set(position, crypto.randomUUID());
      return app.api.createMark(doc.class_session_id, { kind: 'unclear', note: noteOf(position), anchor: { kind: 'review_revision', document_id: doc.id, revision_id: revision.id, content_sha256: content } }, markKeys.current.get(position));
    },
    onSuccess: mark => { markKeys.current.delete(position); setMarked(previous => new Set([...previous, mark.note])); void invalidate(); void marks.refetch(); },
    onError: error => { if (answered(error)) markKeys.current.delete(position); void marks.refetch(); },
  });
  const go = (next: number) => { setIndex(next); setRevealed(false); };
  return <section className={pages.panel} aria-labelledby="cards-heading" data-testid="card-deck">
    <div className={pages.sectionHead}><h2 id="cards-heading">复习卡片</h2><span className={pages.small} aria-live="polite">第 {index + 1} / {cards.length} 张</span></div>
    <article className={styles.card} data-testid="review-card">
      <p className={pages.small}><span className={styles.sourceTag}>{typeLabel[card.type]}</span><MathText text={card.title}/></p>
      <p className={styles.cardFront}><MathText text={card.front}/></p>
      {revealed ? <div className={styles.cardBack} data-testid="card-back">
        <p style={{ margin: 0 }}><MathText text={card.back}/></p>
        {card.supplement && <p className={pages.muted}><MathText text={card.supplement}/></p>}
        {card.english && <p className={pages.small}><MathText text={card.english}/>{card.english_meaning && <> · <MathText text={card.english_meaning}/></>}</p>}
      </div>
        : <button type="button" className={pages.button} onClick={() => setRevealed(true)}>揭晓答案</button>}
      <SourceLabels key={position} revision={revision} ids={card.source_ids} missing={card.missing} />
    </article>
    <div className={pages.row} style={{ marginTop: 10 }}>
      <button type="button" className={pages.buttonSecondary} disabled={index === 0} onClick={() => go(index - 1)}>上一张</button>
      <button type="button" className={pages.buttonSecondary} disabled={index >= cards.length - 1} onClick={() => go(index + 1)}>下一张</button>
      <button type="button" className={pages.buttonGhost} disabled={!app.online || mark.isPending || markedHere} onClick={() => mark.mutate()}>{markedHere ? '已标记为没懂' : '标记没懂'}</button>
    </div>
    {mark.isError && <p role="alert" className={pages.error}>{describeError(mark.error)}</p>}
    <p className={`${pages.small} ${pages.muted}`}>卡片数量按生成结果显示，不会为凑数补卡；揭晓答案不会自动标记为已理解。</p>
  </section>;
}

/** UI-REVIEW-07: frozen refs resolved against what is readable now; changed sources are never swapped. */
function SourcePanel({ revision, session, classId }: { revision: Revision; session: S['ClassSession'] | undefined; classId: string }) {
  const app = useAppData();
  const snapshot = useSourceSnapshot(revision.source_snapshot_id);
  const segments = useClassSegments(revision.source_snapshot_id ? classId : null);
  const slides = useSlides(classId, revision.source_snapshot_id !== null);
  const marks = useMarks(classId);
  const audio = session ? audioState(session, app.now()) : 'unknown';
  const audioText = audio === 'expired' ? '原音已过期：只保留时间位置，不能播放或重新识别。' : audio === 'in_period' ? `原音保留至 ${session!.audio_expires_at!.slice(0, 10)}；暂不支持播放。` : '原音不可用或未保存：只保留时间位置。';
  return <aside id="source-panel" className={styles.sources} aria-labelledby="sources-heading" data-testid="source-panel">
    <h2 id="sources-heading">来源</h2>
    <p className={pages.small} data-testid="audio-trace">{audioText}</p>
    {!revision.source_snapshot_id ? <p className={pages.muted}>这个版本没有冻结来源（个人稿或导入内容）。</p>
      : snapshot.isError ? <p role="alert" className={pages.error}>{describeError(snapshot.error)}</p>
        : snapshot.isPending || segments.isPending ? <p role="status" className={pages.muted}>正在读取来源…</p>
          : <>
            <p className={pages.small}>冻结于 {snapshot.data.created_at.slice(0, 16).replace('T', ' ')} · 范围 {formatMs(snapshot.data.start_ms)}–{formatMs(snapshot.data.end_ms)}{snapshot.data.scope_complete ? '' : ' · 部分范围'}</p>
            {coverageNotes(snapshot.data.missing_reasons).length > 0 && <p className={`${pages.small} ${pages.warning}`}>范围说明：{coverageNotes(snapshot.data.missing_reasons).join('；')}</p>}
            <p className={`${pages.small} ${pages.muted}`}>这里列出生成时冻结的全部来源；正文里的来源标签可以直接点开。</p>
            {snapshot.data.source_refs.map((ref, index) => {
              const resolved = resolveSource(ref, { segments: segments.data ?? [], slides: slides.data?.items ?? [], marks: marks.data?.items ?? [] }, snapshot.data.created_at);
              return <div key={`${ref.kind}-${ref.id}-${index}`} className={`${styles.sourceItem} ${resolved.state !== 'current' ? styles.changed : ''}`} data-source-state={resolved.state} data-testid="source-item">
                <p style={{ margin: 0 }}><span className={styles.sourceTag}>{resolved.label}</span>{resolved.startMs !== null && <span className={pages.small}>{formatMs(resolved.startMs)}</span>}</p>
                {resolved.state === 'current' ? <p style={{ margin: '4px 0 0' }}>{resolved.text}{ref.kind === 'slide_version' && <span className={`${pages.small} ${pages.muted}`}>（暂不显示课件原图，只显示标题和时间）</span>}</p>
                  : resolved.state === 'changed' ? <p className={pages.warning} style={{ margin: '4px 0 0' }}>{ref.kind === 'mark' ? '标记在生成后被修改过，生成时的内容暂不可读；不会用修改后的内容代替。' : '来源已更新，生成时使用的原版本暂不可读；不会用新版本代替。'}</p>
                    : <p className={pages.warning} style={{ margin: '4px 0 0' }}>{ref.kind === 'slide_version' ? '课件图片当前不可用（已移除或离线缺失）。' : '来源当前不可用。'}</p>}
              </div>;
            })}
          </>}
  </aside>;
}

/** UI-REVIEW-09: line comparison of any two revisions. */
function Compare({ revisions, doc }: { revisions: Revision[]; doc: Doc }) {
  const [left, setLeft] = useState(() => revisions.find(item => item.id === doc.adopted_revision_id)?.id ?? revisions[1]?.id ?? revisions[0]?.id ?? '');
  const [right, setRight] = useState(() => revisions.find(item => item.id !== left)?.id ?? '');
  const a = revisions.find(item => item.id === left); const b = revisions.find(item => item.id === right);
  const label = (item: Revision) => `${roleLabel[revisionRole(doc, item)]} · ${item.created_at.slice(0, 16).replace('T', ' ')}`;
  const diff = a && b ? lineDiff(revisionText(a), revisionText(b)) : [];
  return <div className={pages.stack} style={{ marginTop: 12 }} data-testid="compare">
    <div className={pages.toolbar}>
      <div className={pages.field}><label htmlFor="compare-left">旧版本</label><select id="compare-left" value={left} onChange={event => setLeft(event.target.value)}>{revisions.map(item => <option key={item.id} value={item.id}>{label(item)}</option>)}</select></div>
      <div className={pages.field}><label htmlFor="compare-right">新版本</label><select id="compare-right" value={right} onChange={event => setRight(event.target.value)}>{revisions.map(item => <option key={item.id} value={item.id}>{label(item)}</option>)}</select></div>
    </div>
    {a && b && a.source_snapshot_id !== b.source_snapshot_id && <p className={`${pages.small} ${pages.warning}`}>两个版本基于不同的来源快照生成。</p>}
    <p className={`${pages.small} ${pages.muted}`}>比较的是阅读时显示的全部内容：正文、结构化小节、卡片和备注。</p>
    <pre className={styles.diff} aria-label="逐行比较结果">{diff.map((line, index) => <span key={index} className={line.type === 'added' ? styles.diffAdded : line.type === 'removed' ? styles.diffRemoved : styles.diffSame}>
      <span className={pages.srOnly}>{line.type === 'added' ? '新增：' : line.type === 'removed' ? '删除：' : ''}</span>{line.type === 'added' ? '+ ' : line.type === 'removed' ? '− ' : '  '}{line.text || ' '}</span>)}</pre>
  </div>;
}

/** The draft's pinned base, and the operation key of a save whose reply may have been lost (kept with the draft). */
type DraftBase = { content: string | null; revision: number; draft: string; key?: { fingerprint: string; key: string } };
function parseMeta(raw: string): DraftBase | null {
  try {
    const value = JSON.parse(raw) as Partial<DraftBase>;
    return Number.isSafeInteger(value.revision) && typeof value.draft === 'string' && (value.content === null || typeof value.content === 'string') ? value as DraftBase : null;
  } catch { return null; }
}

function draftQueueFailure(error: unknown) {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'LOCKED') return '离线草稿已到期或未解锁，请联网后在账号与安全页解锁草稿。';
  if (code === 'QUOTA_EXCEEDED') return '本设备的草稿空间不足。草稿仍保留在页面上，请先腾出空间再试。';
  return '请检查内容后重试，草稿仍保留在页面上。';
}

/** Personal revision editor: the draft survives navigation; saving never overwrites other versions. */
function PersonalEditor({ doc, basis, fromCopy = false, onSaved, onConflict, onQueued }: { doc: Doc; basis: Revision | null; fromCopy?: boolean; onSaved: (revision: Revision) => void; onConflict: () => void; onQueued: () => void }) {
  const app = useAppData();
  // INT-7: offline with the draft window open, a save goes to the encrypted queue and is sent after reconnecting.
  const offlineState = useOfflineState(app.offline);
  // Opened on the encrypted copy, the editor only ever queues: its base was not read from the server on this page.
  const canQueue = (fromCopy || !app.online) && !!app.offline && offlineState?.unlocked === true;
  const queueOnly = fromCopy || !app.online;
  const invalidate = useInvalidateAccount();
  const [open, setOpen] = useState(false);
  const [body, setBody] = useDraft(doc.class_session_id, `review:${doc.id}:body`);
  const [note, setNote] = useDraft(doc.class_session_id, `review:${doc.id}:note`);
  // The draft is pinned to the version and document revision it was started from; only an explicit
  // choice after a conflict moves its base. Kept with the draft text, so it survives navigation too.
  const [metaRaw, setMetaRaw] = useDraft(doc.class_session_id, `review:${doc.id}:base`);
  const meta = parseMeta(metaRaw);
  const [conflicted, setConflicted] = useState(false);
  const { drafts } = useClassroomShell();
  const keyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const submitted = useRef<{ body: string; note: string } | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const pinned = meta ?? { content: basis?.id ?? null, revision: doc.revision, draft: crypto.randomUUID() };
      if (!meta) setMetaRaw(JSON.stringify(pinned));
      const payload: S['PersonalRevisionWrite'] = { base_revision: pinned.revision, base_content_revision_id: pinned.content, draft_id: pinned.draft, body_markdown: body, personal_note: note };
      const fingerprint = JSON.stringify(payload);
      keyRef.current ??= pinned.key ?? null;
      if (!keyRef.current || keyRef.current.fingerprint !== fingerprint) keyRef.current = { fingerprint, key: crypto.randomUUID() };
      // The key travels with the draft, so a retry after leaving and returning replays the same intent.
      setMetaRaw(JSON.stringify({ ...pinned, key: keyRef.current }));
      submitted.current = { body, note };
      return app.api.writePersonalRevision(doc.id, payload, keyRef.current.key);
    },
    onSuccess: revision => {
      keyRef.current = null;
      // The shared draft is cleared only if it still holds exactly what was submitted (another reader instance may have edited it since).
      const unchanged = submitted.current && drafts.get(doc.class_session_id, `review:${doc.id}:body`) === submitted.current.body && drafts.get(doc.class_session_id, `review:${doc.id}:note`) === submitted.current.note;
      if (unchanged) { setBody(''); setNote(''); setMetaRaw(''); setOpen(false); }
      // Otherwise the newer draft stays pinned to its original base (its next save meets the conflict and the user chooses to rebase); only the spent key is dropped.
      else { const current = parseMeta(drafts.get(doc.class_session_id, `review:${doc.id}:base`)); if (current) setMetaRaw(JSON.stringify({ ...current, key: undefined })); }
      submitted.current = null;
      setConflicted(false); void invalidate(); onSaved(revision);
    },
    onError: error => { if (answered(error)) { keyRef.current = null; if (meta) setMetaRaw(JSON.stringify({ ...meta, key: undefined })); } if (isConflict(error)) { setConflicted(true); onConflict(); } },
  });
  const queue = useMutation({
    mutationFn: async () => {
      const pinned = meta ?? { content: basis?.id ?? null, revision: doc.revision, draft: crypto.randomUUID() };
      if (!meta) setMetaRaw(JSON.stringify(pinned));
      const payload: S['PersonalRevisionWrite'] = { base_revision: pinned.revision, base_content_revision_id: pinned.content, draft_id: pinned.draft, body_markdown: body, personal_note: note };
      // The same intent keeps its key: an online save whose answer was lost is replayed under the same id, never as a second write.
      const fingerprint = JSON.stringify(payload);
      const opId = pinned.key?.fingerprint === fingerprint ? pinned.key.key : crypto.randomUUID();
      setMetaRaw(JSON.stringify({ ...pinned, key: { fingerprint, key: opId } }));
      submitted.current = { body, note };
      await app.offline!.enqueue({ op_id: opId, object_type: 'personal_revision', object_id: doc.id, draft_id: pinned.draft, base_revision: pinned.revision, payload },
        app.offline!.ancestryOf(doc.id), Date.now());
    },
    onSuccess: () => {
      // The queue now holds the text, encrypted; the page draft is cleared only if it still holds exactly that.
      const unchanged = submitted.current && drafts.get(doc.class_session_id, `review:${doc.id}:body`) === submitted.current.body && drafts.get(doc.class_session_id, `review:${doc.id}:note`) === submitted.current.note;
      if (unchanged) { setBody(''); setNote(''); setMetaRaw(''); setOpen(false); }
      submitted.current = null; onQueued();
    },
  });
  // While online with drafts unlocked, the base this draft starts from is authorized now, so an offline save needs no server read.
  const draftsOpen = offlineState?.unlocked === true;
  const baseId = meta?.content ?? basis?.id ?? null;
  useEffect(() => {
    if (app.online && app.offline && draftsOpen && open) void app.offline.primeEditorBase(doc.id, baseId).catch(() => undefined);
  }, [app.online, app.offline, draftsOpen, open, doc.id, baseId]);
  // Editing offline under the draft window: when it is about to close, the draft is queued, and once it has closed the
  // editor is suspended (its text stays in this page session, out of sight) until drafts are unlocked again.
  const [offlineEditing, setOfflineEditing] = useState(false);
  if (canQueue && open && !offlineEditing) setOfflineEditing(true);
  if (app.online && !fromCopy && offlineEditing) setOfflineEditing(false);
  // Also after an automatic queue closed the form: the window that allowed offline editing has ended.
  const suspended = offlineEditing && !canQueue;
  // Only a draft the user changed is saved on their behalf: text copied from the version and left as it was is no edit.
  const untouched = !!basis && meta?.content === basis.id && body === basis.body_markdown && note === basis.personal_note;
  const latest = useRef({ canQueue, body, untouched, pending: queue.isPending, mutate: queue.mutate });
  useEffect(() => { latest.current = { canQueue, body, untouched, pending: queue.isPending, mutate: queue.mutate }; });
  useEffect(() => {
    const runtime = app.offline;
    if (!runtime) return;
    // Queued before the draft window closes. Opened on the offline copy, also before the learning window closes:
    // the copy, and this editor with it, leaves the screen then, while drafts may still be open to keep the text.
    const save = (event: Event) => {
      const { mutate, ...draft } = latest.current;
      if (autoQueueOn((event as CustomEvent<{ scope: string }>).detail?.scope, { ...draft, fromCopy })) mutate();
    };
    runtime.addEventListener('expiring', save);
    runtime.addEventListener('expired', save);
    return () => { runtime.removeEventListener('expiring', save); runtime.removeEventListener('expired', save); };
  }, [app.offline, fromCopy]);
  const start = () => {
    if (!meta && !body && basis) { setBody(basis.body_markdown); if (!note) setNote(basis.personal_note); }
    if (!meta) setMetaRaw(JSON.stringify({ content: basis?.id ?? null, revision: doc.revision, draft: crypto.randomUUID() }));
    setOpen(true);
  };
  /** Explicit conflict resolution: keep the draft text, base it on the latest document revision and the version shown now. */
  const rebase = () => { setMetaRaw(JSON.stringify({ content: basis?.id ?? null, revision: doc.revision, draft: crypto.randomUUID() })); setConflicted(false); keyRef.current = null; };
  return <section className={pages.panel} aria-labelledby="personal-heading">
    <div className={pages.sectionHead}><h2 id="personal-heading">个人稿</h2>
      {!open && <button type="button" className={pages.buttonSecondary} onClick={start} disabled={queueOnly && !canQueue} data-testid="edit-personal">{body ? '继续编辑草稿' : '基于当前版本写个人稿'}</button>}</div>
    {suspended && <div className={`${pages.banner} ${pages.bannerWarning}`} role="alert" data-testid="editor-suspended">离线草稿的使用时间已到，编辑已暂停。尚未存入本设备的内容仍保留在本页面会话中，联网并在账号与安全页解锁草稿后可继续编辑。</div>}
    {open && !suspended && <form className={pages.form} style={{ maxWidth: 'none' }} onSubmit={event => { event.preventDefault(); if (canQueue) queue.mutate(); else if (!queueOnly) save.mutate(); }}>
      {/* Locked while saving, so nothing typed after submitting can be lost when the draft is cleared. */}
      <fieldset disabled={save.isPending || queue.isPending} className={pages.stack} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <div className={pages.field}><label htmlFor="personal-body">正文</label><textarea id="personal-body" value={body} maxLength={120000} onChange={event => setBody(event.target.value, doc.id)} /></div>
      <div className={pages.field}><label htmlFor="personal-note">备注（可选）</label><textarea id="personal-note" value={note} maxLength={12000} style={{ minHeight: 60 }} onChange={event => setNote(event.target.value, doc.id)} /></div>
      </fieldset>
      <p className={`${pages.small} ${pages.muted}`} data-testid="draft-base">草稿基于：{meta?.content ? '开始编辑时查看的版本' : '空白'}（资料版本 {meta?.revision ?? doc.revision}）。草稿只保存在本页面会话中，离开页面再回来仍在；保存后成为新的个人版本，不覆盖采用版本和 AI 候选。</p>
      {conflicted && <div className={`${pages.banner} ${pages.bannerWarning}`} role="alert" data-testid="draft-conflict"><div className={pages.stack}><span>保存时资料已在其他地方更新，这次没有生效；提交的内容已另存在版本列表中。</span>
        <div><button type="button" className={pages.buttonSecondary} onClick={rebase}>基于最新版本继续编辑</button></div></div></div>}
      {save.isError && !isConflict(save.error) && <p role="alert" className={pages.error}>{save.error instanceof ApiClientError && save.error.kind === 'network' ? '无法连接服务，草稿仍保留，联网后再保存。' : describeError(save.error)}</p>}
      {queue.isError && <p role="alert" className={pages.error}>没有存入本设备。{draftQueueFailure(queue.error)}</p>}
      <div className={pages.row}><button type="submit" className={pages.button} disabled={(queueOnly && !canQueue) || save.isPending || queue.isPending || !body.trim()}>{save.isPending || queue.isPending ? '正在保存…' : canQueue ? '加密保存在本设备' : '保存为个人稿'}</button>
        <button type="button" className={pages.buttonGhost} onClick={() => setOpen(false)}>收起（保留草稿）</button></div>
    </form>}
  </section>;
}
