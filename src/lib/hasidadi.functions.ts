import { createServerFn } from '@tanstack/react-start';
import { requireSupabaseAuth } from '@/integrations/supabase/auth-middleware';

/**
 * Server functions for the Hasidadi platform.
 *
 * Every handler runs as the signed-in user, so Postgres RLS enforces the
 * owner-isolation rules (owners only ever see their own rows; staff see all).
 */

export const fetchWorkspace = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { loadWorkspace } = await import('./hasidadi/repo.server');
    // Owners need the full company reference lists (tills, SA tills, Base
    // Wakala Index) to see their own tills and wakala. Those are read-only
    // here; writes still go through the user's RLS-scoped client.
    let referenceClient: any;
    try {
      const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
      const { error } = await supabaseAdmin.from('sa_tills').select('till_msisdn', { head: true, count: 'exact' });
      if (!error) referenceClient = supabaseAdmin;
    } catch {
      referenceClient = undefined;
    }
    return loadWorkspace(context.supabase as any, referenceClient);
  });

export const saveCollection = createServerFn({ method: 'POST' })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { key: string; items: any[]; removedIds?: string[] }) => {
    if (!input || typeof input.key !== 'string' || !Array.isArray(input.items)) {
      throw new Error('Invalid collection payload');
    }
    const removedIds = Array.isArray(input.removedIds) ? input.removedIds.filter((id) => typeof id === 'string') : [];
    return { key: input.key, items: input.items, removedIds };
  })
  .handler(async ({ data, context }) => {
    const { saveCollection: save } = await import('./hasidadi/repo.server');
    const count = await save(context.supabase as any, data.key, data.items, data.removedIds);
    return { saved: count };
  });

export const saveDocument = createServerFn({ method: 'POST' })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { key: string; value: any }) => {
    if (!input || typeof input.key !== 'string') throw new Error('Invalid document payload');
    return input;
  })
  .handler(async ({ data, context }) => {
    const { saveDocument: save } = await import('./hasidadi/repo.server');
    // Shared settings/analytics documents are staff-writable only. Owners view
    // the same data, so a derived write from an owner session is skipped rather
    // than surfaced as a fatal RLS error.
    try {
      await save(context.supabase as any, data.key, data.value, context.userId);
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/row-level security/i.test(message)) return { ok: false, skipped: true as const };
      throw err;
    }
  });

/**
 * Authoritative ingestion: classification runs on the server against the
 * database registries, and the results are written to Postgres in one pass.
 */
export const ingestServicingRows = createServerFn({ method: 'POST' })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      rows: any[];
      fileName?: string;
      reportType?: string;
      fileSize?: number;
      uploadedByName?: string;
    }) => {
      if (!input || !Array.isArray(input.rows)) throw new Error('rows[] is required');
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const [{ loadWorkspace, workspaceToSnapshot, persistClassifiedRows, recordUpload, appendAuditLog: append }, { runWithSnapshot }, engine] =
      await Promise.all([
        import('./hasidadi/repo.server'),
        import('./hasidadi/engine-context.server'),
        import('../utils/classification'),
      ]);

    const supabase = context.supabase as any;
    const workspace = await loadWorkspace(supabase);
    const snapshot = workspaceToSnapshot(workspace);

    const classified = runWithSnapshot(snapshot, () =>
      engine.classifyServicingRows(
        data.rows,
        workspace.collections['saTillRegistry'] ?? [],
        workspace.collections['baseWakalaIndex'] ?? [],
        workspace.collections['tillsList'] ?? [],
        workspace.collections['ownersList'] ?? [],
      ),
    );
    const summary = engine.summarizeClassification(classified);

    const uploadId = `UPL-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    // The archive row must exist first: transactions and audit records carry an
    // upload_id foreign key back to it.
    await recordUpload(supabase, {
      uploadId,
      fileName: data.fileName || 'Daily_MGT_Report',
      reportType: data.reportType || 'Daily MGT',
      fileSize: data.fileSize,
      rowCount: data.rows.length,
      summary,
      uploadedBy: context.userId,
      uploadedByName: data.uploadedByName,
      rows: data.rows,
    });

    const counts = await persistClassifiedRows(supabase, uploadId, classified as any);

    await append(supabase, {
      userId: context.userId,
      actorName: data.uploadedByName,
      action: 'INGEST_MGT_TRANSACTIONS',
      entity: 'daily_transaction_records',
      details: { uploadId, ...counts, summary },
    });

    return { uploadId, summary, ...counts, classified };
  });

/** Daily MGT transaction read — Postgres is the only store, no local cache. */
/**
 * A month's Daily MGT rows (every month when no period is given), packed.
 * With `since` (the fingerprint of the copy the device already holds), the
 * rows are sent only when they changed.
 */
export const fetchTransactions = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .inputValidator((input?: { period?: string; since?: string }) => input ?? {})
  .handler(async ({ data, context }) => {
    const [{ loadTransactions, transactionsFingerprint }, { readerFor }, { packRows }] = await Promise.all([
      import('./hasidadi/repo.server'),
      import('./privilegedClient.server'),
      import('./rowPacking'),
    ]);
    const db = await readerFor(context.supabase as any, context.userId);
    // Fingerprint first: rows read after it are never older than it says.
    const fingerprint = await transactionsFingerprint(db, data?.period);
    if (data?.since && data.since === fingerprint) return { fingerprint, unchanged: true as const };
    const rows = await loadTransactions(db, data?.period);
    return { fingerprint, unchanged: false as const, packed: packRows(rows) };
  });

/**
 * Daily MGT rows of a month sent to one owner's tills. Staff, or the owner
 * themselves: RLS lets an owner read only rows their own tills sent.
 */
export const fetchReceivedTransactions = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { ownerId: string; period: string }) => {
    if (!input?.ownerId || typeof input.ownerId !== 'string') throw new Error('ownerId is required');
    if (!/^\d{4}-\d{2}$/.test(String(input.period || ''))) throw new Error('period must be YYYY-MM');
    return { ownerId: input.ownerId, period: input.period };
  })
  .handler(async ({ data, context }) => {
    const supabase = context.supabase as any;
    const [{ data: isStaff }, { data: ownsOwner }] = await Promise.all([
      supabase.rpc('is_staff', { _user_id: context.userId }),
      supabase.rpc('owns_owner', { _owner_id: data.ownerId }),
    ]);
    if (isStaff !== true && ownsOwner !== true) throw new Error("Not allowed to read this owner's transactions.");
    const [{ privilegedClient }, { loadReceivedTransactions }] = await Promise.all([
      import('./privilegedClient.server'),
      import('./hasidadi/repo.server'),
    ]);
    return loadReceivedTransactions(await privilegedClient(supabase), data.ownerId, data.period);
  });

/** Daily MGT date range and months with data, without the rows. */
export const fetchDailyDateRange = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { loadDailyDateRange } = await import('./hasidadi/repo.server');
    return loadDailyDateRange(context.supabase as any);
  });

/** Classification audit trail read — Postgres is the only store, no local cache. */
export const fetchClassificationAuditRecords = createServerFn({ method: 'GET' })
  .middleware([requireSupabaseAuth])
  .inputValidator((input?: { period?: string }) => input ?? {})
  .handler(async ({ data, context }) => {
    const { loadClassificationAuditRecords } = await import('./hasidadi/repo.server');
    return loadClassificationAuditRecords(context.supabase as any, data?.period);
  });
