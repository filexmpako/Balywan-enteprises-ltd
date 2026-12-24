import type { SupabaseClient } from '@supabase/supabase-js';
import {
  COLLECTIONS,
  DOCUMENT_KEYS,
  fromRow,
  getMapper,
  SERVER_MANAGED_KEYS,
  toRow,
  type CollectionMapper,
} from './collections';
import type { KvSnapshot } from './kv';
import { runWithSnapshot } from './engine-context.server';
import { resolveOwnerMatch } from '../../utils/ownerMatch';
import { normalizeMsisdn } from '../../utils/msisdn';

type DB = SupabaseClient<any, any, any>;

export interface Workspace {
  collections: Record<string, any[]>;
  documents: Record<string, any>;
}

/**
 * Reads every row of a table, page by page. The Data API caps a single
 * response at 1000 rows regardless of .limit(), so a Base Wakala file with
 * thousands of rows silently came back truncated before this paging existed.
 */
const PAGE_SIZE = 1000;
const PAGE_CONCURRENCY = 6;

/**
 * Counts the rows first, then fetches the pages in parallel (a few at a
 * time) instead of one round-trip after another. Rows added after the count
 * are still read: a full last page is followed by further pages until a
 * short one.
 */
export async function selectAll(
  supabase: DB,
  table: string,
  columns: string,
  orderBy: string,
  filter?: (q: any) => any,
): Promise<any[]> {
  const scoped = (q: any) => (filter ? filter(q) : q);
  const { count, error: countError } = await scoped(
    supabase.from(table).select(columns, { count: 'exact', head: true }),
  );
  if (countError) throw new Error(`${table}: ${countError.message}`);

  // Pages are only consistent in a fixed order: without one, Postgres may
  // return a row on two pages and skip another.
  const page = async (from: number): Promise<any[]> => {
    const { data, error } = await scoped(supabase.from(table).select(columns))
      .order(orderBy, { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    return data ?? [];
  };

  const starts: number[] = [];
  for (let from = 0; from < Math.max(count ?? 0, 1); from += PAGE_SIZE) starts.push(from);
  const pages: any[][] = new Array(starts.length);
  for (let i = 0; i < starts.length; i += PAGE_CONCURRENCY) {
    await Promise.all(
      starts.slice(i, i + PAGE_CONCURRENCY).map(async (from, j) => {
        pages[i + j] = await page(from);
      }),
    );
  }
  let next = starts[starts.length - 1] + PAGE_SIZE;
  while (pages[pages.length - 1].length === PAGE_SIZE) {
    pages.push(await page(next));
    next += PAGE_SIZE;
  }
  return pages.flat();
}

export async function loadCollection(supabase: DB, mapper: CollectionMapper): Promise<any[]> {
  const rows = await selectAll(supabase, mapper.table, '*', mapper.pk);
  return rows.map((row: any) => fromRow(mapper, row));
}

/**
 * Company-wide reference lists. Every signed-in user needs the whole list to
 * resolve tills and wakala to owners, so these may be read with a separate
 * (read-only, server-side) client instead of the owner-scoped one.
 */
const REFERENCE_KEYS = new Set(['saTillRegistry', 'tillsList', 'baseWakalaIndex']);

export async function loadWorkspace(supabase: DB, referenceClient?: DB): Promise<Workspace> {
  const collections: Record<string, any[]> = {};
  await Promise.all(
    COLLECTIONS.map(async (mapper) => {
      const client = referenceClient && REFERENCE_KEYS.has(mapper.key) ? referenceClient : supabase;
      collections[mapper.key] = await loadCollection(client, mapper);
    }),
  );

  const documents: Record<string, any> = {};
  const { data } = await supabase
    .from('app_settings')
    .select('key, value')
    .in('key', DOCUMENT_KEYS as unknown as string[]);
  for (const row of data ?? []) documents[row.key] = row.value;

  return { collections, documents };
}

/** Turns a workspace into the snapshot the shared engines read through kvGet. */
export function workspaceToSnapshot(ws: Workspace): KvSnapshot {
  const snapshot: KvSnapshot = {};
  for (const [key, value] of Object.entries(ws.collections)) snapshot[key] = JSON.stringify(value);
  for (const [key, value] of Object.entries(ws.documents)) snapshot[key] = JSON.stringify(value);
  return snapshot;
}

/**
 * Fills a missing owner_id from the row's owner name (exact name or alias,
 * case-insensitive). Rows are owner-scoped by owner_id in RLS, so a row with
 * only a name is invisible to that owner. Unknown names stay unassigned.
 */
async function fillOwnerIdsFromNames(supabase: DB, rows: Record<string, any>[]): Promise<void> {
  const nameOf = (row: Record<string, any>) =>
    row.owner_name ?? (row.extras && typeof row.extras === 'object' ? row.extras.assignedOwner : undefined);
  const needsFill = rows.some((row) => {
    const blankId = row.owner_id === null || row.owner_id === undefined || String(row.owner_id).trim() === '';
    return blankId && String(nameOf(row) ?? '').trim() !== '';
  });
  if (!needsFill) return;

  const owners = await selectAll(supabase, 'owners', 'owner_id, name, name_aliases', 'owner_id');
  const idByName = new Map<string, string>();
  const norm = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  for (const owner of owners) {
    const names = [owner.name, ...(Array.isArray(owner.name_aliases) ? owner.name_aliases : [])];
    for (const name of names) {
      const key = norm(name);
      if (key && !idByName.has(key)) idByName.set(key, String(owner.owner_id));
    }
  }

  for (const row of rows) {
    if (row.owner_id !== null && row.owner_id !== undefined && String(row.owner_id).trim() !== '') continue;
    const ownerId = idByName.get(norm(nameOf(row)));
    if (ownerId) row.owner_id = ownerId;
  }
}

async function clearUnresolvedBaseWakalaOwners(
  supabase: DB,
  rows: Record<string, any>[],
): Promise<void> {
  const referencedOwnerIds = Array.from(
    new Set(
      rows
        .map((row) => row.owner_id)
        .filter((ownerId) => ownerId !== null && ownerId !== undefined && String(ownerId).trim() !== '')
        .map((ownerId) => String(ownerId).trim()),
    ),
  );
  if (!referencedOwnerIds.length) return;

  const existingOwnerIds = new Set<string>();
  for (const ownerIds of chunk(referencedOwnerIds, 500)) {
    const { data, error } = await supabase.from('owners').select('owner_id').in('owner_id', ownerIds);
    if (error) throw new Error(`owners lookup: ${error.message}`);
    for (const owner of data ?? []) existingOwnerIds.add(String(owner.owner_id));
  }

  for (const row of rows) {
    if (row.owner_id === null || row.owner_id === undefined) continue;
    const sourceOwnerId = String(row.owner_id).trim();
    if (existingOwnerIds.has(sourceOwnerId)) continue;

    row.owner_id = null;
    row.extras = {
      ...(row.extras && typeof row.extras === 'object' ? row.extras : {}),
      sourceOwnerId,
    };
  }
}

/**
 * Saves a collection: upserts every item, then deletes only `removedIds`, the
 * rows the saving device itself removed. A device holding an out-of-date copy
 * (loaded before someone else added a row) must never delete rows it never
 * had, so nothing is pruned just for being absent from the list.
 */
export async function saveCollection(supabase: DB, key: string, items: any[], removedIds: string[] = []): Promise<number> {
  const mapper = getMapper(key);
  if (!mapper) throw new Error(`Unknown collection: ${key}`);
  if (SERVER_MANAGED_KEYS.has(key)) throw new Error(`${key} is saved per record, not as a whole list`);

  const rows = items.map((item, index) => toRow(mapper, item, index)).filter((r) => r[mapper.pk]);

  // A Base Wakala file may legitimately arrive before its owner roster. Keep
  // those rows unassigned instead of violating the FK; owner_name and the
  // source ID remain available for the later reconciliation pass.
  if (key === 'baseWakalaIndex') await clearUnresolvedBaseWakalaOwners(supabase, rows);
  if (REFERENCE_KEYS.has(key)) await fillOwnerIdsFromNames(supabase, rows);

  for (const batch of chunk(rows, 500)) {
    const { error } = await supabase.from(mapper.table).upsert(batch, { onConflict: mapper.pk });
    if (error) throw new Error(`${mapper.table} upsert: ${error.message}`);
  }

  const keepIds = new Set(rows.map((r) => String(r[mapper.pk])));
  const deleteIds = Array.from(new Set(removedIds.map(String))).filter((id) => id && !keepIds.has(id));
  for (const batch of chunk(deleteIds, 200)) {
    const { error: delError } = await supabase.from(mapper.table).delete().in(mapper.pk, batch);
    if (delError) throw new Error(`${mapper.table} delete: ${delError.message}`);
  }

  return rows.length;
}

export async function saveDocument(supabase: DB, key: string, value: any, userId?: string) {
  const { error } = await supabase
    .from('app_settings')
    .upsert({ key, value, updated_by: userId ?? null, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw new Error(`app_settings ${key}: ${error.message}`);
}

export async function appendAuditLog(
  supabase: DB,
  entry: {
    userId?: string;
    actorName?: string;
    action: string;
    entity?: string;
    details?: any;
    oldValue?: any;
    newValue?: any;
  },
) {
  const { error } = await supabase.from('audit_logs').insert({
    user_id: entry.userId ?? null,
    actor_name: entry.actorName ?? 'System',
    action_taken: entry.action,
    impacted_entity: entry.entity ?? null,
    meta_details: entry.details ?? null,
    old_value: entry.oldValue ?? null,
    new_value: entry.newValue ?? null,
  });
  if (error) throw new Error(`audit_logs: ${error.message}`);
}

const chunk = <T,>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

function periodOf(dateStr: string): string {
  const iso = (dateStr || '').slice(0, 10);
  return iso.length >= 7 ? iso.slice(0, 7) : new Date().toISOString().slice(0, 7);
}

export interface ClassifiedForStore {
  row: any;
  bucket: string;
  attributedOwnerId: string | null;
  attributedOwnerName: string | null;
  matchedVia: string;
  auditRecord: any;
}

/**
 * The daily_transaction_records rows for classified servicing rows.
 * `uploadId` is one id for a fresh upload, or one per row when existing rows
 * are re-stamped (each keeps the upload it came from).
 */
export async function buildTransactionRows(supabase: DB, uploadId: string | string[], classified: ClassifiedForStore[]) {
  // owner_id only drives RLS visibility: an owner must see every transaction
  // sent from their own tills (BASE, IOP and SA transfers alike), while
  // attributed_owner_id keeps who the volume is credited to. The servicing
  // owner is the audit record's ownerId; staff tills have none.
  const servicingIds = Array.from(
    new Set(
      classified
        .map(({ auditRecord }) => String(auditRecord?.ownerId ?? '').trim())
        .filter((id) => id && id !== 'UNASSIGNED'),
    ),
  );
  const knownOwnerIds = new Set<string>();
  for (const ids of chunk(servicingIds, 500)) {
    const { data, error } = await supabase.from('owners').select('owner_id').in('owner_id', ids);
    if (error) throw new Error(`owners lookup: ${error.message}`);
    for (const owner of data ?? []) knownOwnerIds.add(String(owner.owner_id));
  }
  const visibleOwnerId = (auditRecord: any, attributedOwnerId: string | null) => {
    const servicingId = String(auditRecord?.ownerId ?? '').trim();
    return knownOwnerIds.has(servicingId) ? servicingId : attributedOwnerId;
  };

  return classified.map(({ row, bucket, attributedOwnerId, attributedOwnerName, matchedVia, auditRecord }, i) => {
    const date = String(row['Servicing Date'] || '').slice(0, 10) || null;
    return {
      upload_id: Array.isArray(uploadId) ? uploadId[i] : uploadId,
      owner_id: visibleOwnerId(auditRecord, attributedOwnerId),
      wakala_id: null,
      transaction_ref: String(row['Transaction ID'] ?? ''),
      branch_msisdn: String(row['Branch_msisdn'] ?? ''),
      dest_msisdn: String(row['Dest_MSISDN'] ?? ''),
      reporting_date: date,
      reporting_period: periodOf(String(row['Servicing Date'] || '')),
      amount: Math.abs(Number(row['Volume (TZS)'] ?? 0)) || 0,
      bucket,
      matched_via: matchedVia,
      attributed_owner_id: attributedOwnerId,
      attributed_owner_name: attributedOwnerName,
      is_active: true,
      raw: row,
    };
  });
}

export async function upsertTransactionRows(supabase: DB, txRows: Record<string, any>[]) {
  for (const batch of chunk(txRows, 500)) {
    const { error } = await supabase
      .from('daily_transaction_records')
      .upsert(batch, { onConflict: 'transaction_ref,branch_msisdn' });
    if (error) throw new Error(`daily_transaction_records: ${error.message}`);
  }
}

/** Writes each transaction's audit record, replacing any earlier one for the same transaction. */
export async function replaceAuditRecords(supabase: DB, uploadId: string | string[], classified: ClassifiedForStore[]) {
  const auditRows = classified.map(({ row, bucket, matchedVia, auditRecord, attributedOwnerId, attributedOwnerName }, i) => ({
    upload_id: Array.isArray(uploadId) ? uploadId[i] : uploadId,
    reporting_period: periodOf(String(row['Servicing Date'] || '')),
    owner_id: attributedOwnerId,
    owner_name: attributedOwnerName,
    bucket,
    matched_via: matchedVia,
    transaction_ref: String(row['Transaction ID'] ?? ''),
    branch_msisdn: String(row['Branch_msisdn'] ?? ''),
    dest_msisdn: String(row['Dest_MSISDN'] ?? ''),
    amount: Math.abs(Number(row['Volume (TZS)'] ?? 0)) || 0,
    transaction_time: String(row['Servicing Timestamp'] ?? ''),
    details: auditRecord,
  }));

  // A re-uploaded transaction replaces its earlier audit record instead of
  // adding a second one: delete exact (transaction_ref, branch_msisdn) matches.
  for (const batch of chunk(auditRows, 200)) {
    const pairs = new Set(batch.map((r) => `${r.transaction_ref}|${r.branch_msisdn}`));
    const refs = Array.from(new Set(batch.map((r) => r.transaction_ref)));
    const branches = Array.from(new Set(batch.map((r) => r.branch_msisdn)));
    const existing = await selectAll(
      supabase,
      'classification_audit_records',
      'id, transaction_ref, branch_msisdn',
      'id',
      (q) => q.in('transaction_ref', refs).in('branch_msisdn', branches),
    );
    const staleIds = existing
      .filter((r: any) => pairs.has(`${r.transaction_ref}|${r.branch_msisdn}`))
      .map((r: any) => r.id);
    for (const ids of chunk(staleIds, 200)) {
      const { error } = await supabase.from('classification_audit_records').delete().in('id', ids);
      if (error) throw new Error(`classification_audit_records replace: ${error.message}`);
    }
  }

  for (const batch of chunk(auditRows, 500)) {
    const { error } = await supabase.from('classification_audit_records').insert(batch);
    if (error) throw new Error(`classification_audit_records: ${error.message}`);
  }
  return auditRows.length;
}

/** Persists classified servicing rows plus their immutable audit trail. */
export async function persistClassifiedRows(supabase: DB, uploadId: string, classified: ClassifiedForStore[]) {
  const txRows = await buildTransactionRows(supabase, uploadId, classified);
  await upsertTransactionRows(supabase, txRows);
  const auditRecords = await replaceAuditRecords(supabase, uploadId, classified);
  return { transactions: txRows.length, auditRecords };
}

export async function recordUpload(
  supabase: DB,
  upload: {
    uploadId: string;
    fileName: string;
    reportType: string;
    fileSize?: number;
    rowCount?: number;
    summary?: any;
    uploadedBy?: string;
    uploadedByName?: string;
    /** The uploaded rows: the archive is filed under the month most of them fall in. */
    rows?: any[];
  },
) {
  const months = new Map<string, number>();
  for (const row of upload.rows ?? []) {
    const date = String(row?.['Servicing Date'] || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) months.set(date.slice(0, 7), (months.get(date.slice(0, 7)) ?? 0) + 1);
  }
  const dataMonth = Array.from(months.entries()).sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))[0]?.[0];
  const { error } = await supabase.from('file_upload_archives').upsert(
    {
      upload_id: upload.uploadId,
      file_name: upload.fileName,
      report_type: upload.reportType,
      file_size: upload.fileSize ?? 0,
      status: 'Success',
      import_summary: upload.summary ?? null,
      reporting_period: dataMonth ?? new Date().toISOString().slice(0, 7),
      uploaded_by: upload.uploadedBy ?? null,
      uploaded_by_name: upload.uploadedByName ?? 'System',

    },
    { onConflict: 'upload_id' },
  );
  if (error) throw new Error(`file_upload_archives: ${error.message}`);
}

/**
 * First and last Daily MGT date and the months that have data, without
 * downloading the rows (RLS scopes owners to their own).
 */
export async function loadDailyDateRange(
  supabase: DB,
): Promise<{ earliest: string | null; latest: string | null; months: string[] }> {
  const edge = async (ascending: boolean): Promise<string | null> => {
    const { data, error } = await supabase
      .from('daily_transaction_records')
      .select('reporting_date')
      .eq('is_active', true)
      .not('reporting_date', 'is', null)
      .order('reporting_date', { ascending })
      .limit(1);
    if (error) throw new Error(`daily_transaction_records: ${error.message}`);
    return data?.[0]?.reporting_date ? String(data[0].reporting_date).slice(0, 10) : null;
  };
  const [earliest, latest] = await Promise.all([edge(true), edge(false)]);
  if (!earliest || !latest) return { earliest, latest, months: [] };

  const candidates: string[] = [];
  for (let y = Number(earliest.slice(0, 4)), m = Number(earliest.slice(5, 7)); ; ) {
    const month = `${y}-${String(m).padStart(2, '0')}`;
    candidates.push(month);
    if (month >= latest.slice(0, 7)) break;
    m === 12 ? ((m = 1), y++) : m++;
  }
  const counts = await Promise.all(
    candidates.map(async (month) => {
      const { count, error } = await supabase
        .from('daily_transaction_records')
        .select('record_id', { count: 'exact', head: true })
        .eq('is_active', true)
        .eq('reporting_period', month);
      if (error) throw new Error(`daily_transaction_records: ${error.message}`);
      return count ?? 0;
    }),
  );
  return { earliest, latest, months: candidates.filter((_, i) => counts[i] > 0) };
}

/**
 * Daily MGT rows of `period` sent TO one of the owner's tills (float they
 * received). Owners can read only rows stamped with their own owner id, which
 * is the sender's, so these are read with the privileged client after the
 * caller has been checked. Tills are the owner's the same way the app assigns
 * them (owner id on the till, else the till holder's name).
 */
export async function loadReceivedTransactions(admin: DB, ownerId: string, period: string): Promise<any[]> {
  const tillsMapper = getMapper('tillsList')!;
  const ownersMapper = getMapper('ownersList')!;
  const [tills, owners] = await Promise.all([loadCollection(admin, tillsMapper), loadCollection(admin, ownersMapper)]);
  const msisdns = runWithSnapshot({}, () =>
    tills
      .filter((t: any) => {
        if (t?.ownerId) return t.ownerId === ownerId;
        return resolveOwnerMatch(t?.assignedOwner, owners, 'Received Transactions').matchedOwner?.id === ownerId;
      })
      .map((t: any) => normalizeMsisdn(t.transactionTill))
      .filter(Boolean),
  );
  if (!msisdns.length) return [];
  const rows = await selectAll(admin, 'daily_transaction_records', 'raw, record_id', 'record_id', (q) =>
    q.eq('is_active', true).eq('reporting_period', period).in('dest_msisdn', msisdns),
  );
  return rows.map((r: any) => r.raw);
}

/** Owner-scoped MTD transaction read used by the KPI engines. */
export async function loadTransactions(supabase: DB, period?: string) {
  // RLS scopes owners to their own rows; only the raw column is read.
  const rows = await selectAll(supabase, 'daily_transaction_records', 'raw', 'record_id', (q) => {
    const s = q.eq('is_active', true);
    return period ? s.eq('reporting_period', period) : s;
  });
  return rows.map((r: any) => r.raw);
}

/**
 * A short fingerprint of the Daily MGT rows `loadTransactions` would return:
 * it changes when a row is added, removed, re-uploaded or re-attributed, so a
 * device holding a copy can tell it is current without downloading the rows.
 */
export async function transactionsFingerprint(supabase: DB, period?: string): Promise<string> {
  const rows = await selectAll(
    supabase,
    'daily_transaction_records',
    'record_id, upload_id, amount, bucket, owner_id, attributed_owner_id, matched_via',
    'record_id',
    (q) => {
      const s = q.eq('is_active', true);
      return period ? s.eq('reporting_period', period) : s;
    },
  );
  let hash = 0x811c9dc5;
  for (const r of rows) {
    const text = `${r.record_id}|${r.upload_id ?? ''}|${r.amount}|${r.bucket ?? ''}|${r.owner_id ?? ''}|${r.attributed_owner_id ?? ''}|${r.matched_via ?? ''};`;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return `${rows.length}:${(hash >>> 0).toString(36)}`;
}

/** Classification audit trail read — mirrors loadTransactions but returns the audit record shape (details), not the raw row. */
export async function loadClassificationAuditRecords(supabase: DB, period?: string) {
  const rows = await selectAll(
    supabase,
    'classification_audit_records',
    'details, reporting_period',
    'id',
    (q) => (period ? q.eq('reporting_period', period) : q),
  );
  return rows.map((r: any) => r.details);
}
