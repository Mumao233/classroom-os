import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent } from 'react';
import type { components } from '../../generated/openapi';
import { ApiClientError } from '../../api/client';
import { describeError, isConflict, useAppData, useInvalidateAccount } from '../../features/data';
import { useSlides } from '../../features/classroom';
import { useRevocationVersion } from '../../features/operations';
import { formatClock } from '../../domain/classroom';
import styles from './classroom.module.css';

type S = components['schemas'];
const TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
const MAX_BYTES = 16_000_000;
const validId = (id: unknown) => typeof id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
type Preview = { asset: string; url: string };

function release(previews: Map<string, Preview>, id: string) {
  const preview = previews.get(id);
  if (preview) {
    previews.delete(id);
    URL.revokeObjectURL(preview.url);
  }
}

async function digests(bytes: Uint8Array<ArrayBuffer>) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return { hex: [...hash].map(value => value.toString(16).padStart(2, '0')).join(''), base64: btoa(String.fromCharCode(...hash)) };
}

/**
 * UI-CLASS-08 (partial): add a picture by file or paste, rotate or remove it. Every change creates
 * a new slide version; earlier versions stay valid sources. Sending a picture to a model needs its
 * own confirmation in the plan dialog, never here.
 */
export function SlidesPanel({ classId, positionMs, readOnly }: { classId: string; positionMs: number; readOnly: boolean }) {
  const { api, online, accountKey, revocation } = useAppData();
  const invalidate = useInvalidateAccount();
  useRevocationVersion();
  const revoked = revocation?.isClassRevoked(classId) === true;
  const slides = useSlides(classId, !revoked);
  const writable = online && !readOnly && !revoked && !slides.isError;
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<'upload' | 'update' | null>(null);
  const pending = useRef<AbortController | null>(null);
  const [previews] = useState(() => new Map<string, Preview>());
  useLayoutEffect(() => () => { pending.current?.abort(); }, [classId, accountKey, writable]);
  useLayoutEffect(() => () => {
    for (const id of previews.keys()) release(previews, id);
  }, [classId, accountKey, revoked, previews]);
  useEffect(() => {
    for (const slide of slides.data?.items ?? []) {
      if (slide.removed) release(previews, slide.id);
    }
  }, [slides.data, previews]);

  // File reads and hashing cannot be aborted. Check again after each step,
  // even if a transport ignored cancellation. Never replay a write on close.
  const run = async (action: 'upload' | 'update', work: (signal: AbortSignal, check: () => void) => Promise<void>) => {
    if (!writable || pending.current || revocation?.isClassRevoked(classId)) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    const check = () => {
      if (revocation?.isClassRevoked(classId)) controller.abort();
      signal.throwIfAborted();
    };
    setError(null); setStatus(null); setBusy(action);
    try { await work(signal, check); }
    catch (caught) {
      if (!signal.aborted && !revocation?.isClassRevoked(classId)) {
        setError(caught);
        if (isConflict(caught)) void invalidate();
      }
    } finally {
      pending.current = null;
      setBusy(null);
    }
  };

  const upload = (file: File) => run('upload', async (signal, check) => {
    if (!TYPES.includes(file.type as typeof TYPES[number])) { setStatus('只支持 PNG、JPEG 或 WebP 图片。'); return; }
    if (file.size < 1 || file.size > MAX_BYTES) { setStatus('图片不能超过 16,000,000 字节。'); return; }
    const bytes = new Uint8Array(await file.arrayBuffer());
    check();
    if (bytes.byteLength !== file.size) throw new ApiClientError('invalid_response');
    const digest = await digests(bytes);
    check();
    const verify = { sha256: digest.hex, byte_length: file.size };
    // Truncate the generated labels by code point, never in the middle of a character.
    const filename = [...file.name].slice(0, 200).join('') || 'pasted-image';
    const title = [...file.name.replace(/\.[a-z0-9]+$/i, '')].slice(0, 160).join('') || '课件图片';
    const created = await api.createMediaUpload({ purpose: 'slide', class_session_id: classId,
      mime_type: file.type as S['MediaUploadCreate']['mime_type'], ...verify, filename }, crypto.randomUUID(), signal);
    check();
    if (created?.state !== 'staging' || !validId(created.id) || !validId(created.asset_id)) throw new ApiClientError('invalid_response');
    const uploaded = await api.putMediaContent(created, bytes, digest.base64, crypto.randomUUID(), signal);
    check();
    if (uploaded?.state !== 'uploaded' || uploaded.id !== created.id || uploaded.asset_id !== created.asset_id) throw new ApiClientError('invalid_response');
    const asset = await api.completeMediaUpload(created.id, verify, crypto.randomUUID(), signal);
    check();
    if (asset?.state !== 'available' || asset.kind !== 'slide' || asset.id !== created.asset_id || asset.class_session_id !== classId
      || asset.mime_type !== file.type || asset.sha256 !== verify.sha256 || asset.byte_length !== verify.byte_length) throw new ApiClientError('invalid_response');
    const body = { asset_id: asset.id, title, start_ms: Math.max(0, Math.floor(positionMs)), end_ms: null };
    const slide = await api.createSlide(classId, body, crypto.randomUUID(), signal);
    check();
    if (slide?.class_session_id !== classId || slide.asset_id !== asset.id || !validId(slide.id) || !validId(slide.version_id)
      || slide.revision !== 1 || slide.rotation !== '0' || slide.removed !== false
      || slide.start_ms !== body.start_ms || slide.end_ms !== body.end_ms || slide.title !== body.title) throw new ApiClientError('invalid_response');
    release(previews, slide.id);
    // The write has already succeeded. A missing local preview must not invite a duplicate upload.
    try { previews.set(slide.id, { asset: asset.id, url: URL.createObjectURL(file) }); } catch { /* optional preview */ }
    setStatus(`已添加「${slide.title}」，关联时间 ${formatClock(slide.start_ms)}。`);
    void invalidate();
  });
  const change = (slide: S['Slide'], body: { rotate: 'left' | 'right' } | { removed: true }, done: string) => run('update', async (signal, check) => {
    const updated = await api.updateSlide(slide.id, { base_revision: slide.revision, ...body }, crypto.randomUUID(), signal);
    check();
    const delta = 'rotate' in body ? (body.rotate === 'left' ? 270 : 90) : 0;
    if (updated?.id !== slide.id || updated.class_session_id !== classId || updated.asset_id !== slide.asset_id
      || !validId(updated.version_id) || updated.version_id === slide.version_id || updated.revision !== slide.revision + 1
      || updated.removed !== ('removed' in body) || updated.rotation !== String((Number(slide.rotation) + delta) % 360)
      || updated.title !== slide.title || updated.start_ms !== slide.start_ms || updated.end_ms !== slide.end_ms) throw new ApiClientError('invalid_response');
    if (updated.removed) release(previews, slide.id);
    setStatus(done);
    void invalidate();
  });
  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!writable || pending.current) return;
    const file = [...event.clipboardData.files].find(item => item.type.startsWith('image/'));
    if (file) { event.preventDefault(); void upload(file); }
  };
  if (revoked) return <p role="alert" className={styles.error}>该课堂已不可用。</p>;
  const visible = (slides.data?.items ?? []).filter(item => !item.removed).sort((a, b) => a.start_ms - b.start_ms);
  const removedCount = (slides.data?.items ?? []).length - visible.length;

  return <div className={styles.stack} onPaste={onPaste} data-testid="slides-panel">
    {!readOnly && <div className={styles.field}>
      <label htmlFor={`slide-file-${classId}`}>添加课件图片（也可以在此处粘贴）</label>
      <input id={`slide-file-${classId}`} type="file" accept={TYPES.join(',')} disabled={!!busy || !writable} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void upload(file); }} />
      <span className={styles.hint}>图片会关联到当前时间 {formatClock(positionMs)}。添加图片不会发送给 AI。{!online ? '离线时不能上传。' : ''}</span>
    </div>}
    {busy && <p role="status" className={styles.muted}>{busy === 'upload' ? '正在上传并校验图片…' : '正在更新图片…'}</p>}
    {status && <p role="status" className={styles.small}>{status}</p>}
    {error !== null && <p role="alert" className={styles.error}>{describeError(error)}</p>}
    {slides.isError ? <p role="alert" className={styles.error}>{describeError(slides.error)}</p>
      : slides.isPending ? <p role="status" className={styles.muted}>正在读取课件图片…</p>
      : visible.length === 0 ? <p className={`${styles.small} ${styles.muted}`}>还没有课件图片。</p>
      : <ul className={styles.list} aria-label="课件图片">{visible.map(slide => {
        const preview = previews.get(slide.id);
        return <li key={slide.id} className={styles.listItem} data-slide-version={slide.version_id}>
          <span className={styles.slideThumb} aria-hidden="true">{preview && preview.asset === slide.asset_id ? <img src={preview.url} alt="" style={{ transform: `rotate(${slide.rotation}deg)` }} /> : '预览不可用'}</span>
          <div><strong>{slide.title}</strong><p className={`${styles.small} ${styles.muted}`}>{formatClock(slide.start_ms)} 起 · 旋转 {slide.rotation}° · 版本 {slide.revision}</p></div>
          {!readOnly && <div className={styles.row}>
            <button type="button" className={styles.buttonGhost} disabled={!!busy || !writable} onClick={() => void change(slide, { rotate: 'left' }, `「${slide.title}」已向左旋转，旧版本仍作为历史来源保留。`)}>向左旋转</button>
            <button type="button" className={styles.buttonGhost} disabled={!!busy || !writable} onClick={() => void change(slide, { rotate: 'right' }, `「${slide.title}」已向右旋转，旧版本仍作为历史来源保留。`)}>向右旋转</button>
            <button type="button" className={styles.buttonGhost} disabled={!!busy || !writable} onClick={() => void change(slide, { removed: true }, `「${slide.title}」已从课堂移除；引用过它的旧来源不受影响。`)}>移除</button>
          </div>}
        </li>;
      })}</ul>}
    {removedCount > 0 && <p className={`${styles.small} ${styles.muted}`}>已移除 {removedCount} 张图片，历史来源仍保留原版本。</p>}
    <p className={`${styles.small} ${styles.muted}`}>暂不显示已上传的图片内容，只能预览本页刚添加的图片。</p>
  </div>;
}
