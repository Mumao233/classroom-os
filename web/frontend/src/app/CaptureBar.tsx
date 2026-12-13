import { useState } from 'react';
import { useNavigate } from 'react-router';
import { IconPlayerStop } from '@tabler/icons-react';
import { formatClock } from '../domain/classroom';
import { flowItems, inputWaitLabel } from '../domain/flows';
import { describeError, useAppData, useInvalidateAccount } from '../features/data';
import { stopCapture, useClassSession, useClassroomShell, type BoundCapture } from '../features/classroom';
import styles from './Shell.module.css';

/** The running capture, on every page: which class, how long, what is confirmed, and how to end it. */
export function CaptureBar({ bound }: { bound: BoundCapture }) {
  const app = useAppData();
  const shell = useClassroomShell();
  const session = useClassSession(bound.classId);
  const navigate = useNavigate();
  const invalidate = useInvalidateAccount();
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    try {
      const result = await stopCapture(app.api, shell, bound.classId, () => crypto.randomUUID());
      void invalidate();
      // An unconfirmed stop opens the processing page, where it can be sent again.
      if (!result.confirmed) navigate(`/classrooms/${bound.classId}/processing`, { state: { stopError: describeError(result.error) } });
    } catch { void invalidate(); } finally { setStopping(false); }
  };
  const capture = bound.inputWait ?? bound.flows.capture;
  const flows = flowItems({ ...bound.flows, capture }).filter(item => item.key === 'capture' || item.key === 'upload' || item.key === 'asr');
  return <div className={styles.captureBar} role="region" aria-label="正在进行的课堂采集" data-testid="capture-bar">
    <button type="button" className={styles.captureTitle} onClick={() => navigate(`/classrooms/${bound.classId}/live`)}>{capture === 'recording' && <span className={styles.recordDot}/>}
      <span><strong>{bound.inputWait ? inputWaitLabel[bound.inputWait] : capture === 'paused' ? '采集已暂停' : capture === 'failed' ? '采集输入已中断' : '正在采集'}</strong><small>{session.data?.title || '课堂'}</small></span>
      <strong aria-label="采集时长">{formatClock(shell.capture.positionMs(bound.classId))}</strong></button>
    <div className={styles.flowList} aria-label="采集、上传与转写状态">{flows.map(item => <span key={item.key} className={item.abnormal ? styles.flowWarning : ''}>{item.name} · {item.label}</span>)}</div>
    <button type="button" className={styles.stopButton} disabled={stopping} onClick={() => void stop()}><IconPlayerStop size={17}/> {stopping ? '正在结束…' : '结束'}</button>
  </div>;
}
