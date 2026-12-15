import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiClientError } from '../../api/client';
import { cloudDefaults, cloudHost, customPrice, resolveCloudUrl, validCloudKey, validCloudModel,
  type AlphaCloudClient, type CloudChange, type CloudKind, type CloudModel, type CloudStatus } from '../../api/alpha-cloud';
import { useAlphaCloudClient } from '../../capture/LocalRecordingPanel';
import { useAppData } from '../../features/data';
import { Dialog } from '../../ui';
import { Badge, Loading } from '../common';
import { AdminPage } from './AdminShell';
import styles from '../pages.module.css';

const services = {
  asr: {
    name: '实时转写',
    protocol: 'WSS · 兼容百炼 Fun-ASR 实时协议，接收 16 kHz 单声道 PCM 并返回计费秒数。',
    pricing: '按秒收费，每秒不超过 ¥0.00033',
  },
  ai: {
    name: 'AI 问答',
    protocol: 'HTTPS · 兼容 OpenAI Chat Completions，非流式返回回答与 usage 用量。',
    pricing: '按 Token 收费，每百万输入不超过 ¥4.80、每百万输出不超过 ¥48',
  },
};
const actionName = (kind: CloudKind, action: string) => action + (kind === 'ai' ? ' ' : '') + services[kind].name;
type Action = { kind: CloudKind; disable: boolean };

export function AdminApi() {
  return <AdminPage title="API 设置" detail="两项服务独立配置，对所有内测账号生效。">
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
      <span className={styles.small}>密钥由服务器加密保存，不回显。保存不会调用外部服务，实际使用可能产生费用。</span>
      <button type="button" className={styles.buttonSecondary} disabled={!status && !error}
        onClick={() => { setError(''); setMessage(''); setStatus(null); setRefresh(value => value + 1); }}>重新读取配置</button>
    </div>
    {error ? <p role="alert" className={styles.error}>{error}</p> : message
      ? <p role="status">{message}</p> : !status && <Loading label="正在读取配置…"/>}
    {status && <div className={styles.lowerGrid}>
      {(['asr', 'ai'] as const).map(kind => {
        const item = status[kind];
        const { name, protocol } = services[kind];
        return <section key={kind} aria-label={name} className={styles.panel}>
          <div className={styles.sectionHead}>
            <h2>{name}</h2>
            <Badge tone={item.configured ? 'info' : 'neutral'}>{item.configured ? '已配置' : item.revision ? '已禁用' : '未配置'}</Badge>
          </div>
          <div className={styles.stack}>
            <div className={styles.wrap}><strong>{item.model}</strong> <span className={styles.hint}>版本 {item.revision}</span></div>
            <div className={styles.wrap}><span className={styles.hint}>API URL</span><br/><code className={styles.small}>{item.api_url ?? '无法读取完整地址，请重新验证管理员身份。'}</code></div>
            <span className={styles.hint}>{protocol}</span>
            <div className={styles.row}>
              <button type="button" className={styles.button} disabled={!item.api_url} onClick={() => setAction({ kind, disable: false })}>
                {actionName(kind, item.configured ? '修改' : '配置')}
              </button>
              {item.configured && <button type="button" className={styles.buttonDanger} disabled={!item.api_url}
                onClick={() => setAction({ kind, disable: true })}>{actionName(kind, '禁用')}</button>}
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
  const [url, setUrl] = useState(current.api_url ?? '');
  const [model, setModel] = useState(current.model);
  const [priced, setPriced] = useState(false);
  const [error, setError] = useState('');
  const [urlError, setUrlError] = useState('');
  const [keyError, setKeyError] = useState('');
  const [pasteStatus, setPasteStatus] = useState('');
  const [reading, setReading] = useState(false);
  const pasteVersion = useRef(0);
  const address = useRef<HTMLInputElement>(null);
  const secret = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const code = useRef<HTMLInputElement>(null);
  const { name, protocol, pricing } = services[kind];
  const defaults = cloudDefaults[kind];
  const endpoint = disable || url === current.api_url ? url : resolveCloudUrl(kind, url);
  const host = cloudHost(kind, endpoint);
  const needsPrice = !disable && customPrice(kind, endpoint, model);
  const keyHint = host === 'dashscope.aliyuncs.com'
    ? '请粘贴百炼北京区通用 API Key。以 sk- 开头，长度 16–512 位，不支持 sk-sp-。'
    : '请输入 16–512 位的 API Key，省略 Bearer 前缀和空格。';
  function cancelPaste() {
    pasteVersion.current++;
    setReading(false);
    setPasteStatus('');
  }
  function insertKey(input: HTMLInputElement, raw: string, replaceAll: boolean) {
    cancelPaste();
    const text = raw.trim();
    if (!text) {
      setKeyError('没有读到文字，请重新复制密钥。');
      return;
    }
    if (/[\r\n\u2028\u2029]/.test(text)) {
      setKeyError('粘贴内容包含换行，请只复制一行密钥。');
      return;
    }
    // Keep the secret out of React state. Keyboard paste replaces just the
    // selection. The explicit button pastes a complete replacement key.
    const start = replaceAll ? 0 : input.selectionStart ?? 0;
    const end = replaceAll ? input.value.length : input.selectionEnd ?? input.value.length;
    if (input.value.length - (end - start) + text.length > 512) {
      setKeyError('密钥最多 512 位，请只复制密钥本身。');
      return;
    }
    input.setRangeText(text, start, end, 'end');
    input.focus();
    setKeyError('');
    setError('');
    setPasteStatus('已粘贴，尚未保存。');
  }
  async function pasteKey() {
    const input = secret.current;
    if (!input || reading) return;
    const version = ++pasteVersion.current;
    setKeyError('');
    setPasteStatus('');
    setReading(true);
    try {
      const text = await navigator.clipboard.readText();
      if (pasteVersion.current === version && secret.current === input) insertKey(input, text, true);
    } catch {
      if (pasteVersion.current !== version || secret.current !== input) return;
      setKeyError('无法读取剪贴板。请允许本站读取剪贴板，或在密钥框中右键或长按选择「粘贴」。');
      input.focus();
    } finally {
      if (pasteVersion.current === version) setReading(false);
    }
  }
  function edit(nextUrl: string, nextModel: string) {
    cancelPaste();
    for (const ref of [secret, password, code]) if (ref.current) ref.current.value = '';
    setUrl(nextUrl);
    setModel(nextModel);
    setPriced(false);
    setError('');
    setUrlError('');
    setKeyError('');
  }
  useLayoutEffect(() => {
    const clear = () => {
      pasteVersion.current++;
      for (const ref of [secret, password, code]) if (ref.current) ref.current.value = '';
    };
    const hide = () => { clear(); setReading(false); setPasteStatus(''); };
    window.addEventListener('pagehide', hide);
    return () => { window.removeEventListener('pagehide', hide); clear(); };
  }, []);
  function submit() {
    const key = disable ? null : secret.current!.value;
    setError('');
    if (!disable && /^https:\/\/api\.deepseek\.com\/anthropic(?:\/|$)/.test(url)) {
      setUrlError('请选择 OpenAI 兼容接口，填写 https://api.deepseek.com 即可。');
      address.current?.focus();
      return;
    }
    if (!host) {
      setUrlError('请使用' + (kind === 'ai' ? ' HTTPS 公网地址' : '带路径的 WSS 公网地址') + '，域名小写，勿带端口、密钥、查询参数或片段。');
      address.current?.focus();
      return;
    }
    if (!validCloudModel(model)) { setError('模型名称应为 1–128 位，以字母或数字开头，支持 . _ : / - 符号。'); return; }
    if (key !== null && keyError) { secret.current?.focus(); return; }
    if (key !== null && !validCloudKey(key, host)) {
      setKeyError(!key ? '请填写新的 API Key。' : /\s/.test(key) ? '请只粘贴密钥本身，去掉空格和 Bearer 前缀。' : keyHint);
      secret.current?.focus();
      return;
    }
    if (key !== null && (endpoint.includes(key) || model.includes(key))) { setError('请从接口地址和模型名称中移除密钥。'); return; }
    if (needsPrice && !priced) { setError('请先核对服务商的计费方式和用量上报。'); return; }
    if (!password.current?.value || !code.current || !/^[0-9]{6}$/.test(code.current.value)) {
      setError('请填写当前密码和验证器中的 6 位验证码。');
      return;
    }
    const change = { kind, model, api_url: endpoint, price_confirmed: needsPrice && priced,
      revision: current.revision, key, password: password.current.value, mfa_code: code.current.value };
    password.current.value = '';
    code.current.value = '';
    if (secret.current) secret.current.value = '';
    save(change);
  }
  return <Dialog open onOpenChange={open => { if (!open) close(); }}
    title={disable ? actionName(kind, '禁用') + '？' : actionName(kind, current.configured ? '修改' : '配置')}
    description={disable ? '将移除本站保存的密钥，所有账号都无法再发起' + name + '。恢复时需重新输入密钥。'
      : '请先核对服务商和模型，再填该服务的密钥。修改地址或模型会清空已填凭据。'}>
    <div className={styles.stack}>
      {!disable && <>
        <div className={styles.field}>
          <label htmlFor="cloud-url">API URL</label>
          <input id="cloud-url" ref={address} type="text" inputMode="url" value={url} placeholder={defaults.url}
            autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={!!urlError}
            aria-describedby={urlError ? 'cloud-url-error' : 'cloud-protocol'}
            onChange={event => edit(event.target.value, model)}/>
          {urlError && <span id="cloud-url-error" role="alert" className={styles.error}>{urlError}</span>}
          <span className={styles.hint + ' ' + styles.wrap} id="cloud-protocol">
            {endpoint !== url ? <>实际请求地址 <code>{endpoint}</code></> : kind === 'ai'
              ? '支持 OpenAI 兼容的完整请求地址。只填 HTTPS 域名时会补上 /chat/completions。'
              : <>{protocol} 请填完整请求地址，勿附密钥或查询参数。</>}
          </span>
        </div>
        <div className={styles.field}>
          <label htmlFor="cloud-model">模型名称</label>
          <input id="cloud-model" value={model} placeholder={defaults.models[0]} autoComplete="off" autoCapitalize="none"
            spellCheck={false} onChange={event => edit(url, event.target.value)}/>
        </div>
        <div className={styles.wrap}>
          <span className={styles.hint}>百炼北京区示例</span>
          <br/><code className={styles.small}>{defaults.url}</code>
          <div className={styles.spread}>
            <span className={styles.hint}>{defaults.models.join('、')}</span>
            <button type="button" className={styles.buttonGhost} onClick={() => edit(defaults.url, defaults.models[0])}>恢复百炼默认值</button>
          </div>
        </div>
        {needsPrice && <label className={styles.small}>
          <input id="cloud-price" type="checkbox" checked={priced} onChange={event => { setPriced(event.target.checked); setError(''); }}/>
          我已核实该模型{pricing}，无其他费用，且接口按上述协议上报用量。
        </label>}
        <div className={styles.field}>
          <div className={styles.spread}>
            <label htmlFor="cloud-secret">新的 API Key</label>
            <button type="button" className={styles.buttonSecondary} onClick={() => void pasteKey()} disabled={reading}>
              {reading ? '正在读取…' : '粘贴 API Key'}
            </button>
          </div>
          <input id="cloud-secret" ref={secret} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
            aria-invalid={!!keyError} aria-describedby={keyError ? 'cloud-key-error cloud-destination' : 'cloud-destination'}
            onInput={() => { cancelPaste(); setKeyError(''); setError(''); }}
            data-1p-ignore="true" data-lpignore="true" onPaste={event => {
              const text = event.clipboardData?.getData('text/plain');
              if (!text) return; // Some password managers only implement native insertion.
              event.preventDefault();
              insertKey(event.currentTarget, text, false);
            }}/>
          {keyError && <span id="cloud-key-error" role="alert" className={styles.error}>{keyError}</span>}
          <span className={styles.hint} role="status">{pasteStatus || '快捷键无反应时，请点「粘贴 API Key」并允许读取剪贴板。'}</span>
          <span id="cloud-destination" className={styles.wrap + ' ' + styles.hint}>
            {host ? <>使用时将向 <strong>{host}</strong> 发送此密钥。请使用该服务商提供的专用密钥。</> : '请先核对 API URL。'}
          </span>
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
        <button type="button" className={disable ? styles.buttonDanger : styles.button} disabled={reading} onClick={submit}>
          {disable ? actionName(kind, '确认禁用') : '验证并保存'}
        </button>
        <button type="button" className={styles.buttonSecondary} onClick={close}>取消</button>
      </div>
    </div>
  </Dialog>;
}
