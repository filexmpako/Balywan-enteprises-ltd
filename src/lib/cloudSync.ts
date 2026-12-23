/**
 * Cloud sync layer.
 *
 * Postgres is the system of record. localStorage remains a write-through
 * cache for collections/documents (queuing writes while offline); Daily MGT
 * transactions have no local cache at all and are always read live from the
 * server.
 */
import {
  COLLECTION_KEYS,
  DOCUMENT_KEYS,
  SERVER_MANAGED_KEYS,
  changedCollectionItems,
  collectionIds,
  mergeCollectionItems,
} from './hasidadi/collections';
import { fetchWorkspace, saveCollection, saveDocument } from './hasidadi.functions';
import { CLOUD_HYDRATED_EVENT, REGISTRIES_CHANGED_EVENT } from './cloudSyncEvents';

/** Lists that decide who a transaction or wakala belongs to. */
const REGISTRY_KEYS = new Set(['ownersList', 'tillsList', 'saTillRegistry', 'baseWakalaIndex']);

const QUEUE_KEY = 'hasidadi_sync_queue';
// Float requests and loans are saved per record through their own server
// functions, never pushed from the cache.
const SYNCED = new Set<string>(
  [...COLLECTION_KEYS, ...(DOCUMENT_KEYS as readonly string[])].filter((k) => !SERVER_MANAGED_KEYS.has(k)),
);

let installed = false;
let suspended = false;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let inFlight = 0;
/** Rows this device removed from a collection since its last push, per key. */
const pendingRemovals = new Map<string, Set<string>>();
/**
 * Rows this device changed since its last push, per key; null when the list
 * has position-based ids and must be sent whole.
 */
const pendingChanges = new Map<string, any[] | null>();

/**
 * A write that could not be sent yet, and the signed-in user who made it.
 * `removedIds` are the rows this device deleted: the server deletes only
 * those, never rows that are merely missing from an out-of-date copy.
 * `partial`: `value` holds only the rows this device changed.
 */
type QueueEntry = {
  key: string;
  kind: 'collection' | 'document';
  value: string;
  userId?: string;
  removedIds?: string[];
  partial?: boolean;
};

function readQueue(): QueueEntry[] {
  try {
    const queue: QueueEntry[] = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
    // Drop whole-list writes for per-record collections, and writes queued by
    // older versions without their author (they cannot be replayed safely).
    return queue.filter((q) => !SERVER_MANAGED_KEYS.has(q.key) && Boolean(q.userId));
  } catch {
    return [];
  }
}

function writeQueue(entries: QueueEntry[]) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(entries.slice(-200)));
}

function enqueue(entry: QueueEntry) {
  const queue = readQueue();
  // A newer write of the same list replaces the queued one, but must keep the
  // deletions that one carried (unless the newer list has the row again).
  const older = queue.find((q) => q.key === entry.key);
  if (older && entry.kind === 'collection' && entry.partial) {
    // Two partial saves combine row by row; a queued whole list is replaced
    // by this device's current whole list.
    entry = older.partial
      ? { ...entry, value: JSON.stringify(mergeCollectionItems(entry.key, JSON.parse(older.value), JSON.parse(entry.value))) }
      : { ...entry, value: localStorage.getItem(entry.key) ?? entry.value, partial: false };
  }
  if (older?.removedIds?.length && entry.kind === 'collection') {
    const kept = new Set(collectionIds(entry.key, JSON.parse(entry.value)));
    const merged = new Set([...(entry.removedIds || []), ...older.removedIds.filter((id) => !kept.has(id))]);
    entry = { ...entry, removedIds: Array.from(merged) };
  }
  writeQueue([...queue.filter((q) => q.key !== entry.key), entry]);
}

async function currentUserId(): Promise<string | null> {
  try {
    const { supabase } = await import('@/integrations/supabase/client');
    const { data } = await supabase.auth.getSession();
    return data.session?.user?.id ?? null;
  } catch {
    return null;
  }
}

async function hasSession(): Promise<boolean> {
  try {
    const { supabase } = await import('@/integrations/supabase/client');
    const { data } = await supabase.auth.getSession();
    return Boolean(data.session?.access_token);
  } catch {
    return false;
  }
}

/**
 * Daily MGT transactions have no local cache to warm — every consumer
 * (dashboard, KPI Reports, Targets, ...) reads straight from Postgres. This
 * just tells mounted views to re-fetch, via the same 'servicing-rows-updated'
 * signal they already listen for.
 */
function notifyDailyTransactionsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('servicing-rows-updated'));
}

async function push(entry: QueueEntry) {
  // No signed-in session => the protected server fn would 401. Keep the write
  // in the offline queue instead and let flushQueue retry after sign-in.
  if (!(await hasSession())) throw new Error('No active session; deferring sync');
  const parsed = JSON.parse(entry.value);
  if (entry.kind === 'collection') {
    await saveCollection({
      data: { key: entry.key, items: Array.isArray(parsed) ? parsed : [], removedIds: entry.removedIds ?? [] },
    });
  } else {
    await saveDocument({ data: { key: entry.key, value: parsed } });
  }
}

async function flushQueue(): Promise<void> {
  const queue = readQueue();
  if (!queue.length) return;
  const userId = await currentUserId();
  if (!userId) return;
  const remaining: QueueEntry[] = [];
  for (const entry of queue) {
    // A write is only ever sent as the user who made it. Another user's queued
    // write (e.g. an owner's, on a shared device) is dropped: replayed under a
    // staff login it would be saved with staff rights from that user's partial
    // copy of the data.
    if (entry.userId !== userId) continue;
    try {
      await push(entry);
    } catch {
      remaining.push(entry);
    }
  }
  writeQueue(remaining);
}

function schedulePush(key: string, value: string, removed: string[], changed: any[] | null) {
  const kind: QueueEntry['kind'] = COLLECTION_KEYS.includes(key) ? 'collection' : 'document';
  let removedIds: string[] | undefined;
  let sent = value;
  let partial = false;
  if (kind === 'collection') {
    // Several quick edits are sent as one push: carry every removal since the
    // last push, minus rows the latest list has again.
    const pending = pendingRemovals.get(key) ?? new Set<string>();
    removed.forEach((id) => pending.add(id));
    const kept = new Set(collectionIds(key, JSON.parse(value)));
    kept.forEach((id) => pending.delete(id));
    pendingRemovals.set(key, pending);
    removedIds = Array.from(pending);

    // ...and every row changed since the last push, minus rows since removed.
    const prior = pendingChanges.has(key) ? pendingChanges.get(key)! : [];
    const rows = prior === null || changed === null ? null : mergeCollectionItems(key, prior, changed);
    const live = rows && rows.filter((item) => kept.has(collectionIds(key, [item])[0]));
    pendingChanges.set(key, live);
    if (live) {
      if (!live.length && !removedIds.length) return;
      sent = JSON.stringify(live);
      partial = true;
    }
  }
  const entry: QueueEntry = { key, kind, value: sent, removedIds, partial };
  const existing = timers.get(key);
  if (existing) clearTimeout(existing);
  timers.set(
    key,
    setTimeout(async () => {
      timers.delete(key);
      pendingRemovals.delete(key);
      pendingChanges.delete(key);
      inFlight++;
      const userId = await currentUserId();
      try {
        await push(entry);
      } catch {
        if (userId) enqueue({ ...entry, userId });
      } finally {
        inFlight--;
      }
    }, 600),
  );
}

/** Resolves once every cached write made so far has been sent (or queued after failing). */
export async function whenSynced(): Promise<void> {
  while (timers.size > 0 || inFlight > 0) await new Promise((r) => setTimeout(r, 200));
}

/** Write-through: every cached mutation is mirrored to Postgres. */
export function installCloudSync() {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  const original = Storage.prototype.setItem;
  Storage.prototype.setItem = function patchedSetItem(key: string, value: string) {
    const local = this === window.localStorage && !suspended;
    const previous = local && SYNCED.has(key) ? this.getItem(key) : null;
    const registryChanged = local && REGISTRY_KEYS.has(key) && previous !== value;
    original.call(this, key, value);
    // A write of the value already stored (a view echoing the list back on
    // mount) is not an edit: pushing it would overwrite newer server rows with
    // this device's copy.
    if (local && SYNCED.has(key) && previous !== value) {
      try {
        // Rows this write took out of this device's own copy: the only rows
        // the server may delete for it.
        let removed: string[] = [];
        let changed: any[] | null = null;
        if (COLLECTION_KEYS.includes(key)) {
          const prev = previous ? JSON.parse(previous) : [];
          const next = JSON.parse(value);
          const nextIds = new Set(collectionIds(key, next));
          removed = collectionIds(key, prev).filter((id) => !nextIds.has(id));
          // Only the rows this write changed are sent (the whole list when its
          // ids are position-based).
          changed = changedCollectionItems(key, prev, next);
        }
        schedulePush(key, value, removed, changed);
      } catch {
        /* cache write must never break the UI */
      }
    }
    if (registryChanged) window.dispatchEvent(new Event(REGISTRIES_CHANGED_EVENT));
  };

  window.addEventListener('online', () => {
    void flushQueue();
  });
}

const LAST_SYNC_USER_KEY = 'hasidadi_last_sync_user';
let hydration: Promise<boolean> | null = null;

/**
 * True when this device's cache was last filled from the server for this
 * user, so their screens can open from it while a fresh copy downloads. A
 * cache filled for anyone else (or never) must not be shown to them.
 */
export function hasCacheFor(userId: string): boolean {
  if (typeof window === 'undefined' || !userId) return false;
  return localStorage.getItem(LAST_SYNC_USER_KEY) === userId && !!localStorage.getItem('hasidadi_last_sync');
}

/** Settles once the latest hydration finished (immediately when none has started). */
export function whenHydrated(): Promise<boolean> {
  return hydration ?? Promise.resolve(false);
}

/** Pulls the server state into the offline cache without echoing it back. */
export function hydrateFromCloud(): Promise<boolean> {
  const run = runHydration();
  hydration = run;
  return run;
}

async function runHydration(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const started = performance.now();
  try {
    const [workspace, userId] = await Promise.all([fetchWorkspace(), currentUserId()]);
    console.info(`[load] workspace downloaded in ${((performance.now() - started) / 1000).toFixed(1)}s`);
    suspended = true;
    for (const [key, items] of Object.entries(workspace.collections ?? {})) {
      localStorage.setItem(key, JSON.stringify(items));
    }
    for (const [key, value] of Object.entries(workspace.documents ?? {})) {
      if (value !== null && value !== undefined) localStorage.setItem(key, JSON.stringify(value));
    }
    localStorage.setItem('hasidadi_last_sync', new Date().toISOString());
    if (userId) localStorage.setItem(LAST_SYNC_USER_KEY, userId);
    else localStorage.removeItem(LAST_SYNC_USER_KEY);

    notifyDailyTransactionsChanged();

    // Views that read the cache at mount need to re-read once server data lands.
    window.dispatchEvent(new Event(CLOUD_HYDRATED_EVENT));
    return true;
  } catch (err) {
    console.warn('[cloudSync] hydration failed, continuing from offline cache', err);
    return false;
  } finally {
    suspended = false;
    void flushQueue();
  }
}

let realtimeDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Keeps an already-open session live: hydrateFromCloud() only runs at
 * sign-in, so a dashboard left open on one device would otherwise never see
 * a Daily MGT upload made from another device until the next sign-in or
 * reload. Subscribes to Postgres changes on daily_transaction_records and
 * tells mounted views to re-fetch, debounced so one multi-row upload
 * (persisted as chunked upserts) triggers a single refresh instead of many.
 *
 * Requires daily_transaction_records to be added to the supabase_realtime
 * publication (see the matching migration) — without that, this
 * subscription is inert and notifyDailyTransactionsChanged() still runs at
 * every sign-in via hydrateFromCloud().
 */
export async function subscribeToDailyTransactions(): Promise<() => void> {
  if (typeof window === 'undefined') return () => {};
  try {
    const { supabase } = await import('@/integrations/supabase/client');
    const channel = supabase
      .channel('daily-transaction-records-sync')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'daily_transaction_records' },
        () => {
          if (realtimeDebounceTimer) clearTimeout(realtimeDebounceTimer);
          realtimeDebounceTimer = setTimeout(() => {
            realtimeDebounceTimer = null;
            notifyDailyTransactionsChanged();
          }, 1000);
        },
      )
      .subscribe();

    return () => {
      if (realtimeDebounceTimer) {
        clearTimeout(realtimeDebounceTimer);
        realtimeDebounceTimer = null;
      }
      void supabase.removeChannel(channel);
    };
  } catch (err) {
    console.warn('[cloudSync] Could not subscribe to Daily MGT realtime updates', err);
    return () => {};
  }
}
