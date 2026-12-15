import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { IconBook, IconChevronDown, IconChevronRight, IconEdit, IconFocus2, IconLayersSubtract, IconPlus, IconSquare, IconUpload, IconX } from '@tabler/icons-react';
import { LocalRecordingPanel, useLocalRecorder } from '../../capture/LocalRecordingPanel';
import { LessonDialog } from '../../capture/LessonDialog';
import { ReadOnlyWhile, readableCache, useClassSessions, useCourses, useMaterials } from '../../features/data';
import { useDraft } from '../../features/classroom';
import { Button, Dialog } from '../../ui';
import { NewNote } from '../review/ClassReview';
import { Wordmark } from '../../ui/Wordmark';
import s from './AlphaStudio.module.css';

type Props = { classId: string; courseId: string; courseName: string; title: string; disabled: boolean; retryRead?: () => void };

function Drawer({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  // Closing a popover leaves the editor, selection and in-flight save mounted.
  return <aside popover="auto" className={s.drawer} id={id} aria-label={title}>
    <div className={s.drawerHead}><h2>{title}</h2>
      <button type="button" popoverTarget={id} popoverTargetAction="hide" aria-label={'关闭' + title}><IconX size={20}/></button>
    </div>
    {children}
  </aside>;
}

function Switcher({ classId, courseId }: Pick<Props, 'classId' | 'courseId'>) {
  const sessions = useClassSessions(courseId);
  const courses = useCourses();
  return <>
    <Drawer id="studio-courses" title="切换课程">
      {readableCache(courses)?.items.map(item => <Link key={item.id} to={'/courses/' + item.id + '/classrooms'}
        aria-current={item.id === courseId ? 'true' : undefined}>{item.name}<IconChevronRight size={16}/></Link>)}
      <Link to="/courses">全部课程</Link>
    </Drawer>
    <Drawer id="studio-classes" title="切换课堂">
      {readableCache(sessions)?.items.filter(item => item.course_id === courseId).map(item => item.id === classId
        ? <p key={item.id} aria-current="true">{item.title || '未命名课堂'} · 当前</p>
        : <Link key={item.id} to={'/classrooms/' + item.id + '/live'}>{item.title || '未命名课堂'}<IconChevronRight size={16}/></Link>)}
      <Link to="/classrooms">全部课堂</Link>
    </Drawer>
  </>;
}

export function AlphaStudio({ classId, courseId, courseName, title, disabled, retryRead }: Props) {
  const navigate = useNavigate();
  const recorder = useLocalRecorder();
  const recordingBusy = useSyncExternalStore(recorder?.subscribe ?? (() => () => {}),
    () => !!recorder?.exit().active || recorder?.snapshot().cloud === 'finishing');
  const [focus, setFocus] = useState(false);
  const [ending, setEnding] = useState(false);
  const [lesson, setLesson] = useState<'upload' | 'end'>();
  const [stopping, setStopping] = useState(false);
  const exit = useRef<AbortController | null>(null);
  useEffect(() => () => exit.current?.abort(), []);
  const [draftTitle] = useDraft(classId, 'new-note-title');
  const [draftBody] = useDraft(classId, 'new-note-body');
  const materials = useMaterials(courseId);
  const material = readableCache(materials)?.items[0];
  const terms = material?.glossary ?? [];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const review = '/classrooms/' + classId + '/review';
  const edit = '/courses/' + courseId + '/materials';
  const leave = async () => {
    if (exit.current) return;
    const request = new AbortController();
    exit.current = request;
    setStopping(true);
    const complete = !recorder || await recorder.finishClass(classId);
    if (request.signal.aborted) return;
    exit.current = null;
    if (!complete) {
      setStopping(false);
      setEnding(false);
      return;
    }
    setStopping(false);
    setEnding(false);
    setLesson('end');
  };
  const cancelExit = () => {
    exit.current?.abort();
    exit.current = null;
    setStopping(false);
    setEnding(false);
  };
  const hasDraft = !!(draftTitle || draftBody);
  return <main id="main-content" className={s.studio} data-focus={focus} data-testid="classroom-studio">
    <nav className={s.nav} aria-label="课堂导航">
      <Link to="/" className={s.brand}><Wordmark/></Link>
      <div className={s.crumbs}>
        <button popoverTarget="studio-courses" aria-label={'切换课程，' + courseName}><span>{courseName}</span></button>
        <IconChevronRight size={16}/>
        <button popoverTarget="studio-classes" aria-label="切换课堂">本节课堂<IconChevronDown size={15}/></button>
      </div>
      <div className={s.tools}>
        <Link to={review} aria-label="本课复习"><IconBook size={20}/><span>本课复习</span></Link>
        <button aria-label={focus ? '退出专注' : '专注模式'} aria-pressed={focus} onClick={() => setFocus(!focus)}>
          <IconFocus2 size={20}/><span>{focus ? '退出专注' : '专注模式'}</span>
        </button>
        <button popoverTarget="studio-note" aria-label="随手记" data-editing={hasDraft}>
          <IconEdit size={20}/><span>随手记</span>
        </button>
        <button className={s.end} aria-label="结束课堂" onClick={() => setEnding(true)}><IconSquare size={17}/>结束课堂</button>
      </div>
    </nav>
    <header className={s.topic}>
      <h1 ref={heading} tabIndex={-1} title={title}>{title}</h1>
      <div className={s.resources}>
        <button popoverTarget="studio-files"><IconLayersSubtract size={19}/>本节课件<IconChevronDown size={15}/></button>
        <button popoverTarget="studio-terms"><IconBook size={18}/>本节术语</button>
        <button type="button" disabled={disabled || recordingBusy}
          onClick={() => setLesson('upload')}><IconUpload size={17}/>上传录音</button>
        {terms.slice(0, 2).map(({ term }, i) => <button key={i} className={s.tag} popoverTarget="studio-terms"><span>{term}</span></button>)}
        <Link to={edit} aria-label="编辑课程术语" title="编辑课程术语"><IconPlus size={17}/></Link>
      </div>
      {disabled && <p role="status">当前只读，暂时不能录音、发送提问或保存笔记。
        {retryRead && <button type="button" onClick={retryRead}>重新读取课堂</button>}
      </p>}
    </header>
    <LocalRecordingPanel classId={classId} title={title} disabled={disabled}/>
    <Switcher classId={classId} courseId={courseId}/>
    <Drawer id="studio-files" title="本节课件">
      <h3>课程大纲</h3>
      <p>{material?.syllabus || (materials.isError ? '资料读取失败。' : '还没有课程大纲。')}</p>
      <p>当前可查看课程文字资料，暂不支持上传整份课件或图片。</p>
      <Link to={edit}>管理课程资料</Link>
    </Drawer>
    <Drawer id="studio-terms" title="本节术语">
      <p>来自本门课程的术语词表</p>
      {terms.length ? <dl>{terms.map(({ term, meaning }, i) => <div key={i}><dt>{term}</dt><dd>{meaning}</dd></div>)}</dl>
        : <p>{materials.isError ? '术语读取失败。' : '课程中尚未添加术语。'}</p>}
      <Link to={edit}>编辑术语词表</Link>
    </Drawer>
    <Drawer id="studio-note" title="随手记">
      <ReadOnlyWhile stale={disabled}><NewNote classId={classId}/></ReadOnlyWhile>
      <Link to={review}>历史笔记与版本</Link>
      <Link to={'/classrooms/' + classId + '/record'}>课堂记录</Link>
    </Drawer>
    {lesson && <LessonDialog classId={classId} title={title} mode={lesson} disabled={disabled}
      close={leaving => { if (lesson === 'end' && !leaving) navigate(review); else setLesson(undefined); }}
      review={() => navigate(review)}/>}
    {ending && <Dialog open title="结束课堂？" onOpenChange={open => { if (!open) cancelExit(); }}
      description="将停止本节录音，等最后一句字幕到达后询问是否整理笔记。录音请及时下载，随堂问答离开后不保留。">
      {hasDraft && <p>随手记还有未保存的内容，进入复习后可以继续编辑。刷新或退出会丢失草稿。</p>}
      {stopping && <p role="status">正在收尾，请等待最后一段字幕。留在课堂可继续查看或停止发送。</p>}
      <div className={s.actions}><Button variant="ghost" onClick={cancelExit}>留在课堂</Button>
        <Button disabled={stopping} onClick={() => void leave()}>结束并去复习</Button></div>
    </Dialog>}
  </main>;
}
