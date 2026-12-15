import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AlphaCloudClient, HelpContent, SiteLimits, SiteSection, SiteSettings } from '../../api/alpha-cloud';
import { ApiClientError } from '../../api/client';
import defaults from '../../app/default-help.json';
import { HelpReader, validHelp } from '../../app/HelpCenter';
import { useAlphaCloudClient } from '../../capture/LocalRecordingPanel';
import { useAppData } from '../../features/data';
import { Dialog } from '../../ui';
import { AdminPage } from './AdminShell';
import styles from '../pages.module.css';
import ui from './AdminSite.module.css';

const names = { mail: '注册与邮件', cloud: '云服务', help: '帮助内容' };
type Limit = keyof SiteLimits;
type Field = [Limit, string, number, number];
type Group = { heading: string; hint: string; fields: Field[]; toggles?: [Limit, string][] };
const groups: Record<'mail' | 'cloud', Group[]> = {
  mail: [
    { heading: '邮箱注册', hint: '关闭后，尚未使用的验证码将失效。已有账号可继续登录。重新开放不会重置发信记录。',
      toggles: [['enabled', '开放邮箱注册']], fields: [
        ['cooldown_seconds', '重发间隔（秒）', 30, 600], ['expires_in', '验证码有效期（秒）', 60, 600],
        ['max_attempts', '每个验证码最多尝试次数', 1, 5],
      ] },
    { heading: '发信保护', hint: '统计最近 24 小时或 1 小时内的发码请求。投递结果不确定也会占用次数。累计达到上限后暂停发码，调高前请核对共享邮件余量。', fields: [
      ['email_day', '单个邮箱每 24 小时', 1, 100], ['ip_hour', '单个来源每小时', 1, 1000],
      ['site_day', '全站每 24 小时', 1, 10000], ['site_total', '全站累计发信上限', 1, 1000000000],
    ] },
    { heading: '验证保护', hint: '统计最近 10 分钟的验证码核验次数。单个来源按 IP 或网段识别。已发验证码保留原有效期和尝试次数。', fields: [
      ['verify_ip', '单个来源核验上限', 1, 300], ['verify_total', '全站核验上限', 1, 10000],
    ] },
  ],
  cloud: [
    { heading: '服务开关', hint: '暂停服务不会删除 API Key。进行中的转写将在下一次检查时中断，已发出的请求仍可能计费。开启后还需有效的 API 配置和用户单独授权。',
      toggles: [['asr_enabled', '允许实时转写'], ['ai_enabled', '允许 AI 问答']], fields: [] },
    { heading: '全站每日用量', hint: '按北京时间自然日累计，包含已预留和待核对的用量。填 0 表示不另设每日限制。转写首次预留 2 分钟。个人不设额度。', fields: [
      ['asr_minutes', '转写分钟数', 0, 1440], ['ai_requests', '问答次数', 0, 100000],
    ] },
    { heading: '全站月度保护', hint: '按元填写，0 会暂停相应服务。与现有总账、分池和安全预留同时生效，取更严格的上限。已用、已预留和待核对记录不会清零。', fields: [
      ['cloud_month', '站点月度可用上限（元）', 0, 400], ['asr_month', '实时转写（元）', 0, 160], ['ai_month', 'AI 问答（元）', 0, 105],
    ] },
  ],
};

export function AdminSite() {
  return <AdminPage title="站点设置" detail="管理全站的注册、服务用量和公开帮助。">
    <SiteAccess/>
  </AdminPage>;
}

function SiteAccess() {
  const { accountKey, online } = useAppData();
  const api = useAlphaCloudClient();
  return api && online ? <Site key={accountKey} api={api}/> : <p role="status">请联网后管理站点设置。</p>;
}

function readSection(section: 'mail' | 'cloud', value: SiteSettings) {
  const pairs = groups[section].flatMap(group => [...group.fields, ...(group.toggles ?? [])])
    .map(([key]) => [key, value[key]]);
  return Object.fromEntries(pairs) as Partial<SiteLimits>;
}

function Site({ api }: { api: AlphaCloudClient }) {
  const [saved, setSaved] = useState<SiteSettings>();
  const [section, setSection] = useState<SiteSection>('mail');
  const [limits, setLimits] = useState<Partial<SiteLimits>>({});
  const [content, setContent] = useState<HelpContent>(defaults);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<'proof' | 'preview' | 'discard' | null>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    void api.settings(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setSaved(value); setContent(value.help_content ?? defaults); setStale(false);
    }, () => { if (!controller.signal.aborted) setError('无法读取站点设置，请检查管理员登录状态。'); });
    return () => active.current?.abort();
  }, [api, reload]);

  const current = saved && section !== 'help' ? readSection(section, saved) : {};
  const values = section === 'help' ? content : { ...current, ...limits };
  const dirty = saved && JSON.stringify(values) !== JSON.stringify(section === 'help' ? saved.help_content ?? defaults : current);
  const invalid = section === 'help' ? !validHelp(content) : groups[section].some(g =>
    g.fields.some(([key, , low, high]) => {
      const n = limits[key] ?? saved?.[key];
      return typeof n !== 'number' || !Number.isInteger(n) || n < low || n > high;
    }));
  const reloadSite = () => {
    setMessage(''); setError(''); setLimits({}); setDialog(null); setSaved(undefined); setReload(v => v + 1);
  };

  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!saved || !dirty || busy || invalid || stale) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const password = String(fields.get('password'));
    const mfa_code = String(fields.get('mfa'));
    form.reset(); setDialog(null); setBusy(true); setError(''); setMessage('');
    const controller = new AbortController();
    active.current = controller;
    try {
      const next = await api.publish({ revision: saved.revision, section, values, password, mfa_code }, controller.signal);
      if (controller.signal.aborted) return;
      setSaved(next); setContent(next.help_content ?? defaults); setLimits({});
      setMessage(names[section] + (section === 'help' ? '已发布。' : '已保存。'));
    } catch (cause) {
      if (controller.signal.aborted) return;
      const status = cause instanceof ApiClientError ? cause.status : null;
      if (status === 401 || status === 403) setError('请核对管理员密码和最新动态验证码。');
      else if (status === 422) setError('设置内容超出允许范围，请核对各项。');
      else if (status === 429) setError('操作过于频繁，请稍后再试。');
      else {
        setStale(true);
        setError((status === 409 ? '另一处已更新设置。' : '未收到保存确认。') + '请先复制要保留的修改，再重新读取。');
      }
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }

  const edit = (key: Limit, value: number | boolean) => {
    setLimits(prev => {
      const next = { ...prev, [key]: value };
      if (value === saved?.[key]) delete next[key];
      return next;
    });
    setMessage('');
  };
  return <section className={styles.panel} data-testid="site-settings">
    <div className={styles.sectionHead}>
      <div className={styles.segmented} role="group" aria-label="站点设置分类">
        {(Object.keys(names) as SiteSection[]).map(key => <button key={key} type="button"
          disabled={!saved || busy || (!!dirty && key !== section)} aria-pressed={key === section}
          onClick={() => {
            if (key === section) return;
            setLimits({}); setSection(key); setMessage(''); setError('');
          }}>{names[key]}</button>)}
      </div>
      <button className={styles.buttonSecondary} disabled={busy} onClick={() => dirty ? setDialog('discard') : reloadSite()}>重新读取</button>
    </div>
    {!saved && error && <p role="alert" className={styles.error}>{error}</p>}
    {!saved && !error && <p role="status">正在读取站点设置…</p>}
    {saved && <div className={styles.stack}>
      <fieldset className={ui.body} disabled={busy}>
        {section === 'mail' && <div className={ui.summary}>
          <span>近 24 小时已申请 <strong>{saved.sent_day} / {saved.site_day}</strong> 次</span>
          <span>累计已申请 <strong>{saved.sent_total} / {saved.site_total}</strong> 次</span>
        </div>}
        {section === 'help' ? <Editor content={content} onChange={v => { setContent(v); setMessage(''); }}/>
          : groups[section].map(group => <div className={styles.stack} key={group.heading}>
            <h2>{group.heading}</h2>
            {group.toggles?.map(([key, label]) => <label className={styles.choice} key={key}>
              <input type="checkbox" checked={!!(limits[key] ?? saved[key])} onChange={event => edit(key, event.target.checked)}/>{label}
            </label>)}
            <p className={styles.hint}>{group.hint}</p>
            {!!group.fields.length && <div className={styles.formGrid}>{group.fields.map(([key, label, low, high]) => {
              const n = Number(limits[key] ?? saved[key]);
              return <label key={key} className={styles.field}>
                <span>{label}</span>
                <input aria-label={label} type="number" required min={low} max={high} step="1"
                  value={Number.isFinite(n) ? n : ''} onChange={event => edit(key, event.target.valueAsNumber)}/>
                <small className={styles.hint}>{low} – {high}</small>
              </label>;
            })}</div>}
          </div>)}
        {section === 'cloud' && <p className={styles.hint}>当前执行环境同时处理 1 路转写和 1 个问答请求。服务商单价、接口长度、麦克风授权和安全验证不随额度变化。</p>}
      </fieldset>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {message && <p role="status">{message}</p>}
      {invalid && <p role="alert" className={styles.error}>{section === 'help' ? '请填完整标题和正文，去掉制表符等不可见字符，并将全部帮助内容控制在 47 KB 以内。' : '请在每项标明的范围内输入整数。'}</p>}
      <div className={styles.row}>
        <button type="button" className={styles.button} disabled={!dirty || busy || invalid || stale}
          onClick={() => setDialog('proof')}>{busy ? '保存中…' : section === 'help' ? '发布帮助' : '保存设置'}</button>
        {section === 'help' && <button className={styles.buttonSecondary} disabled={busy || invalid} onClick={() => setDialog('preview')}>预览</button>}
        {dirty && <button type="button" className={styles.buttonGhost} disabled={busy} onClick={() => setDialog('discard')}>放弃修改</button>}
        <span className={styles.hint}>{dirty ? '请先保存或放弃当前修改再切换分类。' : '当前版本 ' + saved.revision}</span>
      </div>
      {!!saved.recent.length && <details className={ui.history}><summary>最近变更</summary>
        {saved.recent.map(row => <p key={row.revision}>版本 {row.revision} · {names[row.section]} · {new Date(row.saved_at).toLocaleString('zh-CN')}</p>)}
      </details>}
    </div>}
    {dialog === 'discard' && <Dialog open title="放弃本次修改？" description="将重新读取站点已保存的内容。" onOpenChange={() => setDialog(null)}>
      <div className={styles.row}><button className={styles.buttonDanger} onClick={reloadSite}>确认放弃</button>
        <button className={styles.buttonSecondary} onClick={() => setDialog(null)}>取消</button></div>
    </Dialog>}
    {dialog === 'preview' && <Dialog open title="预览帮助中心" description="发布后登录页与设置页都将显示这些内容。" onOpenChange={() => setDialog(null)}>
      <HelpReader content={content}/><button className={styles.buttonSecondary} onClick={() => setDialog(null)}>返回编辑</button>
    </Dialog>}
    {dialog === 'proof' && saved && <Dialog open title={'确认更新' + names[section]}
      description={section === 'help' ? '发布后访客也能阅读。请确保没有联系方式、凭据或私人课堂资料。' : '以下修改将对全站生效。请核对后验证身份。'}
      onOpenChange={() => setDialog(null)}>
      <form className={styles.stack} onSubmit={event => void publish(event)} method="post">
        {section !== 'help' && <div>{groups[section].flatMap(g => [...g.fields, ...(g.toggles ?? [])])
          .filter(([k]) => limits[k] !== undefined && limits[k] !== saved[k]).map(([k, label]) =>
            <p key={k}>{label} {display(saved[k])} → {display(limits[k]!)}</p>)}</div>}
        <label className={styles.field}>当前密码<input type="password" autoComplete="current-password" name="password" required maxLength={1024}/></label>
        <label className={styles.field}>验证器中的 6 位验证码<input name="mfa" inputMode="numeric" autoComplete="one-time-code" required pattern="[0-9]{6}" maxLength={6}/></label>
        <div className={styles.row}><button type="submit" className={styles.button}>验证并保存</button>
          <button type="button" className={styles.buttonSecondary} onClick={() => setDialog(null)}>取消</button></div>
      </form>
    </Dialog>}
  </section>;
}

function display(value: number | boolean) {
  return typeof value === 'boolean' ? value ? '开' : '关' : String(value);
}

function Editor({ content, onChange }: { content: HelpContent; onChange: (value: HelpContent) => void }) {
  const [list, setList] = useState<keyof HelpContent>('guide');
  const rows = content[list];
  const update = (next: typeof rows) => onChange({ ...content, [list]: next });
  return <>
    <div className={styles.row}>
      <h2>公开帮助</h2>
      <div className={styles.segmented}>
        {(['guide', 'faq'] as const).map(key => <button type="button" key={key}
          aria-pressed={key === list} onClick={() => setList(key)}>{key === 'guide' ? '使用指南' : '常见问题'}</button>)}
      </div>
    </div>
    <p className={styles.hint}>每组可保留 1 至 16 条。按纯文本展示，每条标题最多 60 字，正文最多 1500 字。更新网页不会改动已下载的 PDF。</p>
    {rows.map((row, i) => <div className={ui.editor} key={list + i}>
      <label className={styles.field}>{list === 'guide' ? '标题' : '问题'} {i + 1}
        <input maxLength={60} value={row.title} onChange={e => update(rows.map((v, j) => j === i ? { ...v, title: e.target.value } : v))}/>
      </label>
      <label className={styles.field}>{list === 'guide' ? '正文' : '回答'} {i + 1}
        <textarea rows={5} maxLength={1500} value={row.body} onChange={e => update(rows.map((v, j) => j === i ? { ...v, body: e.target.value } : v))}/>
      </label>
      <div className={styles.row}>
        <button type="button" className={styles.buttonGhost} disabled={!i}
          onClick={() => { const copy = [...rows]; copy.splice(i - 1, 0, ...copy.splice(i, 1)); update(copy); }}>上移</button>
        <button type="button" className={styles.buttonDanger} disabled={rows.length < 2} onClick={() => update(rows.filter((_, j) => j !== i))}>删除此条</button>
      </div>
    </div>)}
    <button type="button" className={styles.buttonSecondary} disabled={rows.length >= 16}
      onClick={() => update([...rows, { title: '', body: '' }])}>{list === 'guide' ? '新增步骤' : '新增问答'}</button>
  </>;
}
