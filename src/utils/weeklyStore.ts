/**
 * Weekly KPI data access.
 *
 * Postgres is the only store. Within a session, the week list and each
 * week's rows are kept in memory so the dashboard's views share one download;
 * they are dropped whenever weekly data, registries or the workspace change.
 */
import {
  saveWeeklyServicingRows,
  fetchWeeklyServicingRows,
  fetchWeeklyWeeks,
} from "../lib/weekly.functions";
import type { WeekSummary } from "../lib/weekly.server";
import { unpackRows } from "../lib/rowPacking";
import { CLOUD_HYDRATED_EVENT, REGISTRIES_CHANGED_EVENT } from "../lib/cloudSyncEvents";

export type { WeekSummary };

let summariesCache: Promise<WeekSummary[]> | null = null;
const rowsCache = new Map<string, Promise<any[]>>();

/** Drops the in-memory week list and rows; the next read downloads again. */
export function invalidateWeeklyStore(): void {
  summariesCache = null;
  rowsCache.clear();
}

if (typeof window !== "undefined") {
  // Capture phase: cleared before the views that re-read on the same event.
  for (const event of [
    "weekly-kpi-updated",
    "people-reclassified",
    CLOUD_HYDRATED_EVENT,
    REGISTRIES_CHANGED_EVENT,
  ]) {
    window.addEventListener(event, invalidateWeeklyStore, { capture: true });
  }
}

export async function persistWeeklyServicing(
  reportingWeek: string,
  reportingMonth: string,
  rows: any[],
): Promise<{ saved: number; cloud: boolean }> {
  invalidateWeeklyStore();
  const res = await saveWeeklyServicingRows({
    data: { reportingWeek, reportingMonth, rows },
  });
  invalidateWeeklyStore();
  return { saved: res?.saved ?? rows.length, cloud: true };
}

/** One week's rows (shared by every caller until invalidated). */
export function loadWeeklyRows(reportingWeek: string): Promise<any[]> {
  let cached = rowsCache.get(reportingWeek);
  if (!cached) {
    const promise = fetchWeeklyServicingRows({ data: { reportingWeek } }).then((res) =>
      unpackRows(res?.packed),
    );
    rowsCache.set(reportingWeek, promise);
    promise.catch(() => {
      if (rowsCache.get(reportingWeek) === promise) rowsCache.delete(reportingWeek);
    });
    cached = promise;
  }
  return cached;
}

/** Every stored week, with the month(s) it covers and a fingerprint of its rows. */
export function listWeekSummaries(): Promise<WeekSummary[]> {
  if (!summariesCache) {
    const promise = fetchWeeklyWeeks().then((res) => res?.summaries ?? []);
    summariesCache = promise;
    promise.catch(() => {
      if (summariesCache === promise) summariesCache = null;
    });
  }
  return summariesCache;
}

/** The stored weeks, read fresh (used before replacing a week). */
export async function listStoredWeeks(): Promise<string[]> {
  try {
    const res = await fetchWeeklyWeeks();
    return res?.weeks ?? [];
  } catch {
    return [];
  }
}
