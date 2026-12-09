// Plugins' writes made while Synapse could not be reached (plugin API 1.16, docs/plugins.md#offline-use).
// A plugin whose manifest says ``"offline": {"queue": true}`` passes ``{ offline: () => answer }`` to
// a write: when Synapse cannot be reached, the write is kept here (IndexedDB) and the plugin gets
// that answer at once. Once Synapse answers again they are sent in order, with the time they were
// made (``X-Synapse-Offline``); the plugin's route merges them. A 409 with ``conflict`` asks the
// user: Keep mine sends ``conflict.retry`` again with ``X-Synapse-Offline-Force``. A final refusal
// (400, 404, 422…) sets the write aside and says so (Settings → Offline Use lists it, to retry or
// discard); no answer, a server error, 408/429 or a sign-in needed (401/403) leaves it and the rest
// for later, in order.
import { type ApiError, api } from '../api.js';
import { offlineEnabled, tryAgainLater } from '../offline.js';
import { openDialog } from '../ui/dialog.js';
import { toast } from '../ui/toast.js';
import { escapeHtml } from '../util.js';

const DB = 'synapse-offline-plugins';
/** The writes waiting (or set aside) changed. */
export const PLUGINS_QUEUE_EVENT = 'zc:offline-plugins';
const changed = () => window.dispatchEvent(new Event(PLUGINS_QUEUE_EVENT));
const STORE = 'queue';
const REFUSED = 'refused';
export type WriteMethod = 'POST' | 'PATCH' | 'PUT' | 'DELETE';
export interface QueuedWrite { seq?: number; plugin: string; method: WriteMethod; path: string; body: unknown; at: number }
/** A write Synapse refused: kept aside, with why, until the user retries or discards it. */
export interface RefusedWrite extends QueuedWrite { status: number; why: string; refusedAt: number }

function idb(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'seq', autoIncrement: true });
      if (!db.objectStoreNames.contains(REFUSED)) db.createObjectStore(REFUSED, { keyPath: 'seq' });
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void, store = STORE): Promise<T | undefined> {
  const db = await idb();
  return new Promise((ok, no) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => { db.close(); ok(req ? req.result : undefined); };
    t.onerror = () => { db.close(); no(t.error); };
  });
}

let mem: QueuedWrite[] = [];
let refused: RefusedWrite[] = [];
let loaded: Promise<void> | null = null;
const synced = new Map<string, Set<() => void>>();

export function loadQueue(): Promise<void> {
  if (!offlineEnabled()) return Promise.resolve();
  loaded ||= Promise.all([tx<QueuedWrite[]>('readonly', (s) => s.getAll()), tx<RefusedWrite[]>('readonly', (s) => s.getAll(), REFUSED)])
    .then(([all, no]) => { mem = all || []; refused = no || []; }).catch(() => { loaded = null; });
  return loaded;
}

export async function queueWrite(w: QueuedWrite): Promise<void> {
  await loadQueue();
  const seq = await tx<IDBValidKey>('readwrite', (s) => s.add(w));
  mem.push({ ...w, seq: seq as number });
  changed();
}

/** A plugin's waiting writes, oldest first (so it can show them over the saved data). */
export function pendingWrites(plugin: string): QueuedWrite[] {
  return mem.filter((w) => w.plugin === plugin).map((w) => ({ ...w }));
}

export const queuedCount = (): number => mem.length;
/** Writes waiting, oldest first, and the ones Synapse refused (Settings → Offline Use). */
export const queuedWrites = (): QueuedWrite[] => mem.map((w) => ({ ...w }));
export const refusedWrites = (): RefusedWrite[] => refused.map((w) => ({ ...w }));

/** Sends a refused write once more (at the end of the queue), or forgets it. */
export async function retryRefused(seq: number, again: boolean): Promise<void> {
  await loadQueue();
  const w = refused.find((x) => x.seq === seq);
  if (!w) return;
  await tx('readwrite', (s) => s.delete(seq), REFUSED);
  refused = refused.filter((x) => x.seq !== seq);
  changed();
  if (again) {
    const { status: _s, why: _w, refusedAt: _r, seq: _q, ...write } = w;
    await queueWrite(write);
  }
}

/** Forgets a write still waiting (Settings → Offline Use → Discard). */
export async function discardQueued(seq: number): Promise<void> {
  await loadQueue();
  await tx('readwrite', (s) => s.delete(seq));
  mem = mem.filter((x) => x.seq !== seq);
  changed();
}

/** Called after a plugin's writes went in (it reloads what it shows). */
export function onSynced(plugin: string, fn: () => void): () => void {
  if (!synced.has(plugin)) synced.set(plugin, new Set());
  synced.get(plugin)!.add(fn);
  return () => synced.get(plugin)?.delete(fn);
}

/** What must go in before the plugins' writes: the notes' offline changes (offlineSync.ts sets it),
 *  since a task made offline may be shown in a note made offline. */
let before: () => Promise<void> = () => Promise.resolve();
export function setBeforeFlush(fn: () => Promise<void>): void { before = fn; }

let flushing: Promise<void> | null = null;
export function flushQueue(names: (id: string) => string = (id) => id): Promise<void> {
  flushing ||= before().catch(() => null).then(() => doFlush(names)).finally(() => { flushing = null; });
  return flushing;
}

async function doFlush(names: (id: string) => string): Promise<void> {
  await loadQueue();
  const done = new Set<string>();
  for (const w of [...mem]) {
    const headers = { 'X-Synapse-Offline': String(w.at) };
    try {
      await api.pluginRoute(w.plugin, w.method, w.path, w.body, undefined, undefined, headers);
    } catch (e) {
      if (tryAgainLater(e)) break;   // still away, failing or signed out: the rest waits, in order
      const err = e as ApiError;
      const c = (err.data as { conflict?: { message?: string; retry?: unknown } } | null)?.conflict;
      if (err.status === 409 && c) {
        const keep = await openDialog({
          title: `${names(w.plugin)}: changed in Synapse too`,
          subtitle: 'While you were offline, this was also changed in Synapse.',
          dismissable: false,
          render: (b) => { b.innerHTML = `<p style="margin:0">${escapeHtml(c.message || err.message)}</p>`; },
          buttons: [{ label: 'Keep the version in Synapse', value: 'theirs' }, { label: 'Keep mine', kind: 'primary', value: 'mine' }],
        });
        if (keep === 'mine' && c.retry) {
          try { await api.pluginRoute(w.plugin, w.method, w.path, c.retry, undefined, undefined, { ...headers, 'X-Synapse-Offline-Force': '1' }); } catch (e2) {
            if (tryAgainLater(e2)) break;
            await setAside(w, e2);
            toast(`${names(w.plugin)}: ${(e2 as Error).message}`, { type: 'error', timeout: 8000 });
            continue;
          }
        }
      } else {
        await setAside(w, err);
        toast(`${names(w.plugin)}: a change made offline was not accepted: ${err.message}. It waits in Settings → Offline Use.`, { type: 'error', timeout: 10000 });
        done.add(w.plugin);
        continue;
      }
    }
    await tx('readwrite', (s) => s.delete(w.seq!));
    mem = mem.filter((x) => x.seq !== w.seq);
    done.add(w.plugin);
  }
  changed();
  for (const p of done) for (const fn of synced.get(p) || []) { try { fn(); } catch (e) { console.error(e); } }
}

async function setAside(w: QueuedWrite, e: unknown): Promise<void> {
  const r: RefusedWrite = { ...w, status: (e as ApiError).status ?? 0, why: (e as Error).message || String(e), refusedAt: Date.now() };
  await tx('readwrite', (s) => s.put(r), REFUSED);
  await tx('readwrite', (s) => s.delete(w.seq!));
  mem = mem.filter((x) => x.seq !== w.seq);
  refused.push(r);
}

/** Deletes every waiting write (offline use turned off). */
export async function removeQueue(): Promise<void> {
  mem = [];
  refused = [];
  loaded = null;
  await new Promise<void>((done) => {
    try {
      const del = indexedDB.deleteDatabase(DB);
      del.onsuccess = del.onerror = del.onblocked = () => done();
    } catch { done(); }
  });
}
