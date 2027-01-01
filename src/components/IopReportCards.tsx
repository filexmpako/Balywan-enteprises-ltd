import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowDownLeft, ArrowUpRight, Scale, TrendingUp } from 'lucide-react';
import MetricCard from './MetricCard';
import { loadIopRows, type IopReportView } from '../utils/iopReportClient';
import {
  IOP_SA_UNNAMED, IOP_UNASSIGNED, type IopAgentHistoryLine, type IopOwnerAgentsView, type IopReportRow, type IopSaTotals,
} from '../utils/iopReport';
import { formatDate, formatMonthYear } from '../utils/dateFormat';
import { calculateIopReportSettlement, getActivityRules } from '../utils/activityRules';
import { addIopBasesFromReport, type IopBaseUpdate } from '../utils/iopBases';

const tzs = (n: number) => `TZS ${Math.round(Math.abs(n)).toLocaleString()}`;
const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${tzs(n)}`;
const tone = (n: number) => (n > 0 ? 'text-emerald-700' : n < 0 ? 'text-rose-700' : 'text-brand-text');
const money = (n: number) => `TZS ${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signedMoney = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${money(n)}`;

function Header({ periodLabel, report }: { periodLabel: string; report: IopReportView | null | undefined }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="font-mono font-sans text-xs font-black uppercase tracking-wider text-brand-primary">
        IOP Report · {periodLabel}
      </h3>
      {report && <span className="font-sans text-[10px] text-brand-text-variant">{report.fileName}</span>}
    </div>
  );
}

function Pending({ periodLabel, report }: { periodLabel: string; report: IopReportView | null | undefined }) {
  return (
    <p className="rounded-xl border border-dashed border-brand-gray-border bg-brand-card px-4 py-3 font-sans text-xs text-brand-text-variant">
      {report === undefined ? 'Loading the IOP report…' : `No IOP report uploaded for ${periodLabel} yet.`}
    </p>
  );
}

function Cards({ reward, clawback, rewardNote, clawbackNote }: { reward: number; clawback: number; rewardNote: string; clawbackNote: string }) {
  const net = reward - clawback;
  const iop = calculateIopReportSettlement(reward, clawback);
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <MetricCard title="Reward" value={<span className="text-emerald-700">{tzs(reward)}</span>} subValue={rewardNote} icon={ArrowUpRight} variant="green" />
      <MetricCard title="Clawback" value={<span className="text-rose-700">{tzs(clawback)}</span>} subValue={clawbackNote} icon={ArrowDownLeft} variant="red" />
      <MetricCard title="Net (Reward − Clawback)" value={<span className={tone(net)}>{signed(net)}</span>} subValue="REVISED AMOUNT" icon={Scale} variant={net >= 0 ? 'green' : 'red'} />
      <MetricCard
        title={iop >= 0 ? 'IOP Gain' : 'IOP Penalty'}
        value={<span className={tone(iop)}>{signedMoney(iop)}</span>}
        subValue={`Net × ${getActivityRules().iopReportRate}%`}
        icon={iop >= 0 ? TrendingUp : AlertTriangle}
        variant={iop > 0 ? 'green' : iop < 0 ? 'red' : 'slate'}
      />
    </div>
  );
}

const monthLabel = (month: string) => formatMonthYear(`${month}-01T00:00:00`);

function AgentTable({ title, note, saHeader, lines, month, earlierMonths, tone: color }: {
  title: string;
  note: string;
  /** Heading of the SA company column (whose wakala / whose tills). */
  saHeader: string;
  lines: IopAgentHistoryLine[];
  month: string;
  earlierMonths: string[];
  tone: string;
}) {
  const total = lines.reduce((s, l) => s + l.revised, 0);
  const th = 'px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-brand-text-variant whitespace-nowrap';
  return (
    <details className="group rounded-2xl border border-brand-gray-border bg-brand-card">
      <summary className="flex cursor-pointer list-none flex-wrap items-baseline justify-between gap-2 px-4 py-3">
        <span className="font-sans text-xs font-black uppercase tracking-wider text-brand-text">
          {title} <span className="font-bold normal-case text-brand-text-variant">· {lines.length} agents</span>
        </span>
        <span className={`font-sans text-xs font-bold tabular-nums ${color}`}>{tzs(total)}</span>
        <span className="w-full font-sans text-[10px] text-brand-text-variant">{note}</span>
      </summary>
      {lines.length === 0 ? (
        <p className="border-t border-brand-gray-border px-4 py-3 font-sans text-xs text-brand-text-variant">None this month.</p>
      ) : (
        <div className="max-h-[420px] overflow-auto border-t border-brand-gray-border">
          <table className="w-full min-w-[860px] text-left font-sans">
            <thead className="sticky top-0 bg-brand-card">
              <tr className="border-b border-brand-gray-border">
                <th className={th}>Agent</th>
                <th className={th}>Till(s)</th>
                <th className={th}>{saHeader}</th>
                <th className={`${th} text-right`}>Servicings</th>
                <th className={`${th} text-right`}>Revised</th>
                <th className={`${th} text-right`}>CICO {monthLabel(month)}</th>
                {earlierMonths.map(m => <th key={m} className={`${th} text-right`}>CICO {monthLabel(m)}</th>)}
              </tr>
            </thead>
            <tbody>
              {lines.map(l => (
                <tr key={l.agent} className="border-b border-brand-gray-border/50 align-top">
                  <td className="px-3 py-2">
                    <div className="font-mono text-xs font-bold text-brand-text">{l.agent}</div>
                    {l.name && <div className="text-[10px] text-brand-text-variant">{l.name}</div>}
                  </td>
                  <td className="px-3 py-2 text-[11px] text-brand-text-variant">{l.tills.join(', ')}</td>
                  <td className="px-3 py-2 text-[11px] text-brand-text-variant">{l.sas.join(', ') || '—'}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-brand-text">{l.servicings.toLocaleString()}</td>
                  <td className={`whitespace-nowrap px-3 py-2 text-right text-xs font-bold tabular-nums ${color}`}>{tzs(l.revised)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-brand-text">{tzs(l.cicoValue)}</td>
                  {earlierMonths.map(m => (
                    <td key={m} className="whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-brand-text-variant">
                      {l.cicoHistory[m] === undefined ? '—' : tzs(l.cicoHistory[m])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}

/**
 * One owner's month-end IOP report: REWARD on their tills, CLAWBACK on their
 * base wakalas, and the agents behind each with their CICO VALUE by month.
 */
export function IopReportCard({ report, agents, ownerId, periodLabel }: {
  report: IopReportView | null | undefined;
  agents: IopOwnerAgentsView | null | undefined;
  ownerId: string;
  periodLabel: string;
}) {
  const own = report?.summary.byOwner.find(o => o.ownerId === ownerId);
  return (
    <div className="space-y-2">
      <Header periodLabel={periodLabel} report={report} />
      {!report ? (
        <Pending periodLabel={periodLabel} report={report} />
      ) : (
        <>
          <Cards
            reward={own?.reward ?? 0}
            clawback={own?.clawback ?? 0}
            rewardNote={`${own?.rewardRows ?? 0} rows · your tills served wakalas outside the base`}
            clawbackNote={`${own?.clawbackRows ?? 0} rows · other companies served your base wakalas`}
          />
          {agents === undefined ? (
            <p className="font-sans text-xs text-brand-text-variant">Loading the agents…</p>
          ) : agents && (
            <div className="space-y-2">
              <AgentTable
                title="Reward agents"
                note="Wakala outside the base that your tills served"
                saHeader="Wakala's SA"
                lines={agents.reward}
                month={agents.month}
                earlierMonths={agents.earlierMonths}
                tone="text-emerald-700"
              />
              <AgentTable
                title="Clawback agents"
                note="Your base wakala that other companies' tills served"
                saHeader="Served by SA"
                lines={agents.clawback}
                month={agents.month}
                earlierMonths={agents.earlierMonths}
                tone="text-rose-700"
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}

const saLabel = (name: string) => (name === IOP_SA_UNNAMED ? 'Not named in the report' : name);

/** REWARD won from and CLAWBACK lost to each other SA company. */
function SaTable({ lines }: { lines: IopSaTotals[] }) {
  const th = 'px-4 py-2 text-[10px] font-bold uppercase tracking-wider text-brand-text-variant whitespace-nowrap';
  return (
    <details className="rounded-2xl border border-brand-gray-border bg-brand-card">
      <summary className="flex cursor-pointer list-none flex-wrap items-baseline justify-between gap-2 px-4 py-3">
        <span className="font-sans text-xs font-black uppercase tracking-wider text-brand-text">
          By other SA <span className="font-bold normal-case text-brand-text-variant">· {lines.length} companies</span>
        </span>
        <span className="w-full font-sans text-[10px] text-brand-text-variant">
          Reward: their wakala our tills served (owner_name) · Clawback: our wakala their tills served (servicing_sa_name)
        </span>
      </summary>
      <div className="max-h-[420px] overflow-auto border-t border-brand-gray-border">
        <table className="w-full min-w-[620px] text-left font-sans">
          <thead className="sticky top-0 bg-brand-card">
            <tr className="border-b border-brand-gray-border">
              <th className={th}>SA company</th>
              <th className={`${th} text-right`}>Reward</th>
              <th className={`${th} text-right`}>Clawback</th>
              <th className={`${th} text-right`}>Net</th>
            </tr>
          </thead>
          <tbody>
            {lines.map(l => {
              const net = l.reward - l.clawback;
              return (
                <tr key={l.name || '__unnamed__'} className="border-b border-brand-gray-border/50">
                  <td className="px-4 py-2 text-xs font-bold text-brand-text">
                    {l.name === IOP_SA_UNNAMED ? <span className="text-brand-text-variant">{saLabel(l.name)}</span> : l.name}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-right text-xs tabular-nums text-emerald-700">
                    {tzs(l.reward)} <span className="text-[10px] text-brand-text-variant">· {l.rewardRows}</span>
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-right text-xs tabular-nums text-rose-700">
                    {tzs(l.clawback)} <span className="text-[10px] text-brand-text-variant">· {l.clawbackRows}</span>
                  </td>
                  <td className={`whitespace-nowrap px-4 py-2 text-right text-xs font-bold tabular-nums ${tone(net)}`}>{signed(net)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** Adds the month's reward wakala to each MF's IOP wakala base (for a report already stored). */
function IopBasesButton({ month }: { month: string }) {
  const [state, setState] = useState<{ busy: boolean; result?: IopBaseUpdate; error?: string }>({ busy: false });
  const run = async () => {
    setState({ busy: true });
    try {
      const rows = await loadIopRows(month);
      setState({ busy: false, result: addIopBasesFromReport(rows ?? [], month, formatDate(new Date())) });
    } catch (err) {
      setState({ busy: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-brand-gray-border bg-brand-card px-4 py-3 font-sans text-xs">
      <div className="min-w-0 flex-1">
        <p className="font-bold text-brand-text">MF IOP wakala bases</p>
        <p className="text-[11px] text-brand-text-variant">
          Each MF keeps the wakala outside the base their tills earned REWARD on, so they keep serving them. A wakala already in a base stays there. Done automatically when the report is uploaded.
        </p>
        {state.result && (
          <p className="mt-1 text-[11px] font-bold text-emerald-700">
            {state.result.added.toLocaleString()} wakala added to {state.result.owners} MF
            {state.result.kept ? ` · ${state.result.kept.toLocaleString()} already in a base` : ''}.
          </p>
        )}
        {state.error && <p className="mt-1 text-[11px] font-bold text-rose-700">Not updated: {state.error}</p>}
      </div>
      <button
        type="button"
        onClick={() => void run()}
        disabled={state.busy}
        className="rounded-lg bg-brand-primary px-3 py-2 font-bold text-white disabled:opacity-60 cursor-pointer"
      >
        {state.busy ? 'Adding…' : 'Add reward wakala to MF IOP bases'}
      </button>
    </div>
  );
}

const ROW_LIMIT = 300;

/** The month's rows as uploaded, filtered by status and by till, agent or SA. */
function RowsTable({ month }: { month: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<IopReportRow[] | null | undefined>(undefined);
  const [status, setStatus] = useState<'all' | 'REWARD' | 'CLAWBACK'>('all');
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setRows(undefined);
    loadIopRows(month)
      .then(r => !cancelled && setRows(r))
      .catch(() => !cancelled && setRows(null));
    return () => {
      cancelled = true;
    };
  }, [open, month]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (rows ?? []).filter(
      r =>
        (status === 'all' || r.status === status) &&
        (!q || [r.till, r.tillName, r.agent, r.servicingSa, r.agentSa].some(v => v.toLowerCase().includes(q))),
    );
  }, [rows, status, query]);
  const total = filtered.reduce((s, r) => s + r.revisedAmount, 0);
  const th = 'px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-brand-text-variant whitespace-nowrap';

  return (
    <details className="rounded-2xl border border-brand-gray-border bg-brand-card" onToggle={e => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer list-none px-4 py-3 font-sans text-xs font-black uppercase tracking-wider text-brand-text">
        Report rows <span className="font-bold normal-case text-brand-text-variant">· filter by status, till, agent or SA</span>
      </summary>
      <div className="space-y-2 border-t border-brand-gray-border p-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Status"
            value={status}
            onChange={e => setStatus(e.target.value as typeof status)}
            className="rounded-lg border border-brand-gray-border bg-brand-card px-2 py-1.5 font-sans text-xs text-brand-text"
          >
            <option value="all">Reward and clawback</option>
            <option value="REWARD">Reward only</option>
            <option value="CLAWBACK">Clawback only</option>
          </select>
          <input
            type="search"
            aria-label="Search rows"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Till, agent number or SA name"
            className="min-w-0 flex-1 rounded-lg border border-brand-gray-border bg-brand-card px-2 py-1.5 font-sans text-xs text-brand-text"
          />
          {rows && (
            <span className="font-sans text-[11px] text-brand-text-variant">
              {filtered.length.toLocaleString()} rows · <span className="font-bold tabular-nums text-brand-text">{tzs(total)}</span>
            </span>
          )}
        </div>
        {rows === undefined ? (
          <p className="font-sans text-xs text-brand-text-variant">Loading the rows…</p>
        ) : rows === null ? (
          <p className="font-sans text-xs text-rose-700">The rows could not be loaded.</p>
        ) : (
          <div className="max-h-[480px] overflow-auto">
            <table className="w-full min-w-[980px] text-left font-sans">
              <thead className="sticky top-0 bg-brand-card">
                <tr className="border-b border-brand-gray-border">
                  {['Status', 'Transaction till', 'Served by SA', 'Retail agent', "Agent's SA", 'Revised', 'CICO value'].map(h => (
                    <th key={h} className={`${th} ${h === 'Revised' || h === 'CICO value' ? 'text-right' : ''}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.slice(0, ROW_LIMIT).map((r, i) => (
                  <tr key={i} className="border-b border-brand-gray-border/50 align-top">
                    <td className={`px-3 py-2 text-[10px] font-bold ${r.status === 'REWARD' ? 'text-emerald-700' : 'text-rose-700'}`}>{r.status}</td>
                    <td className="px-3 py-2">
                      <div className="font-mono text-xs text-brand-text">{r.till}</div>
                      {r.tillName && <div className="text-[10px] text-brand-text-variant">{r.tillName}</div>}
                    </td>
                    <td className="px-3 py-2 text-[11px] text-brand-text-variant">{r.servicingSa || '—'}</td>
                    <td className="px-3 py-2 font-mono text-xs text-brand-text">{r.agent}</td>
                    <td className="px-3 py-2 text-[11px] text-brand-text-variant">{r.agentSa || '—'}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-brand-text">{tzs(r.revisedAmount)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right text-xs tabular-nums text-brand-text-variant">{tzs(r.cicoValue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {filtered.length > ROW_LIMIT && (
              <p className="px-3 py-2 font-sans text-[11px] text-brand-text-variant">
                Showing the first {ROW_LIMIT} of {filtered.length.toLocaleString()} rows; the count and total cover all of them. Narrow the search to see the rest.
              </p>
            )}
          </div>
        )}
      </div>
    </details>
  );
}

/** Company month-end IOP report with each owner's line (staff dashboard). */
export function IopReportSummary({ report, periodLabel }: { report: IopReportView | null | undefined; periodLabel: string }) {
  const s = report?.summary;
  return (
    <div className="space-y-3">
      <Header periodLabel={periodLabel} report={report} />
      {!report || !s ? (
        <Pending periodLabel={periodLabel} report={report} />
      ) : (
        <>
          <Cards
            reward={s.reward}
            clawback={s.clawback}
            rewardNote={`Company tills: ${tzs(s.companyReward)}`}
            clawbackNote={`Base wakala with no owner: ${tzs(s.unassignedClawback)}`}
          />
          <div className="overflow-x-auto rounded-2xl border border-brand-gray-border bg-brand-card">
            <table className="w-full min-w-[680px] text-left font-sans">
              <thead>
                <tr className="border-b border-brand-gray-border bg-brand-gray-hover/40">
                  {['Owner', 'Reward', 'Clawback', 'Net', 'IOP gain / penalty'].map(h => (
                    <th key={h} className={`px-4 py-2 text-[10px] font-bold uppercase tracking-wider text-brand-text-variant ${h === 'Owner' ? '' : 'text-right'}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {s.byOwner.map(o => {
                  const net = o.reward - o.clawback;
                  const unassigned = o.ownerId === IOP_UNASSIGNED;
                  return (
                    <tr key={o.ownerId} className="border-b border-brand-gray-border/50">
                      <td className="px-4 py-2 text-xs font-bold text-brand-text">
                        {unassigned ? <span className="text-brand-text-variant">Company tills / no-owner wakala</span> : o.ownerName}
                      </td>
                      <td className="px-4 py-2 text-right text-xs tabular-nums text-emerald-700">{tzs(o.reward)}</td>
                      <td className="px-4 py-2 text-right text-xs tabular-nums text-rose-700">{tzs(o.clawback)}</td>
                      <td className={`px-4 py-2 text-right text-xs font-bold tabular-nums ${tone(net)}`}>{signed(net)}</td>
                      <td className={`whitespace-nowrap px-4 py-2 text-right text-xs font-bold tabular-nums ${tone(net)}`}>
                        {signedMoney(calculateIopReportSettlement(o.reward, o.clawback))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {s.bySa?.length > 0 ? (
            <SaTable lines={s.bySa} />
          ) : (
            <p className="font-sans text-[11px] text-brand-text-variant">
              Upload this month's report again to see the totals by SA company: reports stored before this change have no SA names.
            </p>
          )}
          <IopBasesButton month={report.month} />
          <RowsTable month={report.month} />
        </>
      )}
    </div>
  );
}
