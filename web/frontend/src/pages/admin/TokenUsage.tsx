import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ProviderUsage } from '../../api/alpha-cloud';
import { useAlphaCloudClient } from '../../capture/LocalRecordingPanel';
import { useAppData } from '../../features/data';
import { Empty, Loading } from '../common';
import styles from '../pages.module.css';
import meter from './TokenUsage.module.css';

// Keep this administrator projection in the current account/month view only.
// A failed or partial read never becomes a monthly total.
export function TokenUsage({ month, selector }: { month: string; selector: ReactNode }) {
  const api = useAlphaCloudClient();
  const { online } = useAppData();
  const [generation, refresh] = useState(0);
  const [rows, setRows] = useState<ProviderUsage[] | 'error' | null>(null);
  useEffect(() => {
    setRows(null);
    if (!api || !online) return;
    const controller = new AbortController();
    void api.usage(month, controller.signal).then(data => {
      if (!controller.signal.aborted) setRows(data);
    }, () => { if (!controller.signal.aborted) setRows('error'); });
    return () => controller.abort();
  }, [api, online, month, generation]);
  return <section className={styles.panel} aria-labelledby="token-heading" data-testid="provider-usage">
    <div className={styles.sectionHead}>
      <div><h2 id="token-heading">Token 用量</h2><p className={styles.hint}>只汇总服务商已返回的用量。缺少回执的调用单列，不按零用量计算。</p></div>
      <div className={styles.row}>{selector}
        <button type="button" className={styles.buttonSecondary} disabled={!online || !api || !rows}
          onClick={() => refresh(value => value + 1)}>刷新用量</button>
      </div>
    </div>
    {!api || !online ? <p role="status">请保持联网并完成身份验证后查看用量。</p>
      : rows === 'error' ? <p role="alert" className={styles.error}>未能完整读取当月用量，请刷新用量后再试。</p>
      : !rows ? <Loading label="正在核对当月用量…"/>
      : rows.length === 0 ? <Empty title="这个月还没有调用记录" description="转写和问答产生调用后，可在这里查看服务商返回的用量。"/>
      : <UsageTable rows={rows}/>}
  </section>;
}

type Dimension = 'account' | 'model' | 'day';
const dimensions: Record<Dimension, string> = { account: '账号', model: '模型', day: '日期' };
const fields = ['input_tokens', 'output_tokens', 'total_tokens', 'asr_seconds', 'reported', 'missing', 'pending'] as const;
const labels = ['输入 Token', '输出 Token', '合计 Token', '转写时长（秒）', '已实报', '未提供', '处理中'];
type Totals = Record<typeof fields[number], bigint | null>;
function totals(): Totals {
  return { input_tokens: null, output_tokens: null, total_tokens: null, asr_seconds: null, reported: 0n, missing: 0n, pending: 0n };
}
function add(result: Totals, row: ProviderUsage) {
  for (const key of fields) {
    const value = row[key];
    if (value !== null) result[key] = (result[key] ?? 0n) + BigInt(value);
  }
}
const number = (value: bigint | null) => value === null ? '—' : value.toLocaleString('zh-CN');
function UsageCells({ values }: { values: Totals }) {
  return <>{fields.map((field, index) => (
    <td key={field}>
      <span aria-hidden="true" className={meter.mobileLabel}>{labels[index]}</span>
      <span>{number(values[field])}</span>
    </td>
  ))}</>;
}
function keyFor(row: ProviderUsage, dimension: Dimension) {
  if (dimension === 'account') return row.user_id;
  if (dimension === 'model') return (row.kind === 'ai' ? '问答 · ' : '转写 · ') + row.model;
  return row.day;
}

function UsageTable({ rows }: { rows: ProviderUsage[] }) {
  const [group, setGroup] = useState<Dimension>('account');
  const [filters, setFilters] = useState({ account: '', model: '', day: '' });
  const axes = Object.keys(dimensions) as Dimension[];
  const options = useMemo(() => {
    const result = { account: new Map<string, string>(), model: new Map<string, string>(), day: new Map<string, string>() };
    for (const row of rows) {
      result.account.set(row.user_id, row.email ?? '已清除账号 · ' + row.user_id.slice(-8));
      const model = keyFor(row, 'model');
      result.model.set(model, model);
      result.day.set(row.day, row.day);
    }
    return result;
  }, [rows]);
  const summary = totals();
  const groups = new Map<string, Totals>();
  for (const row of rows) {
    if (axes.some(axis => filters[axis] && filters[axis] !== keyFor(row, axis))) continue;
    const key = keyFor(row, group);
    const values = groups.get(key) ?? totals();
    add(values, row);
    groups.set(key, values);
    add(summary, row);
  }
  return <div className={styles.stack}>
    <div className={meter.filters}>
      {axes.map(axis => <label key={axis} className={styles.field}>{dimensions[axis]}
        <select aria-label={'筛选' + dimensions[axis]} value={filters[axis]}
          onChange={event => setFilters({ ...filters, [axis]: event.target.value })}>
          <option value="">全部{dimensions[axis]}</option>
          {[...options[axis]].sort((a,b) => a[1].localeCompare(b[1], 'zh-CN')).map(([key, label]) =>
            <option key={key} value={key}>{label}</option>)}
        </select>
      </label>)}
      <label className={styles.field}>汇总方式
        <select value={group} onChange={event => setGroup(event.target.value as Dimension)}>
          {axes.map(axis => <option key={axis} value={axis}>按{dimensions[axis]}</option>)}
        </select>
      </label>
    </div>
    {groups.size === 0 ? <p role="status">没有符合筛选条件的记录。</p> : <>
      <dl className={meter.figures} data-testid="provider-usage-totals">
        {fields.slice(0, 4).map((field, index) => <div key={field}><dt>{labels[index]}</dt><dd>{number(summary[field])}</dd></div>)}
      </dl>
      <div className={styles.tableWrap} tabIndex={0} role="region" aria-label="服务商用量明细">
        <table className={styles.table + ' ' + meter.table} aria-label={'按' + dimensions[group] + '汇总'}>
          <thead><tr><th scope="col">{dimensions[group]}</th>{labels.map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{[...groups].sort(([a],[b]) => options[group].get(a)!.localeCompare(options[group].get(b)!, 'zh-CN')).map(([key, values]) =>
            <tr key={key}><th scope="row">{options[group].get(key)}</th><UsageCells values={values} /></tr>)}</tbody>
          <tfoot><tr><th scope="row">合计</th><UsageCells values={summary} /></tr></tfoot>
        </table>
      </div>
      <p className={styles.hint}>已实报、未提供和处理中按调用次数统计。未提供包括历史缺失与结果待核的请求。横线表示无实报值或该项不适用。</p>
    </>}
  </div>;
}
