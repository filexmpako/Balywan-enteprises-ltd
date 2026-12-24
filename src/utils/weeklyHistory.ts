/**
 * Builds (and caches) the running weekly stats history that the Admin
 * Dashboard, the KPI Reports page and the Owner dashboard all read.
 *
 * Rows come from Postgres via weeklyStore. Staff sessions compute the series
 * from every stored week and store it under `weeklyWakalaStatsHistory`, a
 * synced document key, so owners read the complete series that staff
 * computed (an owner can only load their own rows). The computation is
 * shared: one run per session, repeated only when data or registries change.
 */
import { BaseWakala, Owner } from '../types';
import { invalidateWeeklyStore, listWeekSummaries, loadWeeklyRows } from './weeklyStore';
import {
  buildMsisdnOwnerResolver,
  computeWeeklyStats,
  mergeWeeklyHistory,
  weekNumberOf,
  type WeeklyStatsEntry,
} from './weeklyKpiEngine';

import { getActivityRules } from './activityRules';
import { saveWakalaStatusHistory } from '../lib/wakalaStatus.functions';
import { CLOUD_HYDRATED_EVENT, REGISTRIES_CHANGED_EVENT } from '../lib/cloudSyncEvents';
import { whenHydrated } from '../lib/cloudSync';

const WEEKLY_STATS_KEY = 'weeklyWakalaStatsHistory';

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

/**
 * Best-effort "YYYY-MM" from a week label such as "Week 2 July 2026".
 * Used only when the stored rows carry no reporting_month.
 */
function monthFromWeek(week: string): string {
  const label = String(week || '').toLowerCase();
  const year = label.match(/(20\d{2})/)?.[1];
  const monthIndex = MONTH_NAMES.findIndex(m => label.includes(m.slice(0, 3)));
  if (!year || monthIndex < 0) return '';
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
}

/** Entries cached before the engine gained value/txn/owner fields lack them. */
function normalizeEntry(e: any): WeeklyStatsEntry {
  return {
    reportingWeek: e?.reportingWeek || '',
    uploadedAt: e?.uploadedAt || '',
    total: Number(e?.total) || 0,
    active: Number(e?.active) || 0,
    inactive: Number(e?.inactive) || 0,
    served: Number(e?.served) || 0,
    notServed: Number(e?.notServed) || 0,
    noStatus: Number(e?.noStatus) || 0,
    servedPercent: e?.servedPercent ?? '0.0',
    notServedPercent: e?.notServedPercent ?? '0.0',
    totalValue: Number(e?.totalValue) || 0,
    totalTxns: Number(e?.totalTxns) || 0,
    baseValue: Number(e?.baseValue) || 0,
    iopValue: Number(e?.iopValue) || 0,
    cashInTxns: Number(e?.cashInTxns) || 0,
    cashOutTxns: Number(e?.cashOutTxns) || 0,
    cpValue: Number(e?.cpValue) || 0,
    penalty: Number(e?.penalty) || 0,
    reportingMonth: e?.reportingMonth || '',
    byOwner: Array.isArray(e?.byOwner) ? e.byOwner : [],
  };
}

export function readWeeklyStatsHistory(): WeeklyStatsEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(WEEKLY_STATS_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(e => e && e.reportingWeek).map(normalizeEntry);
  } catch {
    return [];
  }
}

function readWeeklyKpiHistory(): any[] {
  try {
    const parsed = JSON.parse(localStorage.getItem('weeklyKpiHistory') || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isStaffSession(): boolean {
  try {
    const role = JSON.parse(localStorage.getItem('hasidadi_current_user') || 'null')?.role;
    return role === 'Admin' || role === 'FloatManager';
  } catch {
    return false;
  }
}

let current: Promise<WeeklyStatsEntry[]> | null = null;

const WEEK_CONCURRENCY = 4;
/** Raise when computeWeeklyStats changes, so every stored week is recomputed once. */
const STATS_VERSION = '1';
/** Set by a forced refresh: the next run recomputes every week. */
let recomputeAll = false;
/** Per device: a signature of each week's last recorded status history. */
const STATUS_SIGNATURES_KEY = 'weeklyStatusSignatures';

/** Short FNV-1a hash: enough to tell whether a week's evaluations changed. */
function signatureOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

/**
 * Makes the next refresh record a week's status history again (every week
 * when none is named). Call when a week is uploaded or deleted: the server
 * clears the week's history then, whatever this device last recorded.
 */
export function forgetRecordedWeeklyStatus(week?: string): void {
  try {
    if (!week) {
      localStorage.removeItem(STATUS_SIGNATURES_KEY);
      return;
    }
    const signatures = JSON.parse(localStorage.getItem(STATUS_SIGNATURES_KEY) || '{}') || {};
    delete signatures[week];
    localStorage.setItem(STATUS_SIGNATURES_KEY, JSON.stringify(signatures));
  } catch {
    /* a lost signature only means one more save */
  }
}

async function recordWeeklyStatuses(
  writes: { week: string; reportingMonth: string; evaluations: any[] }[],
  threshold: number,
  ruleMode: string,
): Promise<void> {
  try {
    const { supabase } = await import('../integrations/supabase/client');
    const { data: sessionData } = await supabase.auth.getSession();
    if (!sessionData.session) return; // not signed in yet — nothing to record

    const signatures: Record<string, string> = (() => {
      try {
        return JSON.parse(localStorage.getItem(STATUS_SIGNATURES_KEY) || '{}') || {};
      } catch {
        return {};
      }
    })();
    const userId = sessionData.session.user.id;
    for (const { week, reportingMonth, evaluations } of writes) {
      const signature = signatureOf(JSON.stringify([userId, reportingMonth, threshold, ruleMode, evaluations]));
      if (signatures[week] === signature) continue;
      try {
        await saveWakalaStatusHistory({
          data: { reportingWeek: week, reportingMonth: reportingMonth || null, threshold, ruleMode, evaluations },
        });
        signatures[week] = signature;
        localStorage.setItem(STATUS_SIGNATURES_KEY, JSON.stringify(signatures));
      } catch (err) {
        console.warn('[weekly] status history not recorded for', week, err);
      }
    }
  } catch (err) {
    console.warn('[weekly] status history not recorded', err);
  }
}

/** The next refresh recomputes. Call after weekly data, rules or registries change. */
export function invalidateWeeklyStatsHistory(): void {
  current = null;
  currentAwaitsHydration = false;
}

/** True while the current run is still waiting for the download it will compute from. */
let currentAwaitsHydration = false;

if (typeof window !== 'undefined') {
  window.addEventListener(CLOUD_HYDRATED_EVENT, () => {
    if (!currentAwaitsHydration) invalidateWeeklyStatsHistory();
  });
  window.addEventListener(REGISTRIES_CHANGED_EVENT, invalidateWeeklyStatsHistory);
}

/**
 * The weekly series. Staff: computed once and shared by every caller until
 * invalidated (`force` invalidates first). Owners: the stored series.
 */
export function refreshWeeklyStatsHistory(options: { force?: boolean } = {}): Promise<WeeklyStatsEntry[]> {
  if (options.force) {
    invalidateWeeklyStatsHistory();
    invalidateWeeklyStore();
    forgetRecordedWeeklyStatus();
    recomputeAll = true;
  }
  if (!current) {
    // Computed from the fresh registries, not a copy the background download
    // is about to replace (sign-in opens from this device's copy).
    currentAwaitsHydration = true;
    const run = whenHydrated().then(() => {
      if (current === run) currentAwaitsHydration = false;
      return isStaffSession() ? computeWeeklyStatsHistory() : readWeeklyStatsHistory();
    });
    current = run;
    run.catch(() => {
      if (current === run) current = null;
    });
  }
  return current;
}

/**
 * Recomputes the stored weeks that changed and merges them into the running series.
 * Append-only: a new week is added, a re-uploaded week replaces only itself.
 */
async function computeWeeklyStatsHistory(): Promise<WeeklyStatsEntry[]> {
  const started = performance.now();
  const owners: Owner[] = (() => {
    try {
      return JSON.parse(localStorage.getItem('ownersList') || '[]');
    } catch {
      return [];
    }
  })();
  const baseWakalaIndex: BaseWakala[] = (() => {
    try {
      return JSON.parse(localStorage.getItem('baseWakalaIndex') || '[]');
    } catch {
      return [];
    }
  })();
  const tillsList: any[] = (() => {
    try {
      return JSON.parse(localStorage.getItem('tillsList') || '[]');
    } catch {
      return [];
    }
  })();

  const resolver = buildMsisdnOwnerResolver(baseWakalaIndex, owners, tillsList);
  const uploadMeta = new Map<string, string>();
  readWeeklyKpiHistory().forEach(h => {
    if (h?.reportingWeek) uploadMeta.set(h.reportingWeek, h.uploadDate || '');
  });

  const rules = getActivityRules();
  const ruleMode = `${rules.mode}:transactions+amount`;
  const summaries = (await listWeekSummaries())
    .slice()
    .sort((a, b) => weekNumberOf(a.week) - weekNumberOf(b.week));

  // A week is recomputed only when its rows, the registries that attribute
  // them, or the rules changed since it was last computed, on any device (the
  // series and each entry's fingerprint sync with the workspace); otherwise
  // its stored result is reused and its rows are not downloaded.
  const inputs = signatureOf(
    [
      STATS_VERSION,
      // Only what attribution reads: live figures on owners (served float,
      // last sync time) change often and never change a week's result.
      JSON.stringify(
        owners.map(o => [o?.id, o?.name, (o as any)?.nameAliases ?? null, (o as any)?.assignedTills ?? null]),
      ),
      localStorage.getItem('baseWakalaIndex') || '',
      localStorage.getItem('tillsList') || '',
      JSON.stringify([rules.threshold, rules.amountThreshold, rules.servedTxnThreshold, rules.mode, rules.penaltyRate]),
    ].join('\u0000'),
  );
  const reuse = !recomputeAll;
  recomputeAll = false;
  const stored = new Map(readWeeklyStatsHistory().map(e => [e.reportingWeek, e]));
  const fingerprints: Record<string, string> = {};
  const reused: WeeklyStatsEntry[] = [];
  const ordered: string[] = [];
  for (const summary of summaries) {
    const fingerprint = `${summary.fingerprint}|${inputs}`;
    fingerprints[summary.week] = fingerprint;
    const entry = stored.get(summary.week);
    if (reuse && entry && entry.sourceFingerprint === fingerprint) {
      reused.push({ ...entry, uploadedAt: uploadMeta.get(summary.week) || entry.uploadedAt });
    } else {
      ordered.push(summary.week);
    }
  }

  // Changed weeks download a few at a time instead of one after another.
  const rowsByWeek: any[][] = new Array(ordered.length);
  for (let i = 0; i < ordered.length; i += WEEK_CONCURRENCY) {
    await Promise.all(
      ordered.slice(i, i + WEEK_CONCURRENCY).map(async (week, j) => {
        rowsByWeek[i + j] = await loadWeeklyRows(week);
      }),
    );
  }

  const computed: WeeklyStatsEntry[] = [];
  const statusWrites: { week: string; reportingMonth: string; evaluations: any[] }[] = [];
  ordered.forEach((week, index) => {
    const rows = rowsByWeek[index] ?? [];
    const stats = computeWeeklyStats(rows, resolver, rules);
    if (!stats) return;
    const { evaluations, ...entry } = stats;
    const reportingMonth =
      rows.find((r: any) => r?.reportingMonth)?.reportingMonth || monthFromWeek(week);
    computed.push({
      reportingWeek: week,
      reportingMonth,
      uploadedAt: uploadMeta.get(week) || '',
      ...entry,
      sourceFingerprint: fingerprints[week],
    });
    statusWrites.push({
      week,
      reportingMonth,
      evaluations: evaluations.map(e => ({
        msisdn: e.msisdn,
        ownerId: e.ownerId,
        ownerName: e.ownerName,
        cashInTxns: e.cashInTxns,
        cashOutTxns: e.cashOutTxns,
        totalTxns: e.totalTxns,
        totalValue: e.totalValue,
        isActive: e.isActive,
        isServed: e.isServed,
        cpServicingVal: e.cpValue,
        iopValue: e.iopValue,
      })),
    });
  });

  // Record the status that applied in each week so historical reports keep
  // it, instead of re-reading today's status. Off the critical path, and
  // only for weeks whose result changed since this device last recorded it.
  void recordWeeklyStatuses(statusWrites, rules.threshold, ruleMode);

  const merged = mergeWeeklyHistory(readWeeklyStatsHistory(), [...reused, ...computed]);
  try {
    localStorage.setItem(WEEKLY_STATS_KEY, JSON.stringify(merged));
  } catch {
    /* cache write must never break the UI */
  }
  console.info(
    `[load] weekly history: ${reused.length} weeks reused, ${ordered.length} recomputed in ${((performance.now() - started) / 1000).toFixed(1)}s`,
  );
  return merged;
}
