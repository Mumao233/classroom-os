import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiClientError } from '../../api/client';
import { cloudModels, validCloudKey, type AlphaCloudClient, type CloudChange, type CloudKind, type CloudModel, type CloudStatus } from '../../api/alpha-cloud';
import { useAlphaCloudClient } from '../../capture/LocalRecordingPanel';
import { useAppData } from '../../features/data';
import { Dialog } from '../../ui';
import { Badge, Loading } from '../common';
import { AdminPage } from './AdminShell';
import styles from '../pages.module.css';

const services = {
  asr: { name: '实时转写', endpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference' },
  ai: { name: 'AI 问答', endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions' },
};
type Action = { kind: CloudKind; disable: boolean };

export function AdminApi() {
  return <AdminPage title="API 设置" detail="阿里云百炼 · 北京区。配置对所有内测账号生效。">
    <AuthorizedSettings/>
  </AdminPage>;
}

// AdminPage decides whether to mount this subtree. Never fetch before the role and MFA check.
function AuthorizedSettings() {
  const { online, accountKey } = useAppData();
  const api = useAlphaCloudClient();
  if (!api || !online) return <p className={styles.muted}>请联网并完成身份验证后再管理配置。</p>;
  return <Settings key={accountKey} api={api}/>;
}

function failure(error: unknown) {
  switch (error instanceof ApiClientError ? error.status : undefined) {
    case 401: case 403: return '身份验证未通过，请核对登录状态、当前密码和最新验证码。';
    case 409: return '配置已变化或服务正在使用，请刷新后核对。';
    case 422: return '提交的配置格式有误，请核对后重新输入。';
    case 429: return '操作过于频繁，请稍后再试。';
    default: return '未收到保存确认，操作可能已经生效。请重新读取配置，核对版本后再决定是否更改。';
  }
}

function Settings({ api }: { api: AlphaCloudClient }) {
  const [status, setStatus] = useState<CloudStatus | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [refresh, setRefresh] = useState(0);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    pending.current = controller;
    void api.status(controller.signal).then(value => {
      if (!controller.signal.aborted) setStatus(value);
    }, () => {
      if (!controller.signal.aborted) setError('无法读取配置，请确认连接和登录状态。');
    }).finally(() => { if (pending.current === controller) pending.current = null; });
    return () => { pending.current?.abort(); pending.current = null; };
  }, [api, refresh]);

  async function save(change: CloudChange) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setAction(null);
    setStatus(null);
    setMessage('正在保存配置…');
    try {
      const updated = await api.configure(change, controller.signal);
      if (!controller.signal.aborted) {
        setStatus(updated);
        const name = services[change.kind].name;
        setMessage(change.key === null ? name + '已禁用。' : name + '配置已保存，尚未验证接口可用性。');
      }
    } catch (error) {
      if (!controller.signal.aborted) { setMessage(''); setError(failure(error)); }
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  return <>
    <div className={styles.spread}>
      <span className={styles.small}>密钥由服务器加密保存，不回显。保存时不会调用百炼，实际使用可能产生费用。</span>
      <button type="button" className={styles.buttonSecondary} disabled={!status && !error}
        onClick={() => { setError(''); setMessage(''); setStatus(null); setRefresh(value => value + 1); }}>重新读取配置</button>
    </div>
    {error ? <p role="alert" className={styles.error}>{error}</p> : message
      ? <p role="status">{message}</p> : !status && <Loading label="正在读取配置…"/>}
    {status && <div className={styles.lowerGrid}>
      {(['asr', 'ai'] as const).map(kind => {
        const item = status[kind];
        const { name, endpoint } = services[kind];
        return <section key={kind} aria-label={name} className={styles.panel}>
          <div className={styles.sectionHead}>
            <h2>{name}</h2>
            <Badge tone={item.configured ? 'info' : 'neutral'}>{item.configured ? '已配置' : item.revision ? '已禁用' : '未配置'}</Badge>
          </div>
          <div className={styles.stack}>
            <div className={styles.wrap}><strong>{item.model}</strong> <span className={styles.hint}>版本 {item.revision}</span></div>
            <div className={styles.wrap}><span className={styles.hint}>固定接口</span><br/><code className={styles.small}>{endpoint}</code></div>
            <span className={styles.hint}>可选模型 {cloudModels[kind].join('、')}</span>
            <div className={styles.row}>
              <button type="button" className={styles.button} onClick={() => setAction({ kind, disable: false })}>
                {item.configured ? '替换' : '配置'}{name}密钥
              </button>
              {item.configured && <button type="button" className={styles.buttonDanger} onClick={() => setAction({ kind, disable: true })}>禁用{name}</button>}
            </div>
          </div>
        </section>;
      })}
    </div>}
    {status && action && <ChangeDialog {...action} current={status[action.kind]} close={() => setAction(null)} save={save}/>}
  </>;
}

// The three credentials live only in uncontrolled inputs and the single in-flight POST.
// No form submission, mutation cache, saved draft, pre-filled credential or automatic retry.
function ChangeDialog({ kind, disable, current, close, save }: Action & {
  current: CloudModel; close: () => void; save: (change: CloudChange) => void;
}) {
  const [model, setModel] = useState(current.model);
  const [error, setError] = useState('');
  const secret = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const code = useRef<HTMLInputElement>(null);
  const name = services[kind].name;
  const keyHint = '请粘贴北京区通用 API Key。以 sk- 开头，长度 16–512 位，仅限英文字母、数字、点、下划线和连字符，不支持 sk-sp-。';
  useLayoutEffect(() => {
    const clear = () => {
      for (const ref of [secret, password, code]) if (ref.current) ref.current.value = '';
    };
    window.addEventListener('pagehide', clear);
    return () => { window.removeEventListener('pagehide', clear); clear(); };
  }, []);
  function submit() {
    const key = disable ? null : secret.current!.value;
    if (key !== null && !validCloudKey(key)) { setError(keyHint); return; }
    if (!password.current?.value || !code.current || !/^[0-9]{6}$/.test(code.current.value)) {
      setError('请填写当前密码和验证器中的 6 位验证码。');
      return;
    }
    const change = { kind, model, revision: current.revision, key, password: password.current.value, mfa_code: code.current.value };
    password.current.value = '';
    code.current.value = '';
    if (secret.current) secret.current.value = '';
    save(change);
  }
  return <Dialog open onOpenChange={open => { if (!open) close(); }}
    title={disable ? '禁用' + name + '？' : (current.configured ? '替换' : '配置') + name + '密钥'}
    description={disable ? '将移除本站保存的密钥，所有账号都无法再发起' + name + '。恢复时需重新输入密钥。'
      : '请选择北京区模型并输入新密钥。每次更改都需要重新验证管理员身份。'}>
    <div className={styles.stack}>
      {!disable && <>
        <div className={styles.field}>
          <label htmlFor="cloud-model">模型</label>
          <select id="cloud-model" value={model} onChange={event => setModel(event.target.value)}>
            {cloudModels[kind].map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </div>
        <div className={styles.field}>
          <label htmlFor="cloud-secret">新的 API Key</label>
          <input id="cloud-secret" ref={secret} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
            data-1p-ignore="true" data-lpignore="true" onPaste={event => {
              if (!validCloudKey(event.clipboardData.getData('text/plain'))) {
                event.preventDefault();
                event.currentTarget.value = '';
                setError(keyHint);
              } else setError('');
            }}/>
        </div>
      </>}
      <div className={styles.field}>
        <label htmlFor="cloud-password">管理员当前密码</label>
        <input id="cloud-password" ref={password} type="password" autoComplete="off"/>
      </div>
      <div className={styles.field}>
        <label htmlFor="cloud-code">验证器中的 6 位验证码</label>
        <input id="cloud-code" ref={code} type="password" inputMode="numeric" autoComplete="off"/>
      </div>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.row}>
        <button type="button" className={disable ? styles.buttonDanger : styles.button} onClick={submit}>
          {disable ? '确认禁用' + name : '验证并保存'}
        </button>
        <button type="button" className={styles.buttonSecondary} onClick={close}>取消</button>
      </div>
    </div>
  </Dialog>;
}
