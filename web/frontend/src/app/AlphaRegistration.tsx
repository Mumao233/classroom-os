import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AuthError, type AuthClient } from '../api/auth-client';
import { Button, Input } from '../ui';
import signIn from '../text/text.module.css';
import styles from './AuthWorkbench.module.css';

const version = 'alpha-privacy-v1';
const prefix = '/alpha-registration';

export function RegistrationPrivacy() {
  return <details className={styles.privacy}>
    <summary>隐私告知</summary>
    <p><strong>邮箱验证</strong> 邮箱用于注册、登录和账号安全管理。点击发送后，本站委托阿里云邮件推送向该邮箱发送验证码。验证码仅用于本次注册，10 分钟内有效。</p>
    <p><strong>防止滥用</strong> 本站用邮箱和来源 IP 的摘要限制发送和验证次数。发码记录保留 24 小时，验证尝试记录保留 10 分钟，到期后分别在下一次发码或验证时清理。</p>
    <p><strong>保存与管理</strong> 账号使用期间，本站保存账号资料、密码哈希、同意记录和你保存的课程、课堂与笔记。管理员可以查看账号状态和用量统计。归档不会删除内容。</p>
    <p><strong>录音与 AI</strong> 注册不会开麦或发送课堂材料。云端转写和问答需要另行确认，接收方和模型以每次确认页为准。本站不保存原音，服务商可能保存发送给它的内容。</p>
    <p><strong>你的选择</strong> 可在登录后的设置中查看和修改个人资料。需要删除个人数据或撤回同意，请在「问题反馈」选择「其他」并说明申请范围。提交申请不会立即删除数据，请勿附上密码、验证码或密钥。</p>
  </details>;
}

// A public feature check must never clear the login form's pre-authentication cookie or CSRF token.
export function useRegistrationStatus() {
  const [state, setState] = useState<'loading' | 'open' | 'closed' | 'unavailable'>('loading');
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 8000);
    let active = true;
    void fetch('/api/web/v1' + prefix + '/status', {
      method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
    }).then(async response => {
      if (response.status !== 200) throw new Error();
      const data = await response.json();
      if (data?.privacy_version !== version || typeof data.enabled !== 'boolean') throw new Error();
      if (active) setState(data.enabled ? 'open' : 'closed');
    }).catch(() => { if (active) setState('unavailable'); }).finally(() => window.clearTimeout(timer));
    return () => { active = false; window.clearTimeout(timer); controller.abort(); };
  }, []);
  return state;
}

export function RegistrationAccess({ disabled, start }: { disabled: boolean; start: () => void }) {
  const state = useRegistrationStatus();
  return <div className={styles.entry}>
    {state === 'open' ? <><span>还没有账号？</span><Button variant="ghost" disabled={disabled} onClick={start}>注册账号</Button></>
      : state === 'closed' ? '暂未开放新账号注册，已有账号可照常登录。'
      : state === 'unavailable' ? '暂时无法确认注册状态，已有账号可照常登录。' : null}
  </div>;
}

type Props = {
  client: AuthClient; initialEmail: string; resendAt: number; setResendAt: (time: number) => void;
  back: (email: string, completed: boolean) => void; expired: () => void;
};
type Action = 'code' | 'register';

function failure(action: Action, error: unknown) {
  const status = error instanceof AuthError ? error.status : 0;
  if (status === 429) return '操作过于频繁，请稍后再试。';
  if (status === 503) return '注册服务暂不可用，请稍后再试。已有账号可返回登录。';
  if (status === 400) return '验证码不正确或已失效，请核对邮箱和最新的验证码。';
  if (status === 422) return action === 'code' ? '请检查邮箱格式。' : '请检查邮箱和验证码，避免使用过于简单的密码。';
  return action === 'code' ? '暂时无法确认发送结果。请先查收邮件，稍后可重新发送。'
    : '暂时无法确认注册结果。请先返回登录，使用刚设置的密码尝试登录。';
}

export function AlphaRegistration({ client, initialEmail, resendAt, setResendAt, back, expired }: Props) {
  const [email, setEmail] = useState(initialEmail);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now);
  const remaining = Math.max(0, Math.ceil((resendAt - now) / 1000));
  const cooling = remaining > 0;
  const form = useRef<HTMLFormElement>(null);
  const pending = useRef<AbortController | null>(null);
  const field = (name: string) => form.current!.elements.namedItem(name) as HTMLInputElement;

  useEffect(() => {
    if (!cooling) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [cooling]);
  useEffect(() => {
    const clear = () => {
      pending.current?.abort();
      pending.current = null;
      if (form.current) for (const name of ['verification', 'password', 'repeat']) field(name).value = '';
    };
    const leave = () => { clear(); setBusy(null); setNotice(''); };
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); clear(); };
  }, []);

  async function send(action: Action) {
    if (pending.current || (action === 'code' && resendAt > Date.now())) return;
    if (!field('email').reportValidity()) return;
    const address = email.trim();
    let body: object = { email: address };
    setError('');
    setNotice('');
    if (action === 'register') {
      const code = field('verification').value;
      const password = field('password').value;
      if (!/^[0-9]{6}$/.test(code)) { setError('请填写邮件中的 6 位数字验证码。'); return; }
      if ([...password].length < 6 || [...password].length > 1024) { setError('密码长度应为 6 至 1024 个字符。'); return; }
      if (password !== field('repeat').value) { setError('两次输入的密码不一致。'); return; }
      if (!field('privacy').checked) { setError('请先阅读并同意隐私告知。'); return; }
      body = { email: address, code, password, privacy_accepted: true, privacy_version: version };
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 20_000);
    pending.current = controller;
    setBusy(action);
    const cooldown = () => { const time = Date.now(); setNow(time); setResendAt(time + 60_000); };
    try {
      const result = await client.request<{ accepted: boolean; cooldown_seconds?: number; expires_in?: number }>(
        prefix + '/' + action, body, { signal: controller.signal });
      if (pending.current !== controller) return;
      if (result?.accepted !== true) throw new AuthError('RESULT_UNKNOWN');
      if (action === 'register') { back(address, true); return; }
      if (result.cooldown_seconds !== 60 || result.expires_in !== 600) throw new AuthError('RESULT_UNKNOWN');
      cooldown();
      field('verification').value = '';
      setNotice('如该邮箱可用于注册，请查收 6 位验证码，有效期为 10 分钟。也请检查垃圾邮件。');
    } catch (reason) {
      if (pending.current !== controller) return;
      if (reason instanceof AuthError && (reason.code === 'AUTH_CONTEXT_EXPIRED' || [401, 403].includes(reason.status))) {
        expired(); return;
      }
      if (action === 'code' && !(reason instanceof AuthError && reason.status === 422)) cooldown();
      setError(failure(action, reason));
    } finally {
      window.clearTimeout(timer);
      if (pending.current === controller) { pending.current = null; setBusy(null); }
    }
  }
  const submit = (event: FormEvent) => { event.preventDefault(); void send('register'); };
  return <form method="post" ref={form} className={signIn.form + ' ' + styles.signup} onSubmit={submit}>
    <h2>注册课间</h2>
    <p>通过邮箱验证创建学生账号。验证码由阿里云邮件推送发送。</p>
    <Input label="邮箱" name="email" type="email" autoComplete="username" required maxLength={254}
      value={email} disabled={!!busy} onChange={event => {
        setEmail(event.target.value); field('verification').value = ''; setNotice(''); setError('');
      }}/>
    <div className={styles.verification}>
      <Input label="邮箱验证码" name="verification" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required disabled={!!busy}/>
      <Button variant="secondary" disabled={!!busy || remaining > 0 || !email.trim()} onClick={() => void send('code')}>
        {busy === 'code' ? '发送中…' : remaining ? remaining + ' 秒后重发' : resendAt ? '重新发送' : '发送验证码'}
      </Button>
    </div>
    {notice && <p role="status">{notice}</p>}
    <Input label="设置密码" name="password" type="password" autoComplete="new-password" placeholder="至少 6 个字符" required minLength={6} maxLength={2048} disabled={!!busy}/>
    <Input label="确认密码" name="repeat" type="password" autoComplete="new-password" required minLength={6} maxLength={2048} disabled={!!busy}/>
    <RegistrationPrivacy/>
    <label className={styles.check}><input type="checkbox" name="privacy" required disabled={!!busy}/>我已阅读并同意隐私告知</label>
    {error && <p role="alert" className={signIn.alert}>{error}</p>}
    <Button type="submit" disabled={!!busy}>{busy === 'register' ? '正在注册…' : '完成注册'}</Button>
    <Button variant="ghost" disabled={!!busy} onClick={() => back(email.trim(), false)}>返回登录</Button>
  </form>;
}
