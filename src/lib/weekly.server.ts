/**
 * Server-only persistence for Weekly KPI servicing rows.
 *
 * Postgres is the system of record — IndexedDB keeps only an offline mirror,
 * so weekly data survives sign-out, cache clears and device changes.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeMsisdn } from '../utils/msisdn';
import { loadReportOwnerResolver } from './reportOwners.server';
import { selectAll } from './hasidadi/repo.server';

type DB = SupabaseClient<any, any, any>;

const TABLE = 'weekly_servicing_records';

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function num(value: any): number {
  if (value === undefined || value === null || value === '') return 0;
  const parsed = parseFloat(String(value).replace(/,/g, '').trim());
  return isNaN(parsed) ? 0 : parsed;
}

function pick(row: any, keys: string[]): any {
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null && row[k] !== '') return row[k];
  }
  const normalized = new Map(
    Object.keys(row).map((k) => [k.toLowerCase().replace(/[\s_-]+/g, ''), k]),
  );
  for (const k of keys) {
    const hit = normalized.get(k.toLowerCase().replace(/[\s_-]+/g, ''));
    if (hit && row[hit] !== undefined && row[hit] !== null && row[hit] !== '') return row[hit];
  }
  return undefined;
}

/** Merges two rows for the same MSISDN, keeping any "served" reading. */
function mergeRaw(a: any, b: any): any {
  const merged = { ...(a && typeof a === 'object' ? a : {}), ...(b && typeof b === 'object' ? b : {}) };
  const served = (row: any) =>
    Number(
      pick(row || {}, ['servicing_status', 'Servicing_Status', 'Servicing Status']) ?? NaN,
    ) === 1;
  if (served(a) || served(b)) merged.servicing_status = 1;
  return merged;
}

export interface WeeklyRowInput {
  reportingWeek: string;
  reportingMonth?: string;
  rows: any[];
  columns?: string[];
  uploadedBy?: string;
}

/** Replaces one reporting week with the freshly uploaded rows. */
export async function saveWeeklyRows(supabase: DB, input: WeeklyRowInput): Promise<number> {
  const week = String(input.reportingWeek || '').trim();
  if (!week) throw new Error('reportingWeek is required');

  // Deduplicate on MSISDN — the unique key of a weekly row.
  const byMsisdn = new Map<string, any>();
  let skipped = 0;
  (input.rows || []).forEach((raw: any, index: number) => {
    const msisdn = String(
      pick(raw, [
        'MSISDN',
        'msisdn',
        'MSISDN_NO',
        'MSISDN NO',
        'Msisdn No',
        'Agent_MSISDN',
        'Wakala_MSISDN',
        'phone',
        'Phone Number',
        'Mobile',
      ]) ?? '',
    ).trim();
    if (!msisdn) {
      // Keep the row instead of discarding it — it still carries servicing
      // values that belong in the week's totals.
      skipped += 1;
    }
    const key = normalizeMsisdn(msisdn) || `__norow_${index}`;
    const existing = byMsisdn.get(key);
    const txns = num(pick(raw, [
      'SA_Servicing_Txns', 'SA Servicing Txns', 'SA_Servicing_Transactions',
      'SA Servicing Transactions', 'servicing_txns', 'Servicing Transactions',
      'Transaction Count', 'Transactions', 'Txns',
    ]));
    const val = num(pick(raw, [
      'SA_Servicing_Val', 'SA Servicing Val', 'SA_Servicing_Value',
      'SA Servicing Value', 'servicing_val', 'Servicing Amount',
      'Transaction Amount', 'Volume', 'Amount', 'Value',
    ]));
    const statusRaw = pick(raw, ['Wakala_Status', 'Wakala Status', 'status']);
    const record = {
      reporting_week: week,
      reporting_month: input.reportingMonth || null,
      msisdn: key,
      owner_id: null as string | null,
      owner_name: String(pick(raw, ['Owner_Name', 'owner_name', 'Wakala Name', 'owner']) ?? '') || null,
      // Merging duplicates must never downgrade a reading: an active/served
      // value on any row for this MSISDN wins.
      wakala_status: Math.max(
        statusRaw === undefined || statusRaw === null ? 0 : Number(statusRaw) || 0,
        existing ? Number(existing.wakala_status) || 0 : 0,
      ),
      servicing_txns: existing ? Number(existing.servicing_txns) + txns : txns,
      servicing_val: existing ? Number(existing.servicing_val) + val : val,
      raw: existing ? mergeRaw(existing.raw, raw) : raw,
      uploaded_by: input.uploadedBy ?? null,
    };
    byMsisdn.set(key, record);
  });
  if (skipped > 0) console.warn(`[weekly] ${skipped} row(s) had no MSISDN column value`);

  const records = Array.from(byMsisdn.values());

  // Stamp each row with the owner the app attributes it to (same resolver),
  // so owner-scoped RLS reads match what the app shows.
  const ownerOf = await loadReportOwnerResolver(supabase);
  for (const r of records) r.owner_id = ownerOf(r.msisdn);

  const { error: delError } = await supabase.from(TABLE).delete().eq('reporting_week', week);
  if (delError) throw new Error(`${TABLE} clear: ${delError.message}`);

  for (const batch of chunk(records, 500)) {
    const { error } = await supabase.from(TABLE).insert(batch);
    if (error) throw new Error(`${TABLE} insert: ${error.message}`);
  }

  return records.length;
}

export async function loadWeeklyRows(supabase: DB, reportingWeek?: string): Promise<any[]> {
  // Paginated (in parallel): a single capped select silently truncated large weeks.
  const data = await selectAll(supabase, TABLE, '*', 'id', (q) =>
    reportingWeek ? q.eq('reporting_week', reportingWeek) : q,
  );
  return (data ?? []).map((r: any) => ({
    ...(r.raw && typeof r.raw === 'object' ? r.raw : {}),
    MSISDN: r.msisdn,
    Owner_Name: r.owner_name || '',
    ownerId: r.owner_id || '',
    Wakala_Status: r.wakala_status,
    SA_Servicing_Txns: Number(r.servicing_txns) || 0,
    SA_Servicing_Val: Number(r.servicing_val) || 0,
    reportingWeek: r.reporting_week,
    reportingMonth: r.reporting_month || '',
  }));
}

export interface WeekSummary {
  week: string;
  /** Every reporting_month label the week's rows carry. */
  months: string[];
  rows: number;
  /** Changes whenever the week's rows are replaced or re-attributed. */
  fingerprint: string;
}

/**
 * One entry per stored week, read from a few light columns only, so callers
 * can tell which weeks changed without downloading their rows.
 */
export async function listWeekSummaries(supabase: DB): Promise<WeekSummary[]> {
  const rows = await selectAll(supabase, TABLE, 'id, reporting_week, reporting_month, owner_id', 'id');
  const byWeek = new Map<string, { months: Set<string>; rows: number; hash: number }>();
  for (const r of rows) {
    const week = r.reporting_week;
    if (!week) continue;
    let entry = byWeek.get(week);
    if (!entry) byWeek.set(week, (entry = { months: new Set(), rows: 0, hash: 0x811c9dc5 }));
    if (r.reporting_month) entry.months.add(String(r.reporting_month));
    entry.rows++;
    // FNV-1a over each row's id and owner, in id order.
    const text = `${r.id}:${r.owner_id ?? ''};`;
    for (let i = 0; i < text.length; i++) {
      entry.hash ^= text.charCodeAt(i);
      entry.hash = Math.imul(entry.hash, 0x01000193);
    }
  }
  return Array.from(byWeek, ([week, e]) => ({
    week,
    months: Array.from(e.months),
    rows: e.rows,
    fingerprint: `${e.rows}:${(e.hash >>> 0).toString(36)}`,
  }));
}

export async function deleteWeeklyRows(supabase: DB, reportingWeek: string): Promise<void> {
  const { error } = await supabase.from(TABLE).delete().eq('reporting_week', reportingWeek);
  if (error) throw new Error(`${TABLE} delete: ${error.message}`);
}
