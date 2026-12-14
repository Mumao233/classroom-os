import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { IconArrowRight, IconKey, IconLogout } from '@tabler/icons-react';
import { AuthError } from '../api/auth-client';
import { Button, Input } from '../ui';
import { Wordmark } from '../ui/Wordmark';
import { Notebook, type Session } from './api';
import { Workspace } from './Workspace';
import s from './text.module.css';

const expired = '登录已过期或账号已切换，请重新打开工作区。';
const unavailable = '暂时无法连接服务器，请检查网络后重试。';
type Screen = { mode: 'starting' } | { mode: 'login' } | { mode: 'closed' } | { mode: 'mfa'; challenge: string }
  | { mode: 'signed'; session: Session; required: boolean };

function Brand() {
  return <div className={s.brand}><Wordmark/><span>Classroom OS</span></div>;
}

function Totp() {
  return <Input label="验证器验证码" name="code" inputMode="numeric" autoComplete="one-time-code"
    pattern="[0-9]{6}" maxLength={6} placeholder="6 位数字" required />;
}

export default function TextApp() {
  const [book] = useState(() => new Notebook());
  const [screen, setScreen] = useState<Screen>({ mode: 'starting' });
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState('');
  const writing = useRef(false);
  const dirty = useRef(false);
  const lock = useRef(false);
  const generation = useRef(0);
  const invalidate = useCallback(() => { generation.current++; }, []);
  const channel = useRef<BroadcastChannel | null>(null);

  const close = useCallback((reason = expired) => {
    generation.current++;
    book.auth.clear();
    dirty.current = false;
    setScreen({ mode: 'closed' });
    setMessage(reason);
    setNotice('');
  }, [book]);

  useEffect(() => {
    const attempt = ++generation.current;
    let live = true;
    if (location.search || location.hash || location.pathname !== '/') history.replaceState(null, '', '/');
    if (typeof BroadcastChannel !== 'undefined') {
      channel.current = new BroadcastChannel('classroom-text-session');
      channel.current.onmessage = () => { if (live) close(); };
    }
    void book.start().then(account => {
      if (live && generation.current === attempt) setScreen(account ? { mode: 'signed', ...account } : { mode: 'login' });
    }, () => { if (live && generation.current === attempt) close(unavailable); });
    const leave = (event: BeforeUnloadEvent) => {
      if (dirty.current || writing.current) { event.preventDefault(); event.returnValue = true; }
    };
    const suspend = () => close();
    window.addEventListener('beforeunload', leave);
    window.addEventListener('pagehide', suspend);
    return () => {
      live = false;
      invalidate();
      window.removeEventListener('beforeunload', leave);
      window.removeEventListener('pagehide', suspend);
      channel.current?.close();
      book.auth.clear();
    };
  }, [book, close, invalidate]);

  useEffect(() => {
    if (screen.mode !== 'signed') return;
    let live = true;
    let checking = false;
    const verify = async () => {
      if (!live || checking || lock.current || document.hidden) return;
      checking = true;
      try { await book.validate(screen.session, screen.required); }
      catch (error) {
        // A transient outage should not erase an unsaved draft.
        if (live && !lock.current && error instanceof AuthError &&
          (error.status === 401 || error.status === 403 || error.code === 'STALE_ACCOUNT')) close();
      } finally { checking = false; }
    };
    window.addEventListener('focus', verify);
    document.addEventListener('visibilitychange', verify);
    const timer = window.setInterval(verify, 30_000);
    return () => {
      live = false;
      window.removeEventListener('focus', verify);
      document.removeEventListener('visibilitychange', verify);
      window.clearInterval(timer);
    };
  }, [book, close, screen]);

  async function perform(form: HTMLFormElement | null) {
    if (lock.current || writing.current) return;
    if (!form && dirty.current && !window.confirm('当前笔记还没保存，确定放弃这次修改并退出吗？')) return;
    const attempt = ++generation.current;
    lock.current = true;
    setBusy(true);
    setMessage('');
    setNotice('');
    try {
      const fields = form ? new FormData(form) : null;
      const value = (name: string) => String(fields?.get(name) ?? '');
      if (screen.mode === 'login' || screen.mode === 'mfa') {
        const result = screen.mode === 'login'
          ? await book.auth.login({ email: value('email').trim(), password: value('password'), remember_me: false, device_name: '浏览器' })
          : await book.auth.totp(screen.challenge, value('code'));
        if (generation.current !== attempt) return;
        if (result.state === 'mfa_required') { setScreen({ mode: 'mfa', challenge: result.challenge_id }); return; }
        if (result.state !== 'authenticated') { close('需要管理员协助恢复账号。'); return; }
        channel.current?.postMessage('changed');
        const account = await book.start(result);
        if (generation.current !== attempt) return;
        if (!account) { close(); return; }
        setScreen({ mode: 'signed', ...account });
      } else if (screen.mode === 'signed') {
        if (form) {
          const next = value('next');
          if (next === value('password')) { setMessage('请使用与当前密码不同的新密码。'); return; }
          if (next !== value('repeat')) { setMessage('两次输入的新密码不一致。'); return; }
          await book.auth.change('changePassword', { kind: 'account', id: screen.session.user.id },
            { new_password: next }, value('password'), value('code') || undefined, '/auth/password/change',
            () => book.validate(screen.session, screen.required));
        } else await book.auth.logout();
        if (generation.current !== attempt) return;
        channel.current?.postMessage('changed');
        dirty.current = false;
        book.auth.clear();
        setScreen({ mode: 'starting' });
        setChanging(false);
        const account = await book.start();
        if (generation.current !== attempt) return;
        if (account) { close('会话已变化，请重新核对当前账号。'); return; }
        setScreen({ mode: 'login' });
        setNotice(form ? '密码已修改，请使用新密码重新登录。' : '已退出登录。');
      }
    } catch (error) {
      if (generation.current !== attempt) return;
      if (!form) { close('无法确认是否退出。请重新打开页面核对，离开前务必确认已退出。'); return; }
      if (error instanceof AuthError) {
        if (error.code === 'RESULT_UNKNOWN') { close('操作结果未确认，请重新打开页面核对。'); return; }
        if (['AUTH_CONTEXT_EXPIRED', 'STALE_ACCOUNT'].includes(error.code)) { close(); return; }
        const signed = screen.mode === 'signed';
        if (signed && !book.auth.holds(screen.session)) {
          if (error.status !== 422 && error.status !== 429) {
            close(error.status >= 500 ? '密码修改结果未确认，请重新打开页面核对。' : expired);
            return;
          }
          try { await book.resumeAfterRejection(screen.session, screen.required); }
          catch (problem) {
            if (generation.current === attempt) {
              const stale = problem instanceof AuthError && problem.code === 'STALE_ACCOUNT';
              close(stale ? expired : '未能核实当前登录状态，请稍后重新打开。');
            }
            return;
          }
          if (generation.current !== attempt) return;
          form.reset();
        }
        const freshCode = signed && screen.session.user.mfa_enabled ? '请等待下一组验证码。' : '';
        if (error.status === 429) { setMessage('尝试过于频繁，请稍后重试。' + freshCode); return; }
        if (error.status === 401 || error.status === 403) { setMessage('请核对登录信息。已用过的验证码需要等下一组。'); return; }
        if (error.status === 422) {
          setMessage(signed ? '密码未修改。请检查长度，避免使用常用或容易猜到的密码。' + freshCode : '请检查登录信息的格式。');
          return;
        }
      }
      if (screen.mode === 'signed' && !book.auth.signedIn) close(unavailable);
      else setMessage(unavailable);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const submit = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); void perform(event.currentTarget); };
  const alert = message && <p className={s.alert} role="alert">{message}</p>;

  if (screen.mode === 'signed') {
    const { session, required } = screen;
    const min = session.user.role === 'admin' ? 12 : 6;
    return <div className={s.app}>
      <header className={s.bar}>
        <Brand />
        <span className={s.email}>{session.user.email}</span>
        {!required && !changing && <Button variant="ghost" disabled={busy} onClick={() => {
          if (writing.current) return;
          if (dirty.current) { setMessage('请先保存当前笔记或取消修改，再修改密码。'); return; }
          setMessage(''); setChanging(true);
        }}><IconKey size={18} aria-hidden />修改密码</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => void perform(null)}><IconLogout size={18} aria-hidden />退出登录</Button>
      </header>
      {required || changing ? <main className={s.center}>
        <form method="post" className={s.form} onSubmit={submit} aria-label="修改密码">
          <h1>{required ? '首次登录，请修改密码' : '修改密码'}</h1>
          <p>请设置至少 {min} 位的新密码。修改后需要重新登录。</p>
          <Input label="当前密码" type="password" name="password" autoComplete="current-password" maxLength={2048} required />
          <Input label="新密码" type="password" name="next" autoComplete="new-password" minLength={min} maxLength={2048} required />
          <Input label="确认新密码" type="password" name="repeat" autoComplete="new-password" minLength={min} maxLength={2048} required />
          {session.user.mfa_enabled && <><Totp /><p>请等待验证器更新，使用与刚才登录时不同的新验证码。</p></>}
          {alert}
          <Button type="submit" disabled={busy}>{busy ? '正在确认…' : '确认修改'}</Button>
          {!required && <Button variant="ghost" disabled={busy} onClick={() => { setChanging(false); setMessage(''); }}>取消</Button>}
        </form>
      </main> : <>{alert}<Workspace key={session.session_id} book={book} session={session} close={close} dirty={dirty} writing={writing}
        locked={busy} onEdit={() => setMessage('')} /></>}
    </div>;
  }

  return <div className={s.welcome}>
    <div className={s.intro}>
      <Brand />
      <div><h1>课堂笔记</h1><p>按学期整理课程，随时回看每一堂课的重点。</p></div>
      <div className={s.paper} aria-hidden><i /><i /><i /><i /></div>
    </div>
    <main className={s.center}>
      <form key={screen.mode} className={s.form} method="post" onSubmit={submit}>
        {screen.mode === 'starting' && <p role="status">正在核对登录状态…</p>}
        {screen.mode === 'closed' && <><h2>重新连接</h2>{alert}<Button onClick={() => location.reload()}>重新打开</Button></>}
        {screen.mode === 'login' && <>
          <h2>登录课间</h2>
          <p>请使用内测账号登录，首次登录需要修改密码。</p>
          {notice && <p role="status">{notice}</p>}
          <Input label="邮箱" type="email" name="email" autoComplete="username" required maxLength={254} />
          <Input label="密码" type="password" name="password" autoComplete="current-password" required maxLength={2048} />
          {alert}
          <Button type="submit" disabled={busy}>{busy ? '正在登录…' : '登录'} <IconArrowRight size={19} aria-hidden /></Button>
        </>}
        {screen.mode === 'mfa' && <>
          <h2>双重验证</h2><p>在验证器中查看当前账号的动态验证码。</p><Totp />{alert}
          <Button disabled={busy} type="submit">验证</Button>
          <Button disabled={busy} variant="ghost" onClick={() => { setScreen({ mode: 'login' }); setMessage(''); }}>返回登录</Button>
        </>}
      </form>
    </main>
  </div>;
}
