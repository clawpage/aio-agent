import { ListSkeleton, LoadError, PageHead } from "./Page";
import { useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError } from '../api';
import { PopupPresence, PopupSurface } from './PopupMotion';
import { BOOT_METRICS, FEATURES, type AccountRow, type BootPlatform, type ActiveAccount, type AnalyticsReport, type FunnelEntry, type PeriodTotals } from '../../../common/analytics';
import type { AccountUsage, UsageReport } from '../../../common/usage';
import type { DashChartSpec, DashSeries } from '../dashboardCharts';
import type { MountedChart } from '../chartRender';
import { locale, t } from '../i18n';

const fmt = (n: number) => n.toLocaleString(locale);
const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
const short = (n: number) => compact.format(n);
const one = (n: number) => n.toLocaleString(locale, { maximumFractionDigits: 1 });
/** An estimated cost in US dollars (src/control/usage.ts PRICES). */
const usd = (n: number) => n.toLocaleString(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: n < 100 ? 2 : 0 });
const pct = (part: number, whole: number) => !whole ? '—' : part > 0 && part / whole < 0.01 ? '<1%' : `${Math.round(part / whole * 100)}%`;
const unit = (u: 'second' | 'minute' | 'hour') => new Intl.NumberFormat(locale, { style: 'unit', unit: u, unitDisplay: 'short', maximumFractionDigits: 1 });
const SECOND = unit('second'), MINUTE = unit('minute'), HOUR = unit('hour');
/** A task's duration in the largest unit that keeps it readable. */
const duration = (ms: number | null) => ms === null ? '—' : ms < 60_000 ? SECOND.format(Math.round(ms / 1000)) : ms < 3_600_000 ? MINUTE.format(ms / 60_000) : HOUR.format(ms / 3_600_000);
const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
function ago(ms: number, now: number) {
  const s = Math.round((ms - now) / 1000);
  for (const [limit, size, u] of [[60, 1, 'second'], [3600, 60, 'minute'], [86400, 3600, 'hour'], [Infinity, 86400, 'day']] as const) {
    if (Math.abs(s) < limit) return relative.format(Math.round(s / size), u);
  }
  return '';
}
const RANGES = [7, 30, 90] as const;
const a = () => t.analytics;

/* ---------------------------------------------------------------- change vs the previous period */

type Change = { text: string; tone: 'good' | 'bad' | 'flat'; label: string } | null;
/** A count's change in percent; `upIsGood` decides which way is good. */
function countChange(cur: number, prev: number, upIsGood = true): Change {
  if (!cur && !prev) return { text: a().deltaSame, tone: 'flat', label: a().deltaSame };
  if (!prev) return { text: a().deltaNew, tone: upIsGood ? 'good' : 'bad', label: a().deltaNew };
  const r = (cur - prev) / prev;
  if (Math.abs(r) < 0.005) return { text: a().deltaSame, tone: 'flat', label: a().deltaSame };
  const up = r > 0, size = `${Math.round(Math.abs(r) * 100)}%`;
  return { text: `${up ? '▲' : '▼'} ${size}`, tone: up === upIsGood ? 'good' : 'bad', label: `${up ? a().up : a().down} ${size}` };
}
/** A rate's change in percentage points. */
function rateChange(cur: number | null, prev: number | null): Change {
  if (cur === null || prev === null) return null;
  const d = Math.sign(cur - prev) * Math.round(Math.abs(cur - prev) * 1000) / 10;
  if (Math.abs(d) < 0.5) return { text: a().deltaSame, tone: 'flat', label: a().deltaSame };
  const n = one(Math.abs(d));
  return { text: `${d > 0 ? '▲' : '▼'} ${a().points(n)}`, tone: d > 0 ? 'good' : 'bad', label: `${d > 0 ? a().up : a().down} ${a().points(n)}` };
}
const rate = (p: PeriodTotals | undefined) => p && p.tasks ? p.completed / p.tasks : null;

function Kpi({ label, value, sub, change, days, onClick, buttonRef, more }: { label: string; value: ReactNode; sub?: ReactNode; change?: Change; days: number; onClick?: () => void; buttonRef?: Ref<HTMLButtonElement>; more?: string }) {
  const body = <>
    <span className="dash-kpi-label">{label}</span>
    <span className="dash-kpi-figure"><strong className="dash-kpi-value">{value}</strong>
      {change && <span className={`dash-delta ${change.tone}`} title={a().vsPrevious(days)} aria-label={`${change.label} · ${a().vsPrevious(days)}`}>{change.text}</span>}</span>
    {sub && <span className="dash-kpi-sub">{sub}</span>}
    {more && <span className="dash-kpi-more">{more}</span>}
  </>;
  return onClick
    ? <button ref={buttonRef} type="button" className="dash-kpi dash-kpi-button" aria-haspopup="dialog" onClick={onClick}>{body}</button>
    : <article className="dash-kpi">{body}</article>;
}

/* ---------------------------------------------------------------- charts */

/** ECharts is large: loaded once the dashboard draws its first chart (with chartRender.ts, shared with message charts). */
let loading: Promise<typeof import('../dashboardCharts')> | null = null;
function renderer() {
  loading ??= import('../dashboardCharts');
  loading.catch(() => { loading = null; });
  return loading;
}

/** One daily chart: a title and its headline figure, the plot, and a legend when it has more than one series. */
function DashChart({ label, summary, spec }: { label: string; summary: string; spec: DashChartSpec }) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'drawing' | 'ready' | 'failed'>('drawing');
  useEffect(() => {
    let live = true, mounted: MountedChart | null = null;
    renderer().then(({ mountDashChart }) => {
      if (!live || !host.current) return;
      mounted = mountDashChart(host.current, spec);
      setState('ready');
    }).catch(() => { if (live) setState('failed'); });
    return () => { live = false; mounted?.dispose(); };
  }, [spec]);
  return <figure className="dash-chart" role="img" aria-label={a().charts.label(label)}>
    <figcaption><span>{label}</span><strong>{summary}</strong></figcaption>
    <div className="dash-canvas-wrap">
      <div ref={host} className="dash-canvas" data-state={state}/>
      {state !== 'ready' && <span className="dash-canvas-status muted tiny">{state === 'drawing' ? a().charts.drawing : a().charts.failedToDraw}</span>}
    </div>
    {spec.series.length > 1 && <div className="dash-legend">{spec.series.map(s => <span key={s.name}><i className={s.type === 'line' ? 'line' : undefined} style={{ background: `var(${s.color})` }}/>{s.name}</span>)}</div>}
  </figure>;
}

/* ---------------------------------------------------------------- sections */

/** A horizontal bar: its share of the largest value, in the dashboard's one series hue. */
const Bar = ({ value, max }: { value: number; max: number }) => <b className="dash-bar" aria-hidden="true"><i style={{ width: `${max ? Math.max(value ? 2 : 0, value / max * 100) : 0}%` }}/></b>;

/** Lists open at their top entries; the rest is one tap away. */
const TOP = 8;
const ShowAll = ({ open, label, onToggle }: { open: boolean; label: string; onToggle: () => void }) =>
  <button type="button" className="ghost dash-show-all" aria-expanded={open} onClick={onToggle}>{open ? a().showLess : label}</button>;

/** How the figures of a tab are counted, folded away under it. */
const Method = ({ children }: { children: ReactNode }) => <details className="dash-details dash-method"><summary>{a().methodology}</summary>{children}</details>;
const Note = ({ children }: { children: ReactNode }) => <p className="dash-note muted tiny">{children}</p>;

function Section({ id, title, aside, children, className = '' }: { id: string; title: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return <section className={`dash-card ${className}`} aria-labelledby={id}>
    <div className="dash-card-head"><h2 id={id}>{title}</h2>{aside}</div>
    {children}
  </section>;
}

function Funnel({ steps }: { steps: FunnelEntry[] }) {
  const f = a().funnel;
  const by = Object.fromEntries(steps.map(s => [s.step, s]));
  const signups = by.signup?.count ?? 0;
  const max = Math.max(1, ...steps.map(s => s.eligible ?? s.count));
  if (!signups && !by.register_view?.count) return <p className="muted">{f.empty}</p>;
  return <>
    <ol className="dash-funnel">{steps.map((s, i) => {
      const prev = steps[i - 1];
      const note = s.eligible !== null ? f.ofEligible(pct(s.count, s.eligible), fmt(s.eligible))
        : s.step === 'register_view' ? '' : f.ofPrevious(pct(s.count, prev?.count ?? 0));
      return <li key={s.step}>
        <div className="dash-row-head"><span>{f.steps[s.step] ?? s.step}</span>{note && <span className="muted tiny">{note}</span>}<strong>{fmt(s.count)}</strong></div>
        <Bar value={s.count} max={max}/>
      </li>;
    })}</ol>
  </>;
}

function Retention({ cohorts }: { cohorts: NonNullable<AnalyticsReport['cohorts']> }) {
  const r = a().retention;
  if (!cohorts.length) return <p className="muted">{r.empty}</p>;
  const cell = (x: { eligible: number; retained: number }) => x.eligible === 0
    ? <td className="dash-heat muted">{r.notYet}</td>
    // Darker is more: one hue, its strength the share that came back (capped so the text stays legible).
    : <td className="dash-heat" style={{ background: `color-mix(in srgb, var(--dash-series) ${Math.round(x.retained / x.eligible * 45)}%, transparent)` }}>
      <strong>{pct(x.retained, x.eligible)}</strong><small>{fmt(x.retained)}/{fmt(x.eligible)}</small></td>;
  return <div className="dash-table-scroll"><table className="dash-table dash-retention">
    <thead><tr><th scope="col">{r.columns.cohort}</th><th scope="col">{r.columns.size}</th><th scope="col">{r.columns.d1}</th><th scope="col">{r.columns.d7}</th></tr></thead>
    <tbody>{[...cohorts].reverse().map(c => <tr key={c.start}><th scope="row">{r.week(c.start.slice(5))}</th><td>{fmt(c.size)}</td>{cell(c.d1)}{cell(c.d7)}</tr>)}</tbody>
  </table></div>;
}

function Features({ report }: { report: AnalyticsReport }) {
  const f = a().features;
  const order = new Map(FEATURES.map((x, i) => [x, i]));
  const used = (report.features ?? []).filter(x => x.users || x.count).sort((x, y) => y.users - x.users || y.count - x.count || order.get(x.feature)! - order.get(y.feature)!);
  const unused = (report.features ?? []).filter(x => !x.users && !x.count);
  const [all, setAll] = useState(false);
  const max = Math.max(1, ...used.map(x => x.users));
  // The welcome cards are named by the cards' own titles in this language.
  const cards = t.feed.empty.features, starters = t.feed.empty.starters;
  const cardName = (key: string) => {
    const [kind, id] = key.split(':');
    if (kind === 'starter') return starters[Number(id)]?.label ?? f.starter(Number(id) + 1);
    return cards.find(c => c.icon === id)?.title ?? id ?? key;
  };
  return <>
    {used.length === 0 ? <p className="muted">{a().noEvents}</p> : <ul className="dash-bars dash-bars-2">{(all ? used : used.slice(0, TOP)).map(x => {
      const change = countChange(x.users, x.prevUsers);
      return <li key={x.feature} title={f.uses(fmt(x.count))}>
        <div className="dash-row-head"><span>{f.names[x.feature] ?? x.feature}</span>{change && change.tone !== 'flat' && <span className={`dash-delta ${change.tone}`} title={a().vsPrevious(report.days)} aria-label={`${change.label} · ${a().vsPrevious(report.days)}`}>{change.text}</span>}<strong>{fmt(x.users)}</strong></div>
        <Bar value={x.users} max={max}/>
      </li>;
    })}</ul>}
    {all && unused.length > 0 && <p className="muted tiny dash-unused">{f.unused}: {unused.map(x => f.names[x.feature] ?? x.feature).join(a().activeList.separator)}</p>}
    {all && report.welcomeCards && report.welcomeCards.length > 0 && <div className="dash-sub">
      <h3>{f.welcome}</h3>
      <ul className="dash-chips">{report.welcomeCards.map(w => <li key={w.card}><span>{cardName(w.card)}</span><span className="muted tiny">{f.taps(fmt(w.count), fmt(w.users))}</span></li>)}</ul>
    </div>}
    {(used.length > TOP || unused.length > 0 || !!report.welcomeCards?.length) && <ShowAll open={all} label={a().showAll(fmt(used.length + unused.length))} onToggle={() => setAll(v => !v)}/>}
  </>;
}

function Platforms({ report }: { report: AnalyticsReport }) {
  const names = a().platformNames;
  const rows = [...report.platforms].sort((x, y) => y.users - x.users || y.events - x.events);
  const max = Math.max(1, ...rows.map(x => x.users));
  if (rows.length === 0) return <p className="muted">{a().noEvents}</p>;
  return <ul className="dash-bars">{rows.map(x => <li key={x.platform}>
    <div className="dash-row-head"><span>{names[x.platform] ?? x.platform}</span><strong>{fmt(x.users)}</strong></div>
    <Bar value={x.users} max={max}/>
  </li>)}</ul>;
}

function Quality({ quality, report }: { quality: NonNullable<AnalyticsReport['quality']>; report: AnalyticsReport }) {
  const q = a().quality;
  const o = quality.outcomes;
  const parts: Array<{ key: string; n: number; color: DashSeries['color']; label: string }> = [
    { key: 'completed', n: o.completed, color: '--dash-good', label: q.outcomes.completed },
    { key: 'other', n: o.other, color: '--dash-series', label: q.outcomes.other },
    { key: 'interrupted', n: o.interrupted, color: '--dash-context', label: q.outcomes.interrupted },
    { key: 'failed', n: o.failed + o.unknown, color: '--dash-bad', label: q.outcomes.failed },
  ];
  const total = parts.reduce((s, x) => s + x.n, 0);
  const cur = report.current, prev = report.previous;
  const signals = ([['stops', quality.stops], ['retries', quality.retries], ['likes', quality.likes ?? 0], ['dislikes', quality.dislikes ?? 0], ['reports', quality.reports], ['restoreFailures', quality.restoreFailures]] as const).filter(([, n]) => n > 0);
  return <>
    {total === 0 ? <p className="muted">{q.noTasks}</p> : <>
      <div className="dash-stack" role="img" aria-label={parts.map(x => q.share(x.label, fmt(x.n), pct(x.n, total))).join(', ')}>
        {parts.filter(x => x.n).map(x => <i key={x.key} style={{ flexGrow: x.n, background: `var(${x.color})` }} title={q.share(x.label, fmt(x.n), pct(x.n, total))}/>)}
      </div>
      <div className="dash-legend">{parts.map(x => <span key={x.key}><i style={{ background: `var(${x.color})` }}/>{q.share(x.label, fmt(x.n), pct(x.n, total))}</span>)}</div>
    </>}
    <dl className="dash-stats">{([
      [a().kpi.completion, pct(o.completed, total), cur && prev ? rateChange(rate(cur), rate(prev)) : null],
      [a().kpi.duration, duration(quality.medianMs), cur?.medianTaskMs && prev?.medianTaskMs ? countChange(cur.medianTaskMs, prev.medianTaskMs, false) : null],
      [q.p90, duration(quality.p90Ms), null],
    ] as Array<[string, string, Change]>).map(([label, value, change]) => <div key={label}><dt>{label}</dt><dd>{value}{change && <span className={`dash-delta ${change.tone}`} title={a().vsPrevious(report.days)} aria-label={`${change.label} · ${a().vsPrevious(report.days)}`}>{change.text}</span>}</dd></div>)}</dl>
    {/* Only what happened: a row of zeros says nothing. */}
    {signals.length > 0 && <dl className="dash-signals">{signals.map(([k, n]) => <div key={k}><dt>{q.signals[k]}</dt><dd>{fmt(n)}</dd></div>)}</dl>}
    {/* Whose browser, and at what step: enough to tell one account's stuck page from a fault everyone hits. */}
    {quality.restoreAccounts?.length ? <p className="dash-restore-detail muted tiny">{q.signals.restoreFailures}: {quality.restoreAccounts.map(x => `${x.username} ${fmt(x.count)}`).join(a().activeList.separator)}
      {' · '}{Object.entries(quality.restoreReasons ?? {}).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${q.restoreReasons[k] ?? k} ${fmt(n)}`).join(a().activeList.separator)}</p> : null}
  </>;
}

type SortKey = 'account' | 'lastSeen' | 'activeDays' | 'sessions' | 'tasks' | 'completion' | 'tokens' | 'cost';
/** How long opening the console takes on each platform, step by step (median / P90 in seconds). */
function Boot({ rows }: { rows: BootPlatform[] }) {
  const b = a().boot;
  const sec = (ms: number | null) => (ms === null ? "—" : (ms / 1000).toFixed(1));
  const [all, setAll] = useState(false);
  // What the person waits for; the steps on the way there are for finding out why.
  const steps = BOOT_METRICS.filter((m): m is Exclude<typeof m, 'version'> => m !== 'version' && (all || m === 'feed' || m === 'cover'));
  if (!rows.length) return <p className="muted">{b.empty}</p>;
  return <>
    <div className="dash-table-scroll"><table className="dash-table dash-boot">
      <thead><tr><th scope="col">{b.columns.platform}</th><th scope="col">{b.columns.opens}</th>{all && <th scope="col">{b.columns.cached}</th>}{steps.map(m => <th scope="col" key={m}>{b.columns[m]}</th>)}</tr></thead>
      <tbody>{rows.map(r => <tr key={r.platform}><th scope="row">{a().platformNames[r.platform] ?? r.platform}</th><td>{fmt(r.opens)}</td>{all && <td>{pct(r.cached, r.opens)}</td>}
        {steps.map(m => <td key={m}>{sec(r.times[m].p50)} / {sec(r.times[m].p90)}</td>)}</tr>)}</tbody>
    </table></div>
    <ShowAll open={all} label={b.allSteps} onToggle={() => setAll(v => !v)}/>
  </>;
}

/** Every account in one table: what it did, and the tokens it used (owner only: an estimated cost and today's share of the limit). */
function Accounts({ rows, usage, now, total }: { rows: AccountRow[]; usage: Map<string, AccountUsage> | null; now: number; total: number }) {
  const c = a().accounts;
  const [query, setQuery] = useState('');
  const [columns, setColumns] = useState(false), [all, setAll] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'lastSeen', desc: true });
  const value = (r: AccountRow, key: SortKey): number | string => {
    switch (key) {
      case 'account': return r.username.toLowerCase();
      case 'lastSeen': return r.lastSeenAt ?? -1;
      case 'activeDays': return r.activeDays;
      case 'sessions': return r.sessions;
      case 'tasks': return r.tasks;
      case 'completion': return r.tasks ? r.completed / r.tasks : -1;
      case 'tokens': return usage?.get(r.id)?.totals.total ?? -1;
      case 'cost': return usage?.get(r.id)?.totals.usd ?? -1;
    }
  };
  const found = rows.filter(r => r.username.toLowerCase().includes(query.trim().toLowerCase())).sort((x, y) => {
    const vx = value(x, sort.key), vy = value(y, sort.key);
    const cmp = typeof vx === 'string' ? vx.localeCompare(String(vy)) : vx - (vy as number);
    return (sort.desc ? -cmp : cmp) || x.username.localeCompare(y.username);
  });
  const shown = all ? found : found.slice(0, TOP);
  // On a phone the short table keeps the cost and leaves the token count and today's share to "more columns".
  const wide = columns ? undefined : 'dash-wide';
  const head = (key: SortKey, className?: string) => {
    const label = key === 'cost' ? t.usage.columns.cost : c.columns[key];
    const on = sort.key === key;
    return <th scope="col" className={className} aria-sort={on ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button type="button" className="dash-sort" aria-label={c.sort(label)} onClick={() => setSort(s => ({ key, desc: s.key === key ? !s.desc : key !== 'account' }))}>{label}<span aria-hidden="true">{on ? (sort.desc ? ' ↓' : ' ↑') : ''}</span></button>
    </th>;
  };
  return <>
    <div className="dash-table-tools">
      <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={c.search} aria-label={c.search}/>
      <span className="muted tiny">{c.count(fmt(found.length), fmt(total))}</span>
      <button type="button" className="ghost dash-columns" aria-pressed={columns} onClick={() => setColumns(v => !v)}>{columns ? c.fewerColumns : c.moreColumns}</button>
    </div>
    <div className="dash-table-scroll"><table className="dash-table dash-accounts">
      <thead><tr>{head('account')}{head('lastSeen')}{columns && <>{head('activeDays')}{head('sessions')}</>}{head('tasks')}{head('completion')}{usage && <>{head('tokens', wide)}{head('cost')}<th scope="col" className={wide}>{t.usage.columns.quota}</th></>}{columns && <><th scope="col" className="dash-text">{c.columns.platforms}</th><th scope="col" className="dash-text">{c.columns.model}</th></>}</tr></thead>
      <tbody>{shown.map(r => <tr key={r.id}>
        <th scope="row">{r.username}<small>{r.role === 'owner' ? t.usage.roles.owner : t.usage.roles.member}</small></th>
        <td>{r.lastSeenAt ? <time dateTime={new Date(r.lastSeenAt).toISOString()} title={new Date(r.lastSeenAt).toLocaleString(locale)}>{ago(r.lastSeenAt, now)}</time> : <span className="muted">{c.never}</span>}</td>
        {columns && <><td>{fmt(r.activeDays)}</td><td>{fmt(r.sessions)}</td></>}
        <td>{fmt(r.tasks)}</td>
        <td>{pct(r.completed, r.tasks)}</td>
        {usage && <UsageCells x={usage.get(r.id)} wide={wide}/>}
        {columns && <><td className="dash-text">{r.platforms.map(p => a().platformNames[p] ?? p).join(a().activeList.separator) || '—'}</td>
        <td className="dash-text">{r.model ?? '—'}</td></>}
      </tr>)}</tbody>
    </table></div>
    {found.length === 0 && <p className="muted">{c.empty}</p>}
    {found.length > TOP && <ShowAll open={all} label={c.showAll(fmt(found.length))} onToggle={() => setAll(v => !v)}/>}
  </>;
}

/** An account's token columns; a dash where its ledger could not be read or it has none. */
function UsageCells({ x, wide }: { x: AccountUsage | undefined; wide: string | undefined }) {
  if (!x?.available) return <><td className={wide}>—</td><td>—</td><td className={wide}>—</td></>;
  return <>
    <td className={wide}><span title={`${fmt(x.totals.total)} · ${t.usage.columns.input} ${fmt(x.totals.input)} · ${t.usage.columns.cached} ${fmt(x.totals.cached)} · ${t.usage.columns.output} ${fmt(x.totals.output)}`}>{short(x.totals.total)}</span></td>
    <td>{x.totals.usd == null ? <span className="muted" title={x.model ?? undefined}>{t.usage.columns.noPrice}</span> : <span title={x.model ?? undefined}>{usd(x.totals.usd)}</span>}</td>
    <td className={wide}>{x.quota ? <span title={`${fmt(x.quota.used)} / ${fmt(x.quota.limit)}`}>{pct(x.quota.used, x.quota.limit)}</span> : '—'}</td>
  </>;
}

/** Who was active today: one line each, latest first, with what they did and where. */
function ActiveTodayDialog({ accounts, timezone, onClose }: { accounts: ActiveAccount[] | undefined; timezone: string; onClose: () => void }) {
  const l = a().activeList;
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return createPortal(<PopupSurface className="modal-backdrop" onClick={onClose}>
    <div className="modal dash-active" role="dialog" aria-modal="true" aria-labelledby="dash-active-title" onClick={e => e.stopPropagation()}>
      <h3 id="dash-active-title">{l.title(fmt(accounts?.length ?? 0))}</h3>
      {!accounts ? <p className="muted">{l.unsupported}</p> : accounts.length === 0 ? <p className="muted">{l.empty}</p> :
        <ul>{accounts.map((x, i) => <li key={`${x.username ?? ''}-${i}`}>
          <div><strong>{x.username ?? l.deleted}</strong>{x.role && <small>{x.role === 'owner' ? t.usage.roles.owner : t.usage.roles.member}</small>}
            <time className="muted" dateTime={new Date(x.lastSeenAt).toISOString()}>{l.lastSeen(new Date(x.lastSeenAt).toLocaleTimeString(locale, { timeZone: timezone, hour: '2-digit', minute: '2-digit' }))}</time></div>
          <p className="muted tiny">{[l.events(fmt(x.events)), l.tasks(fmt(x.tasks)), ...(x.platforms.length ? [x.platforms.map(p => a().platformNames[p] ?? p).join(l.separator)] : [])].join(' · ')}</p>
        </li>)}</ul>}
      <div className="modal-actions"><button className="ghost" onClick={onClose} autoFocus>{l.close}</button></div>
    </div>
  </PopupSurface>, document.body);
}

/* ---------------------------------------------------------------- the page */

type Tab = 'overview' | 'growth' | 'usage' | 'quality' | 'accounts';
/**
 * The owner's dashboard (src/control/analytics.ts, src/control/usage), one question per tab: how it is going
 * (four figures with the change against the period before, two daily charts), growth, use, quality, accounts and
 * their cost. Each opens at what matters, with the rest one tap away. One range scopes it all.
 */
export function AnalyticsDashboard({ onExpired }: { onExpired: () => void }) {
  const [days, setDays] = useState(30);
  const [product, setProduct] = useState<AnalyticsReport | null>(null), [usage, setUsage] = useState<UsageReport | null>(null);
  const [errors, setErrors] = useState<{ product?: string; usage?: string }>({});
  const [refresh, setRefresh] = useState(0);
  const [showActive, setShowActive] = useState(false);
  const [picked, setTab] = useState<Tab>('overview');
  const activeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    const fail = (key: 'product' | 'usage', fallback: string) => (err: unknown) => {
      if (controller.signal.aborted) return;
      if (err instanceof ApiError && err.status === 401) onExpired();
      else setErrors(e => ({ ...e, [key]: err instanceof Error ? err.message : fallback }));
    };
    const load = async () => {
      if (busy) return; busy = true;
      await Promise.all([
        api.analytics(days, controller.signal).then(d => { if (!controller.signal.aborted) { setProduct(d); setErrors(e => ({ ...e, product: '' })); } }, fail('product', a().readFailed)),
        api.usage(days, controller.signal).then(d => { if (!controller.signal.aborted) { setUsage(d); setErrors(e => ({ ...e, usage: '' })); } }, fail('usage', t.usage.readFailed)),
      ]);
      busy = false;
    };
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 60_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [days, refresh, onExpired]);

  // A new range keeps the last figures on screen, dimmed, until its own arrive.
  const p = product, u = usage;
  const stale = (p && p.days !== days) || (u && u.days !== days);
  const tz = p?.timezone ?? u?.timezone;
  const generated = Math.min(p?.generatedAt ?? Infinity, u?.generatedAt ?? Infinity);
  const valid = u?.accounts.filter(x => x.available) ?? [];
  const tokenTotal = valid.reduce((n, x) => n + x.totals.total, 0);
  const costTotal = valid.reduce((n, x) => n + (x.totals.usd ?? 0), 0);
  const usageOf = u ? new Map(u.accounts.map(x => [x.id, x])) : null;
  const c = a().charts;

  const charts = useMemo(() => {
    if (!p) return null;
    const x = p.dates;
    const series = (name: string, values: number[], color: DashSeries['color'], type: DashSeries['type'] = 'bar', stack = false): DashSeries => ({ name, values, color, type, stack });
    return {
      active: { x, format: fmt, series: [series(c.dau, p.daily.map(d => d.active), '--dash-series'), ...(p.daily.every(d => d.wau !== undefined) ? [series(c.wau, p.daily.map(d => d.wau ?? 0), '--dash-context', 'line')] : [])] },
      // Good at the base, bad on top, the working ones between: the two outcome colors never touch.
      tasks: { x, format: fmt, series: [series(c.completed, p.daily.map(d => d.completed), '--dash-good', 'bar', true), series(c.other, p.daily.map(d => Math.max(0, d.tasks - d.completed - d.failed)), '--dash-series', 'bar', true), series(c.failed, p.daily.map(d => d.failed), '--dash-bad', 'bar', true)] },
      signups: { x, format: fmt, series: [series(c.signups, p.daily.map(d => d.signups), '--dash-series')] },
    } satisfies Record<string, DashChartSpec>;
  }, [p, c]);
  const tokenChart = useMemo<DashChartSpec | null>(() => {
    if (!u) return null;
    const counted = u.accounts.filter(x => x.available);
    return { x: u.dates, format: short, series: [{ name: c.tokens, type: 'bar', color: '--dash-series', values: u.dates.map((_, i) => counted.reduce((n, acc) => n + (acc.days[i]?.total ?? 0), 0)) }] };
  }, [u, c]);

  const cur = p?.current, prev = p?.previous;
  const engaged = p?.accounts?.filter(x => x.activeDays > 0) ?? [];
  const now = p?.generatedAt ?? Date.now();
  const retry = () => setRefresh(v => v + 1);
  // Figures still on screen may be old; with none there is only the failure to report. The same failure is said once.
  const problems = [...new Set([errors.product && (p ? a().stale(errors.product) : errors.product), errors.usage && (u ? a().stale(errors.usage) : errors.usage)].filter(Boolean) as string[])];

  // A tab whose figures did not come (an older control plane, a failed report) is left out.
  const tabs = (['overview', 'growth', 'usage', 'quality', 'accounts'] as const).filter(k => k === 'overview' || (k === 'growth' ? p?.activation : k === 'usage' ? p?.features : k === 'quality' ? p?.quality || p?.boot : p?.accounts || u));
  const tab = tabs.includes(picked) ? picked : 'overview';
  const unread = u?.accounts.filter(x => !x.available).map(x => x.username) ?? [];
  const priced = valid.some(x => x.totals.usd !== undefined && x.totals.usd !== null);

  return <section className="usage-dashboard" aria-labelledby="analytics-title">
    <PageHead id="analytics-title" title={a().title} note={tz ? a().updated(new Date(generated).toLocaleTimeString(locale, { timeZone: tz, hour: '2-digit', minute: '2-digit' })) : undefined}><button className="ghost" onClick={retry}>{a().refresh}</button></PageHead>
    <div className="usage-body dash-body">
      <div className="dash-toolbar">
        <div className="dash-tabs" role="tablist" aria-label={a().tabGroup}>{tabs.map(k => <button key={k} type="button" role="tab" className="clawpage-tab" aria-selected={tab === k} onClick={() => setTab(k)}>{a().tabs[k]}</button>)}</div>
        <div className="dash-range" role="radiogroup" aria-label={a().range}>{RANGES.map(n => <button key={n} type="button" role="radio" aria-checked={days === n} className={days === n ? 'on' : undefined} onClick={() => setDays(n)}>{a().lastDays(n)}</button>)}</div>
      </div>
      {problems.map(text => <LoadError key={text} text={text} onRetry={retry}/>)}
      {p && !cur && <p className="banner">{a().olderControl}</p>}
      {!p && !u ? !problems.length && <ListSkeleton label={a().loading} rows={5}/> : <div className={`dash-content${stale ? ' is-refreshing' : ''}`} role="tabpanel" aria-label={a().tabs[tab]} aria-busy={stale ? true : undefined}>

        {tab === 'overview' && <>
          <div className="dash-kpis">
            {p && <>
              <Kpi days={p.days} label={a().kpi.active} value={fmt(cur?.active ?? p.totals.active30)} change={cur && prev ? countChange(cur.active, prev.active) : null} sub={a().kpi.activeSub(fmt(p.totals.activeToday))} onClick={() => setShowActive(true)} buttonRef={activeButton} more={a().activeList.open}/>
              <Kpi days={p.days} label={a().kpi.signups} value={fmt(cur?.signups ?? p.totals.signups)} change={cur && prev ? countChange(cur.signups, prev.signups) : null} sub={a().kpi.signupsSub(fmt(p.totals.accounts))}/>
              <Kpi days={p.days} label={a().kpi.tasks} value={fmt(cur?.tasks ?? p.totals.tasks)} change={cur && prev ? countChange(cur.tasks, prev.tasks) : null} sub={a().kpi.tasksSub(pct(cur?.completed ?? p.totals.completed, cur?.tasks ?? p.totals.tasks), fmt(cur?.failed ?? p.totals.failed))}/>
            </>}
            {u && <Kpi days={u.days} label={a().kpi.cost} value={priced ? usd(costTotal) : '—'} sub={<span title={fmt(tokenTotal)}>{a().kpi.costSub(short(tokenTotal))}</span>}/>}
          </div>
          {charts && p && <div className="dash-grid">
            <section className="dash-card"><DashChart label={c.active} summary={c.avg(one(p.daily.reduce((n, d) => n + d.active, 0) / Math.max(1, p.daily.length)))} spec={charts.active}/></section>
            <section className="dash-card"><DashChart label={c.tasks} summary={c.total(fmt(p.totals.tasks))} spec={charts.tasks}/></section>
          </div>}
          {p && <div className="dash-more">
            <details className="dash-details"><summary>{a().daily}</summary><div className="dash-table-scroll"><table className="dash-table">
              <thead><tr><th scope="col">{a().columns.date}</th>{(['active', 'signups', 'logins', 'sessions', 'tasks', 'completed', 'failed'] as const).map(k => <th scope="col" key={k}>{a().columns[k]}</th>)}</tr></thead>
              <tbody>{[...p.daily].reverse().map(d => <tr key={d.date}><th scope="row">{d.date}</th>{(['active', 'signups', 'logins', 'sessions', 'tasks', 'completed', 'failed'] as const).map(k => <td key={k}>{d[k] === undefined ? '—' : fmt(d[k]!)}</td>)}</tr>)}</tbody>
            </table></div></details>
            <Method><Note>{a().note(p.collectionStartedAt ? new Date(p.collectionStartedAt).toLocaleString(locale, { timeZone: tz }) : null)}</Note></Method>
          </div>}
        </>}

        {tab === 'growth' && p?.activation && <>
          <div className="dash-grid">
            <Section id="dash-activation" title={a().sections.activation}><Funnel steps={p.activation}/></Section>
            <div className="dash-column">
              {charts && <section className="dash-card"><DashChart label={c.signups} summary={c.total(fmt(p.totals.signups))} spec={charts.signups}/></section>}
              <Section id="dash-retention" title={a().sections.retention}><Retention cohorts={p.cohorts ?? []}/></Section>
            </div>
          </div>
          <div className="dash-more"><Method><Note>{a().funnel.note}</Note></Method></div>
        </>}

        {tab === 'usage' && p?.features && <>
          <Section id="dash-features" title={a().sections.features} aside={<span className="muted tiny">{a().features.byAccounts}</span>}><Features report={p}/></Section>
          <div className="dash-grid">
            <Section id="dash-platforms" title={a().sections.platforms} aside={<span className="muted tiny">{a().features.byAccounts}</span>}><Platforms report={p}/></Section>
            {cur && prev && <Kpi days={p.days} label={a().kpi.sessions} value={fmt(cur.sessions)} change={countChange(cur.sessions, prev.sessions)} sub={a().kpi.sessionsSub(one(cur.active ? cur.sessions / cur.active : 0), one(engaged.length ? engaged.reduce((n, x) => n + x.activeDays, 0) / engaged.length : 0))}/>}
          </div>
          <div className="dash-more">
            <details className="dash-details"><summary>{a().allEvents}</summary>{p.events.length === 0 ? <p className="muted">{a().noEvents}</p> : <div className="dash-table-scroll"><table className="dash-table">
              <thead><tr><th scope="col">{a().eventColumns.event}</th><th scope="col">{a().eventColumns.count}</th><th scope="col">{a().eventColumns.users}</th></tr></thead>
              <tbody>{p.events.map(e => <tr key={e.name}><th scope="row">{a().events[e.name] ?? e.name}</th><td>{fmt(e.count)}</td><td>{fmt(e.users)}</td></tr>)}</tbody>
            </table></div>}</details>
            <Method><Note>{a().features.note}</Note></Method>
          </div>
        </>}

        {tab === 'quality' && p && <>
          {p.quality && <Section id="dash-quality" title={a().sections.quality}><Quality quality={p.quality} report={p}/></Section>}
          {p.boot && <Section id="dash-boot" title={a().sections.boot} aside={<span className="muted tiny">{a().boot.unit}</span>}><Boot rows={p.boot}/></Section>}
          {p.boot && <div className="dash-more"><Method><Note>{a().boot.note}</Note></Method></div>}
        </>}

        {tab === 'accounts' && <>
          {unread.length > 0 && <p className="banner error" role="alert">{t.usage.unavailable(unread)}</p>}
          {p?.accounts && <Section id="dash-accounts" title={a().sections.accounts}><Accounts rows={p.accounts} usage={usageOf} now={now} total={p.accounts.length}/></Section>}

          {/* Without the activity report the token table stands alone. */}
          {u && !p?.accounts && <Section id="dash-tokens" title={a().sections.tokens} className="dash-tokens">
          {tokenTotal === 0 ? <p className="muted">{t.usage.noUsage}</p> : <div className="dash-table-scroll"><table className="dash-table">
            <thead><tr><th scope="col">{t.usage.columns.user}</th><th scope="col">{t.usage.columns.total}</th><th scope="col">{t.usage.columns.share}</th><th scope="col">{t.usage.columns.input}</th><th scope="col" className="dash-wide">{t.usage.columns.cached}</th><th scope="col">{t.usage.columns.output}</th><th scope="col">{t.usage.columns.cost}</th><th scope="col">{t.usage.columns.quota}</th></tr></thead>
            <tbody>{[...u.accounts].sort((x, y) => (y.available ? y.totals.total : -1) - (x.available ? x.totals.total : -1)).map(x => <tr key={x.id}><th scope="row">{x.username}<small>{x.role === 'owner' ? t.usage.roles.owner : t.usage.roles.member}</small></th>
              {x.available ? <>
                <td><span title={fmt(x.totals.total)}>{short(x.totals.total)}</span></td><td>{pct(x.totals.total, tokenTotal)}</td>
                <td><span title={fmt(x.totals.input)}>{short(x.totals.input)}</span></td><td className="dash-wide"><span title={fmt(x.totals.cached)}>{short(x.totals.cached)}</span></td><td><span title={fmt(x.totals.output)}>{short(x.totals.output)}</span></td>
                <td>{x.totals.usd == null ? <span className="muted" title={x.model ?? undefined}>{t.usage.columns.noPrice}</span> : <span title={x.model ?? undefined}>{usd(x.totals.usd)}</span>}</td>
                <td>{x.quota ? <span title={`${fmt(x.quota.used)} / ${fmt(x.quota.limit)}`}>{pct(x.quota.used, x.quota.limit)}</span> : '—'}</td>
              </> : <td colSpan={7}>{t.usage.notAvailable}</td>}</tr>)}</tbody>
          </table></div>}
          </Section>}
          {tokenChart && <section className="dash-card"><DashChart label={c.tokens} summary={c.total(short(tokenTotal))} spec={tokenChart}/></section>}
          {u && <div className="dash-more"><Method>
            <Note>{t.usage.note}</Note><Note>{t.usage.historyNote}</Note><Note>{t.usage.costNote}</Note><Note>{t.usage.quotaNote}</Note>
            <ul className="usage-coverage muted tiny">{u.accounts.map(x => <li key={x.id}>{t.usage.coverage(x.username, x.collectionStartedAt ? new Date(x.collectionStartedAt).toLocaleString(locale, { timeZone: tz }) : null, x.firstRecordAt ? new Date(x.firstRecordAt).toLocaleDateString(locale, { timeZone: tz }) : null)}</li>)}</ul>
          </Method></div>}
        </>}
      </div>}
    </div>
    <PopupPresence onExited={() => activeButton.current?.focus()}>{showActive && p && <ActiveTodayDialog accounts={p.activeTodayAccounts} timezone={p.timezone} onClose={() => setShowActive(false)}/>}</PopupPresence>
  </section>;
}
