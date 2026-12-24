/**
 * Large downloads kept on this device in IndexedDB (localStorage is too small
 * for a month of Daily MGT rows). Best effort: when IndexedDB is unavailable
 * every read misses and every write is dropped, so callers simply download.
 */
const DB_NAME = "hasidadi-device-cache";
const STORE = "entries";
/** The most entries kept; the least recently saved go first. */
const MAX_ENTRIES = 4;

interface Entry<T> {
  key: string;
  savedAt: number;
  value: T;
}

let opening: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  if (!opening) {
    opening = new Promise((resolve) => {
      try {
        if (typeof indexedDB === "undefined") return resolve(null);
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "key" });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return opening;
}

function run<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
  return open().then(
    (db) =>
      new Promise((resolve) => {
        if (!db) return resolve(null);
        try {
          const request = work(db.transaction(STORE, mode).objectStore(STORE));
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

export async function readDeviceCache<T>(key: string): Promise<T | null> {
  const entry = await run<Entry<T> | undefined>("readonly", (store) => store.get(key));
  return entry ? entry.value : null;
}

export async function writeDeviceCache<T>(key: string, value: T): Promise<void> {
  await run("readwrite", (store) =>
    store.put({ key, savedAt: Date.now(), value } satisfies Entry<T>),
  );
  const entries = (await run<Entry<unknown>[]>("readonly", (store) => store.getAll())) ?? [];
  const stale = entries.sort((a, b) => b.savedAt - a.savedAt).slice(MAX_ENTRIES);
  for (const entry of stale) await run("readwrite", (store) => store.delete(entry.key));
}

/** Empties the cache (on sign-out, so the next person on this device starts clean). */
export async function clearDeviceCache(): Promise<void> {
  await run("readwrite", (store) => store.clear());
}
