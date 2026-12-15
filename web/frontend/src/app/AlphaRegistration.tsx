import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AuthError, type AuthClient } from '../api/auth-client';
import { Button, Dialog, Input } from '../ui';
import { HelpButton } from './HelpCenter';
import { agreements } from './registrationAgreements';
import signIn from '../text/text.module.css';
import styles from './AuthWorkbench.module.css';

const privacyVersion = agreements.privacy.version;
const termsVersion = agreements.terms.version;
const prefix = '/alpha-registration';

type Agreement = keyof typeof agreements;
const kinds = ['terms', 'privacy'] as const;

// Opening or closing a document never checks a box or submits the surrounding form.
function AgreementButton({ kind, inline = false }: { kind: Agreement; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  const { title, version, sections } = agreements[kind];
  return <>
    <Button variant="ghost" className={styles.agreementButton} aria-label={title} aria-haspopup="dialog"
      onClick={() => setOpen(true)}>{inline ? '《' + title + '》' : title}</Button>
    {open && <Dialog open onOpenChange={setOpen} title={title} description={'课间 · ' + version}>
      <article className={styles.agreementText}>
        {sections.map(([heading, body]) => <section key={heading}><h3>{heading}</h3><p>{body}</p></section>)}
      </article>
      <Button variant="secondary" onClick={() => setOpen(false)}>返回</Button>
    </Dialog>}
  </>;
}

export function RegistrationPrivacy({ help = false }: { help?: boolean }) {
  return <div className={styles.agreementLinks}>
    {kinds.map(kind => <AgreementButton kind={kind} key={kind} />)}
    {help && <HelpButton/>}
  </div>;
}

function AgreementChecks({ disabled }: { disabled: boolean }) {
  return <div className={styles.agreementChecks}>
    {kinds.map(kind => <div className={styles.agreementRow} key={kind}>
      <label>
        <input type="checkbox" name={kind} autoComplete="off" required disabled={disabled}
          aria-label={'我已阅读并同意《' + agreements[kind].title + '》'} />
        我已阅读并同意
      </label>
      <AgreementButton kind={kind} inline />
    </div>)}
  </div>;
}

type CodeTiming = { cooldown_seconds: number; expires_in: number };
function validTiming(data: Partial<CodeTiming>): data is CodeTiming {
  const { cooldown_seconds: wait, expires_in: expiry } = data;
  return typeof wait === 'number' && Number.isInteger(wait) && wait >= 30 && wait <= 600
    && typeof expiry === 'number' && Number.isInteger(expiry) && expiry >= 60 && expiry <= 600;
}

// A public feature check must never clear the login form's pre-authentication cookie or CSRF token.
export function useRegistrationStatus() {
  const [state, setState] = useState<'loading' | 'open' | 'verify' | 'closed' | 'unavailable'>('loading');
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 8000);
    let active = true;
    void fetch('/api/web/v1' + prefix + '/status', {
      method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
    }).then(async response => {
      if (response.status !== 200) throw new Error();
      const data = await response.json();
      const enabled = data?.enabled;
      const verifyOnly = data?.verify_only === true;
      if (data?.privacy_version !== privacyVersion || data.terms_version !== termsVersion
        || typeof enabled !== 'boolean' || !validTiming(data)) throw new Error();
      if (active) setState(enabled ? 'open' : verifyOnly ? 'verify' : 'closed');
    }).catch(() => { if (active) setState('unavailable'); }).finally(() => window.clearTimeout(timer));
    return () => { active = false; window.clearTimeout(timer); controller.abort(); };
  }, []);
  return state;
}

export function RegistrationAccess({ disabled, start }: { disabled: boolean; start: (verifyOnly: boolean) => void }) {
  const state = useRegistrationStatus();
  return <div>
    <div className={styles.entry}>
      {state === 'open' ? <><span>还没有账号？</span><Button variant="ghost" disabled={disabled} onClick={() => start(false)}>注册账号</Button></>
        : state === 'verify' ? <><span>暂时无法发送新验证码。</span><Button variant="ghost" disabled={disabled} onClick={() => start(true)}>已有验证码</Button></>
        : state === 'closed' ? '暂未开放新账号注册，已有账号可照常登录。'
        : state === 'unavailable' ? '暂时无法确认注册状态，已有账号可照常登录。' : null}
    </div>
    <RegistrationPrivacy help/>
  </div>;
}

type Props = {
  verifyOnly: boolean;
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

export function AlphaRegistration({ client, initialEmail, resendAt, setResendAt, back, expired, verifyOnly }: Props) {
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
      if (form.current) {
        for (const name of ['verification', 'password', 'repeat']) field(name).value = '';
        for (const kind of kinds) field(kind).checked = false;
      }
    };
    const leave = () => { clear(); setBusy(null); setNotice(''); };
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); clear(); };
  }, []);

  async function send(action: Action) {
    if (pending.current || (action === 'code' && (verifyOnly || resendAt > Date.now()))) return;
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
      if (!kinds.every(kind => field(kind).checked)) { setError('请先阅读并同意《用户协议》和《隐私协议》。'); return; }
      body = { email: address, code, password, privacy_accepted: true, privacy_version: privacyVersion,
        terms_accepted: true, terms_version: termsVersion };
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 20_000);
    pending.current = controller;
    setBusy(action);
    const cooldown = (seconds = 60) => { const time = Date.now(); setNow(time); setResendAt(time + seconds * 1000); };
    try {
      const result = await client.request<{ accepted: boolean } & Partial<CodeTiming>>(
        prefix + '/' + action, body, { signal: controller.signal });
      if (pending.current !== controller) return;
      if (result?.accepted !== true) throw new AuthError('RESULT_UNKNOWN');
      if (action === 'register') { back(address, true); return; }
      if (!validTiming(result)) throw new AuthError('RESULT_UNKNOWN');
      cooldown(result.cooldown_seconds);
      field('verification').value = '';
      const period = result.expires_in % 60 === 0 ? result.expires_in / 60 + ' 分钟' : result.expires_in + ' 秒';
      setNotice('如该邮箱可用于注册，请查收 6 位验证码，发出后 ' + period + ' 内有效。也请检查垃圾邮件。');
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
    <p>{verifyOnly ? '暂时无法发送新验证码。请用已收到的有效验证码完成注册。' : '通过邮箱验证创建学生账号。验证码由阿里云邮件推送发送。'}</p>
    <Input label="邮箱" name="email" type="email" autoComplete="username" required maxLength={254}
      value={email} disabled={!!busy} onChange={event => {
        setEmail(event.target.value); field('verification').value = ''; setNotice(''); setError('');
        for (const kind of kinds) field(kind).checked = false;
      }}/>
    <div className={styles.verification}>
      <Input label="邮箱验证码" name="verification" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required disabled={!!busy}/>
      {!verifyOnly && <Button variant="secondary" disabled={!!busy || remaining > 0 || !email.trim()} onClick={() => void send('code')}>
        {busy === 'code' ? '发送中…' : remaining ? remaining + ' 秒后重发' : resendAt ? '重新发送' : '发送验证码'}
      </Button>}
    </div>
    {notice && <p role="status">{notice}</p>}
    <Input label="设置密码" name="password" type="password" autoComplete="new-password" placeholder="至少 6 个字符" required minLength={6} maxLength={2048} disabled={!!busy}/>
    <Input label="确认密码" name="repeat" type="password" autoComplete="new-password" required minLength={6} maxLength={2048} disabled={!!busy}/>
    <AgreementChecks disabled={!!busy} />
    {error && <p role="alert" className={signIn.alert}>{error}</p>}
    <Button type="submit" disabled={!!busy}>{busy === 'register' ? '正在注册…' : '完成注册'}</Button>
    <Button variant="ghost" disabled={!!busy} onClick={() => back(email.trim(), false)}>返回登录</Button>
  </form>;
}
