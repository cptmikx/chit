// This phone's own copy of each group's full chain (IndexedDB), so records survive the server. Never throws; when
// IndexedDB is missing or broken, the app simply runs without the copy. Callers bound the wait with within().
import type { SignedEvent } from "../src/core/types.ts";

const DB_NAME = "chit";
const STORE = "chains";

let dbp: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  dbp ??= new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbp;
}

/** Resolve with `p`, or with `fallback` after `ms`, whichever comes first. */
export function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    void p.then((v) => {
      clearTimeout(timer);
      resolve(v);
    });
  });
}

/** The events this phone saved for `group`, or null. */
export async function loadCopy(group: string): Promise<SignedEvent[] | null> {
  const db = await open();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(group);
      req.onsuccess = () => {
        const v = req.result as { events?: unknown } | undefined;
        resolve(v && Array.isArray(v.events) ? (v.events as SignedEvent[]) : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Save the verified chain for `group`. Resolves true once it is on disk. */
export async function saveCopy(group: string, events: SignedEvent[]): Promise<boolean> {
  const db = await open();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put({ events, saved_at: new Date().toISOString() }, group);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}
