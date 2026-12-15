import { useEffect, useMemo, useRef } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import type { components } from '../../generated/openapi';
import { describeError, readableCache, ReadOnlyWhile, useAppData, useCourse } from '../../features/data';
import { useRevocationVersion } from '../../features/operations';
import { useClassQuestions, useClassSession, useClassroomShell, useMarks, useTranscript } from '../../features/classroom';
import { buildTimeline, TASK_STATE_LABEL } from '../../domain/classroom';
import { DataSourceNote } from '../common';
import { FeedbackLink } from '../../features/feedback/FeedbackLink';
import { TranscriptTimeline } from './TranscriptTimeline';
import { SlidesPanel } from './SlidesPanel';
import { useClassroomSync } from '../../features/classroom-sync';
import { FlowStrip } from './ClassroomLive';
import { ALPHA_BETA } from '../../app/access';
import { ClassroomMark } from '../review/NoteMarks';
import { MathText } from '../../ui/MathText';
import styles from './classroom.module.css';

type Session = components['schemas']['ClassSession'];

/**
 * Ended-class record: formal transcript, pictures, marks and questions. Audio playback is not part
 * of this preview; when the original audio has expired the time positions remain, never playable.
 */
export function ClassroomRecord() {
  const { classId = '' } = useParams();
  const { revocation } = useAppData();
  useRevocationVersion();
  const revoked = revocation?.isClassRevoked(classId);
  const session = useClassSession(revoked ? '' : classId);
  if (!revoked && session.isPending) return <main id="main-content" className={styles.page}><p role="status" className={styles.muted}>正在读取课堂记录…</p></main>;
  const data = readableCache(session);
  if (revoked || data?.id !== classId || data.deleted_at !== null) return <main id="main-content" className={styles.page}>
    <div className={`${styles.banner} ${styles.bannerDanger}`} role="alert"><div>{session.isError ? describeError(session.error) : '该课堂已不可用。'} <Link to="/classrooms">返回课堂入口</Link></div></div>
  </main>;
  return <ReadOnlyWhile stale={session.isError}><RecordContent key={classId} data={data} error={session.error}/></ReadOnlyWhile>;
}

// The invited studio displays a local recording notice. It needs neither a
// live transcript timeline nor a subscription to server capture sync state.
function RecordFlows({ data, stale }: { data: Session; stale: boolean }) {
  const local = useClassroomSync(data.id, data.flows.sync, stale);
  return <FlowStrip flows={{ ...data.flows, sync: local.sync }} />;
}

function FormalTranscript({ classId }: { classId: string }) {
  const shell = useClassroomShell();
  const transcript = useTranscript(classId);
  const live = shell.capture.liveSegments(classId);
  const entries = useMemo(() => buildTimeline(classId, transcript.data?.segments ?? [], live, transcript.data?.versions).filter(entry => entry.status === 'final'), [classId, transcript.data, live]);
  // PR-11c: a search hit opens at its formal segment (`?transcriptVersion=&segment=&segmentRevision=`), highlighted
  // only while the transcript shown from the server holds that exact version, segment and revision together (a
  // live final retained from a superseded version never takes the highlight).
  const [searchParams] = useSearchParams();
  const focusVersion = searchParams.get('transcriptVersion');
  const focusSegment = searchParams.get('segment');
  const focusRevision = searchParams.get('segmentRevision');
  const focusToken = useLocation().key;
  const focusCurrent = !!focusVersion && !!focusSegment && !!focusRevision && !!transcript.data
    && transcript.data.versions.some(version => version.id === focusVersion)
    && transcript.data.segments.some(item => item.id === focusSegment && item.segment_revision_id === focusRevision && item.transcript_version_id === focusVersion);
  const focus = useMemo(() => focusCurrent ? { segmentId: focusSegment!, segmentRevisionId: focusRevision, token: focusToken } : null, [focusCurrent, focusSegment, focusRevision, focusToken]);
  if (transcript.isPending) return <p role="status" className={styles.muted}>正在读取正式字幕…</p>;
  return transcript.isError ? <p className={styles.error} role="alert">{describeError(transcript.error)}</p>
    : <TranscriptTimeline entries={entries} label="课堂正式字幕" emptyText="这节课没有正式字幕。" focus={focus} />;
}

function RecordContent({ data, error }: { data: Session; error: unknown }) {
  const classId = data.id;
  const app = useAppData();
  const course = readableCache(useCourse(data.course_id));
  const marks = useMarks(classId);
  const questions = useClassQuestions(classId);
  const heading = useRef<HTMLHeadingElement>(null);
  const page = useRef<HTMLElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [classId]);
  const expires = data.audio_expires_at ? Date.parse(data.audio_expires_at) : null;
  const audio = ALPHA_BETA ? '本机录音请回到原课堂下载，服务器未保存音频。' : data.capture_ended_at === null ? '课堂尚未结束。'
    : expires === null ? '原音不可用（已删除或未保存），字幕保留原时间位置，不能播放。'
      : expires <= app.now() ? '原音已过期，不能播放或重新识别；字幕保留原时间位置。'
        : `原音保留至 ${data.audio_expires_at!.slice(0, 10)}。暂不支持播放。`;
  return <main ref={page} id="main-content" className={styles.page}>
    <header className={styles.header}>
      <div><p className={styles.eyebrow}>{course?.id === data.course_id ? course.name : '课程'} · 课堂记录</p><h1 ref={heading} tabIndex={-1}>{data.title || '未命名课堂'}</h1><p className={`${styles.small} ${styles.muted}`} data-testid="audio-status">{audio}</p></div>
      {ALPHA_BETA ? <nav className={styles.row} aria-label="课堂内容">
        <Link className={styles.buttonSecondary} to={`/classrooms/${classId}/live`}>返回课堂</Link>
        <Link className={styles.button} to={`/classrooms/${classId}/review`}>课堂笔记</Link>
      </nav> : <RecordFlows data={data} stale={!!error}/>}
      <FeedbackLink within={page} className={styles.buttonSecondary} source={{ object_type: 'class_session', object_id: classId, class_session_id: classId, locator: `classroom/${classId}` }} />
    </header>
    <DataSourceNote />
    {!!error && <div className={`${styles.banner} ${styles.bannerWarning}`} role="status" data-testid="record-refresh-error"><div>{describeError(error)}</div></div>}
    <div className={styles.processingGrid}>
      <section className={styles.panel} aria-labelledby="record-transcript"><h2 id="record-transcript">正式字幕</h2>
        {ALPHA_BETA ? <p className={styles.muted}>实时字幕暂存在原课堂标签页。请在该页下载字幕，或复制到课堂笔记中保存。</p> :
          <FormalTranscript classId={classId}/>}
      </section>
      <div className={styles.stack}>
        <section className={styles.panel} aria-labelledby="record-marks"><h2 id="record-marks">标记</h2>
          {marks.isError ? <p className={styles.error} role="alert">{describeError(marks.error)}</p>
            : marks.isPending ? <p role="status" className={styles.muted}>正在读取标记…</p>
            : marks.data.items.some(mark => mark?.class_session_id !== classId) ? <p className={styles.error} role="alert">无法核对标记所属的课堂。</p>
            : marks.data.items.length === 0 ? <p className={`${styles.small} ${styles.muted}`}>没有标记。</p>
            : <ul className={styles.list}>{marks.data.items.map(mark => <li key={mark.id} className={styles.listItem}>
              {ALPHA_BETA && mark.anchor.kind === 'review_revision'
                ? <ClassroomMark mark={mark} />
                : <div><strong>{mark.kind === 'important' ? '重点' : '没懂'}</strong>{mark.note ? ` · ${mark.note}` : ''}{mark.understood ? ' · 已理解' : ''}</div>}
            </li>)}</ul>}
        </section>
        <section className={styles.panel} aria-labelledby="record-questions"><h2 id="record-questions">问题</h2>
          {questions.isError ? <p className={styles.error} role="alert">{describeError(questions.error)}</p>
            : questions.isPending ? <p role="status" className={styles.muted}>正在读取问题…</p>
            : questions.data.items.length === 0 ? <p className={`${styles.small} ${styles.muted}`}>没有问题。</p>
            : <ul className={styles.list}>{questions.data.items.map(item => <li key={item.id} className={styles.listItem}><div>
              <strong><MathText text={item.question}/></strong>
              <p className={`${styles.small} ${styles.muted}`}>{TASK_STATE_LABEL[item.state]}{item.understood ? ' · 已理解' : ''}</p>
              {item.answer_markdown && <p className={styles.answer}><MathText text={item.answer_markdown}/></p>}
            </div></li>)}</ul>}
        </section>
        <section className={styles.panel} aria-labelledby="record-slides"><h2 id="record-slides">课件图片</h2><SlidesPanel classId={classId} positionMs={0} readOnly /></section>
      </div>
    </div>
    <nav className={styles.row} style={{ marginTop: '1rem' }} aria-label="记录去向">
      {data.capture_ended_at !== null && <Link className={styles.buttonSecondary} to={`/classrooms/${classId}/processing`}>课后处理</Link>}
      <Link className={styles.buttonGhost} to={`/courses/${data.course_id}/classrooms`}>回到课程</Link>
    </nav>
  </main>;
}
