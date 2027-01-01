/**
 * The month-end IOP report: one row per servicing between a transaction till
 * and a retail agent (wakala), marked REWARD or CLAWBACK.
 *
 * - REWARD: one of our tills served a wakala outside our base; we earn it.
 *   Credited to the owner of the transaction till (company / branch tills
 *   count only in the company total).
 * - CLAWBACK: another company's till served a wakala in our base; we lose it.
 *   Credited to the wakala's owner in our Base Wakala Index (unassigned until
 *   that wakala has an owner).
 *
 * REVISED AMOUNT is the figure counted (CICO RATIO = CICO VALUE / REVISED
 * AMOUNT). Every row counts, identical rows included.
 *
 * servicing_sa_name names the super agent (SA) company whose till served;
 * owner_name names the SA company the served wakala belongs to.
 */
import type { BaseWakala, Owner } from '../types';
import { normalizeMsisdn } from './msisdn';
import { resolveOwnerMatch } from './ownerMatch';
import { buildMsisdnOwnerResolver } from './weeklyKpiEngine';

type IopStatus = 'REWARD' | 'CLAWBACK';

export interface IopReportRow {
  till: string;
  agent: string;
  status: IopStatus;
  tillName: string;
  cicoValue: number;
  cicoRatio: number;
  revisedAmount: number;
  /** servicing_sa_name: the SA company whose till served ('' when not given). */
  servicingSa: string;
  /** owner_name: the SA company the served wakala belongs to ('' when not given). */
  agentSa: string;
}

/**
 * A row in compact form, as stored and as sent to the server:
 * [till, agent, R|C, till name, CICO value, CICO ratio, revised, servicing SA, agent's SA].
 * Reports stored before the SA names were read have the first seven only.
 */
export type PackedIopRow =
  | [string, string, 'R' | 'C', string, number, number, number]
  | [string, string, 'R' | 'C', string, number, number, number, string, string];

export const packIopRow = (r: IopReportRow): PackedIopRow =>
  [r.till, r.agent, r.status === 'REWARD' ? 'R' : 'C', r.tillName, r.cicoValue, r.cicoRatio, r.revisedAmount, r.servicingSa, r.agentSa];

export const unpackIopRow = ([till, agent, s, tillName, cicoValue, cicoRatio, revisedAmount, servicingSa = '', agentSa = '']: PackedIopRow): IopReportRow =>
  ({ till, agent, status: s === 'R' ? 'REWARD' : 'CLAWBACK', tillName, cicoValue, cicoRatio, revisedAmount, servicingSa, agentSa });

/** Owner key for amounts no registered owner carries (counted in company totals). */
export const IOP_UNASSIGNED = '__unassigned__';

const HEADERS = {
  till: 'transactiontill',
  agent: 'retailagentmsisdn',
  status: 'servstatus',
  tillName: 'mgttillname',
  cicoValue: 'cicovalue',
  cicoRatio: 'cicoratio',
  revisedAmount: 'revisedamount',
  servicingSa: 'servicingsaname',
  agentSa: 'ownername',
} as const;

const key = (h: string) => h.toLowerCase().replace(/[^a-z]/g, '');
const num = (v: unknown) => {
  const n = parseFloat(String(v ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
};

/**
 * The sheet's rows as objects keyed by header, from a grid of cells (as
 * XLSX's sheet_to_json with header: 1 gives it). The header row is the first
 * row naming RETAIL AGENT MSISDN and SERV_STATUS, so a title row above it
 * (as the telco's file has) is skipped; with none, the first row is used.
 */
export function iopSheetRows(grid: unknown[][]): Record<string, unknown>[] {
  const isHeader = (row: unknown[]) => {
    const keys = new Set((row ?? []).map(c => key(String(c ?? ''))));
    return keys.has(HEADERS.agent) && keys.has(HEADERS.status);
  };
  const found = grid.findIndex(isHeader);
  const start = found === -1 ? 0 : found;
  const headers = (grid[start] ?? []).map(c => String(c ?? '').trim());
  const out: Record<string, unknown>[] = [];
  for (const row of grid.slice(start + 1)) {
    if (!row || row.every(c => c === '' || c === null || c === undefined)) continue;
    const item: Record<string, unknown> = {};
    headers.forEach((h, i) => {
      if (h) item[h] = row[i] ?? '';
    });
    out.push(item);
  }
  return out;
}

/**
 * Reads the sheet's rows (objects keyed by header). Throws when a required
 * column is missing; skips rows with no agent or an unknown status.
 */
export function parseIopReportRows(sheetRows: Record<string, unknown>[]): IopReportRow[] {
  const columns = new Map<string, string>();
  for (const row of sheetRows.slice(0, 50)) for (const h of Object.keys(row)) if (!columns.has(key(h))) columns.set(key(h), h);
  const missing = (['till', 'agent', 'status', 'revisedAmount'] as const).filter(k => !columns.has(HEADERS[k]));
  if (missing.length) {
    throw new Error(`Missing column(s): ${missing.map(k => ({ till: 'TRANSACTION TILL', agent: 'RETAIL AGENT MSISDN', status: 'SERV_STATUS', revisedAmount: 'REVISED AMOUNT' })[k]).join(', ')}`);
  }
  const get = (row: Record<string, unknown>, k: keyof typeof HEADERS) => row[columns.get(HEADERS[k]) ?? ''];
  const out: IopReportRow[] = [];
  for (const row of sheetRows) {
    const status = String(get(row, 'status') ?? '').trim().toUpperCase();
    const agent = normalizeMsisdn(String(get(row, 'agent') ?? ''));
    if (!agent || (status !== 'REWARD' && status !== 'CLAWBACK')) continue;
    out.push({
      till: normalizeMsisdn(String(get(row, 'till') ?? '')),
      agent,
      status,
      tillName: String(get(row, 'tillName') ?? '').trim(),
      cicoValue: num(get(row, 'cicoValue')),
      cicoRatio: num(get(row, 'cicoRatio')),
      revisedAmount: num(get(row, 'revisedAmount')),
      servicingSa: String(get(row, 'servicingSa') ?? '').trim(),
      agentSa: String(get(row, 'agentSa') ?? '').trim(),
    });
  }
  return out;
}

interface IopOwnerTotals {
  ownerId: string;
  ownerName: string;
  reward: number;
  clawback: number;
  rewardRows: number;
  clawbackRows: number;
}

export interface IopReportSummary {
  reward: number;
  clawback: number;
  /** REWARD on company / branch tills (no owner). */
  companyReward: number;
  /** CLAWBACK on base wakalas with no owner yet. */
  unassignedClawback: number;
  rows: number;
  /** Per owner, plus IOP_UNASSIGNED for the company-level amounts. */
  byOwner: IopOwnerTotals[];
  /**
   * Per other SA company: REWARD earned serving its wakalas (owner_name) and
   * CLAWBACK lost to its tills (servicing_sa_name). Empty for reports stored
   * before the SA names were read.
   */
  bySa: IopSaTotals[];
}

export interface IopSaTotals {
  /** The SA company as the report names it; IOP_SA_UNNAMED when the report gives none. */
  name: string;
  reward: number;
  clawback: number;
  rewardRows: number;
  clawbackRows: number;
}

/** bySa key for rows whose SA column is empty. */
export const IOP_SA_UNNAMED = '';

export interface IopRegistries {
  owners: Owner[];
  tills: any[];
  baseWakalas: BaseWakala[];
}

/**
 * Who each row belongs to with today's registries ('' = no owner): REWARD →
 * the transaction till's owner, CLAWBACK → the wakala's owner in our base.
 */
function iopRowOwner({ owners, tills, baseWakalas }: IopRegistries): (r: IopReportRow) => string {
  const ownersById = new Map(owners.map(o => [o.id, o]));
  const tillOwner = new Map<string, string>();
  for (const t of tills) {
    const msisdn = normalizeMsisdn(t?.transactionTill);
    if (!msisdn) continue;
    const id = (t.ownerId && ownersById.has(t.ownerId) ? t.ownerId : '') ||
      resolveOwnerMatch(t.assignedOwner, owners, 'IOP Report').matchedOwner?.id || '';
    tillOwner.set(msisdn, id);
  }
  const wakalaOwner = buildMsisdnOwnerResolver(baseWakalas, owners, tills);
  return r => (r.status === 'REWARD' ? tillOwner.get(r.till) : wakalaOwner(r.agent)?.ownerId) || '';
}

/** Attributes each row to an owner with today's registries and totals it. */
export function summarizeIopReport(rows: IopReportRow[], registries: IopRegistries): IopReportSummary {
  const ownersById = new Map(registries.owners.map(o => [o.id, o]));
  const ownerOf = iopRowOwner(registries);

  const byOwner = new Map<string, IopOwnerTotals>();
  const entry = (ownerId: string) => {
    let e = byOwner.get(ownerId);
    if (!e) {
      e = {
        ownerId,
        ownerName: ownerId === IOP_UNASSIGNED ? 'Unassigned' : ownersById.get(ownerId)?.name || ownerId,
        reward: 0, clawback: 0, rewardRows: 0, clawbackRows: 0,
      };
      byOwner.set(ownerId, e);
    }
    return e;
  };
  const summary: IopReportSummary = { reward: 0, clawback: 0, companyReward: 0, unassignedClawback: 0, rows: rows.length, byOwner: [], bySa: [] };
  const bySa = new Map<string, IopSaTotals>();
  const sa = (name: string) => {
    let e = bySa.get(name);
    if (!e) bySa.set(name, (e = { name, reward: 0, clawback: 0, rewardRows: 0, clawbackRows: 0 }));
    return e;
  };
  // Reports stored before the SA names were read have none on any row.
  const hasSaNames = rows.some(r => r.servicingSa || r.agentSa);
  for (const r of rows) {
    if (hasSaNames) {
      const e = sa(r.status === 'REWARD' ? r.agentSa : r.servicingSa);
      if (r.status === 'REWARD') {
        e.reward += r.revisedAmount;
        e.rewardRows++;
      } else {
        e.clawback += r.revisedAmount;
        e.clawbackRows++;
      }
    }
    if (r.status === 'REWARD') {
      const e = entry(ownerOf(r) || IOP_UNASSIGNED);
      e.reward += r.revisedAmount;
      e.rewardRows++;
      summary.reward += r.revisedAmount;
      if (e.ownerId === IOP_UNASSIGNED) summary.companyReward += r.revisedAmount;
    } else {
      const e = entry(ownerOf(r) || IOP_UNASSIGNED);
      e.clawback += r.revisedAmount;
      e.clawbackRows++;
      summary.clawback += r.revisedAmount;
      if (e.ownerId === IOP_UNASSIGNED) summary.unassignedClawback += r.revisedAmount;
    }
  }
  summary.byOwner = Array.from(byOwner.values()).sort(
    (a, b) => Number(a.ownerId === IOP_UNASSIGNED) - Number(b.ownerId === IOP_UNASSIGNED) || b.reward - a.reward,
  );
  summary.bySa = Array.from(bySa.values()).sort(
    (a, b) =>
      Number(a.name === IOP_SA_UNNAMED) - Number(b.name === IOP_SA_UNNAMED) ||
      b.reward + b.clawback - (a.reward + a.clawback),
  );
  return summary;
}

/** One agent (wakala) on an owner's REWARD or CLAWBACK side of the report. */
export interface IopAgentLine {
  agent: string;
  /** From our Base Wakala Index or the owners' wakala lists; '' when unknown. */
  name: string;
  /** The transaction tills that served it (till name, or number when unnamed). */
  tills: string[];
  servicings: number;
  revised: number;
  /** The agent's CICO VALUE for the month (the same on each of its rows). */
  cicoValue: number;
  /**
   * SA companies from the report: on the REWARD side the agent's own SA
   * (owner_name), on the CLAWBACK side the SA(s) whose tills served it.
   */
  sas: string[];
}

export interface IopOwnerAgents {
  reward: IopAgentLine[];
  clawback: IopAgentLine[];
}

/**
 * The agents behind one owner's REWARD (wakala their tills served outside
 * the base) and CLAWBACK (their base wakala served by other companies), one
 * line per agent, largest REVISED first.
 */
export function iopAgentsForOwner(rows: IopReportRow[], registries: IopRegistries, ownerId: string): IopOwnerAgents {
  const ownerOf = iopRowOwner(registries);
  const names = new Map<string, string>();
  for (const o of registries.owners) {
    for (const w of [...(o.baseWakalas ?? []), ...(o.iopWakalas ?? [])]) {
      const m = normalizeMsisdn(w?.msisdn);
      if (m && w.name) names.set(m, w.name);
    }
  }
  for (const w of registries.baseWakalas) {
    const name = w.fullName || w.wakalaName || w.code;
    if (w.msisdn && name) names.set(w.msisdn, name);
  }

  const sides = { REWARD: new Map<string, IopAgentLine>(), CLAWBACK: new Map<string, IopAgentLine>() };
  for (const r of rows) {
    if (ownerOf(r) !== ownerId) continue;
    const side = sides[r.status];
    let line = side.get(r.agent);
    if (!line) {
      line = { agent: r.agent, name: names.get(r.agent) || '', tills: [], servicings: 0, revised: 0, cicoValue: 0, sas: [] };
      side.set(r.agent, line);
    }
    const till = r.tillName || r.till;
    if (till && !line.tills.includes(till)) line.tills.push(till);
    const company = r.status === 'REWARD' ? r.agentSa : r.servicingSa;
    if (company && !line.sas.includes(company)) line.sas.push(company);
    line.servicings++;
    line.revised += r.revisedAmount;
    line.cicoValue = Math.max(line.cicoValue, r.cicoValue);
  }
  const sorted = (m: Map<string, IopAgentLine>) => Array.from(m.values()).sort((a, b) => b.revised - a.revised);
  return { reward: sorted(sides.REWARD), clawback: sorted(sides.CLAWBACK) };
}

export interface IopAgentHistoryLine extends IopAgentLine {
  /** CICO VALUE in earlier months' reports, by YYYY-MM (absent = not in that report). */
  cicoHistory: Record<string, number>;
}

export interface IopOwnerAgentsView {
  month: string;
  /** Earlier months with a stored report, newest first (at most five). */
  earlierMonths: string[];
  reward: IopAgentHistoryLine[];
  clawback: IopAgentHistoryLine[];
}

/** Each agent's CICO VALUE in a month's report. */
export function iopCicoByAgent(rows: IopReportRow[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) out.set(r.agent, Math.max(out.get(r.agent) ?? 0, r.cicoValue));
  return out;
}

/** A wakala outside the base that earned REWARD, and the owner it counts for. */
export interface IopRewardAgent {
  agent: string;
  ownerId: string;
  /** REVISED AMOUNT this owner's tills earned serving it this month. */
  revised: number;
  /** owner_name: the SA company the wakala belongs to. */
  agentSa: string;
}

/**
 * Each wakala that earned REWARD on an owner's till, for that owner's IOP
 * wakala base. Only REVISED AMOUNT counts: a wakala whose rows were all
 * revised to 0 earned nothing and is left out. A wakala served by several owners' tills goes to the one whose
 * tills earned the most REVISED AMOUNT from it (the first such owner on a
 * tie). Company / branch tills have no owner and add nobody.
 */
export function iopRewardAgents(rows: IopReportRow[], registries: IopRegistries): IopRewardAgent[] {
  const ownerOf = iopRowOwner(registries);
  const byAgent = new Map<string, Map<string, IopRewardAgent>>();
  for (const r of rows) {
    if (r.status !== 'REWARD') continue;
    const ownerId = ownerOf(r);
    if (!ownerId) continue;
    let owners = byAgent.get(r.agent);
    if (!owners) byAgent.set(r.agent, (owners = new Map()));
    let e = owners.get(ownerId);
    if (!e) owners.set(ownerId, (e = { agent: r.agent, ownerId, revised: 0, agentSa: r.agentSa }));
    e.revised += r.revisedAmount;
    if (!e.agentSa && r.agentSa) e.agentSa = r.agentSa;
  }
  return Array.from(byAgent.values(), owners =>
    Array.from(owners.values()).reduce((best, e) => (e.revised > best.revised ? e : best)),
  ).filter(e => e.revised > 0); // rows the telco revised to 0 earned nothing
}
