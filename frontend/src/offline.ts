// Offline use, page side (the worker is frontend/sw.js; see docs/offline.md). Offline use is off
// until the user turns it on in Settings → Offline Use, per browser: only then is the worker
// registered. This file starts and stops it, knows which PDFs it has saved, tells whether Synapse
// can be reached, shows a small pill while it cannot, and asks the worker to send annotation changes
// made meanwhile. The viewer imports it too, so it has no other dependencies.

const KEY = 'zc.offline';
const CACHE = 'synapse-offline-v1';   // as in sw.js
export const OFFLINE_EVENT = 'zc:offline';   // reachability, the setting or the saved files changed

type OutboxMsg = { type: 'outbox'; waiting: number; refusedTotal?: number; sent?: number; refused?: number };
type DoneMsg = { type: 'keep-done'; id: number; done: number; failed: number };
type ReachMsg = { type: 'reach'; up: boolean; signedOut?: boolean };
type SignedOutMsg = { type: 'signed-out' };
/** Synapse signed this device out (401): its saved copy of the library was deleted (sw.js). */
export const SIGNED_OUT_EVENT = 'zc:offline-signed-out';

/** Statuses that mean Synapse itself did not answer: no connection (0), or a proxy in front of it
 *  (Cloudflare Tunnel answers 502/530 while Synapse is stopped, 524 when it is too slow). As in sw.js. */
export function unreachableStatus(s: number | null | undefined): boolean {
  return s === 0 || s === 502 || s === 503 || s === 504 || (typeof s === 'number' && s >= 520 && s <= 530);
}

/** True for an error that means Synapse could not be reached (not an answer it gave, and not a bug).
 *  It also tells this page so (``markUnreachable``): calls that do not pass through the worker (note
 *  saves, changes sent later) would otherwise leave the page believing Synapse answers, and nothing
 *  would ask again when it does. */
export function unreachable(e: unknown): boolean {
  const down = unreachableStatus((e as { status?: number } | null)?.status);
  if (down) markUnreachable();
  return down;
}

/** Synapse did not answer a call of this page: the pill says so, and the page asks again every
 *  15 s; once it answers, what waits is sent (offlineSync.ts, on OFFLINE_EVENT). */
export function markUnreachable(): void {
  if (!offlineEnabled() || !serverUp) return;
  serverUp = false;
  refresh();
  changed();
  window.clearTimeout(probe);
  probe = window.setTimeout(checkServer, 15000);
}

/** A refusal that may go away by itself: Synapse unreachable, busy or failing, or this device
 *  signed out (it signs in again). A queued change answered so waits; any other refusal is final. */
export function tryAgainLater(e: unknown): boolean {
  const s = (e as { status?: number } | null)?.status;
  return unreachable(e) || s === 401 || s === 403 || s === 408 || s === 429 || (typeof s === 'number' && s >= 500);
}

const inFrame = typeof window !== 'undefined' && window.top !== window;   // the viewer runs in an iframe: the main page shows the pill
let waiting = 0;
let refusedTotal = 0;
let signedOut = false;
let serverUp = true;
let saved = new Set<string>();
let pill: HTMLElement | null = null;
let probe: number | undefined;
const asked = new Map<number, (r: { done: number; failed: number }) => void>();
let nextId = Math.floor(Math.random() * 1e9);   // several windows may ask the same worker

export const offlineSupported = (): boolean => typeof window !== 'undefined' && 'serviceWorker' in navigator && window.isSecureContext && 'caches' in window;

export function offlineEnabled(): boolean {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}

/** True while Synapse cannot be reached and the saved copies are what the app shows. */
export const offlineNow = (): boolean => offlineEnabled() && (!navigator.onLine || !serverUp);

/** Whether the PDF at ``url`` (as the app opens it, e.g. ``/pdfs/x.pdf``) is saved for offline use. */
export const pdfSaved = (url: string): boolean => saved.has(url);

export const changesWaiting = (): number => waiting;
/** Annotation changes Synapse refused, kept for the user to retry or discard (sw.js ``refused``). */
export const changesRefused = (): number => refusedTotal;
/** Synapse answered 401: this device has to sign in again before the changes made offline go in. */
export const signInNeeded = (): boolean => signedOut;

/** Changes made offline that wait elsewhere (notes, plugins, the library): offlineSync.ts counts
 *  them, for the pill; this module does not import those. */
let otherWaiting = (): number => 0;
export function setWaitingCounter(fn: () => number): void { otherWaiting = fn; }

const PDF_PATH = /^\/pdfs\/|^\/api\/attachments\/\d+\/remote$|^\/api\/note-pdfs\/\d+\/file$/;   // as PDF in sw.js
/** How many PDFs are saved for offline use. */
export const savedPdfCount = (): number => [...saved].filter((u) => PDF_PATH.test(u)).length;

const changed = () => window.dispatchEvent(new Event(OFFLINE_EVENT));

/** Reads which files the worker has saved. */
export async function refreshSaved(): Promise<void> {
  if (!offlineEnabled()) { saved = new Set(); changed(); return; }   // opening the cache would create it again
  try {
    const cache = await caches.open(CACHE);
    saved = new Set((await cache.keys()).map((r) => { const u = new URL(r.url); return u.pathname + u.search; }));
  } catch { saved = new Set(); }
  changed();
}

function show(text: string | null): void {
  if (inFrame) return;
  if (!text) { pill?.remove(); pill = null; return; }
  if (!pill) {
    pill = document.createElement('div');
    pill.className = 'zc-offline-pill';
    pill.setAttribute('role', 'status');
    document.body.appendChild(pill);
  }
  pill.textContent = text;
}

export function refreshPill(): void {
  if (!offlineEnabled()) { show(null); return; }
  const n = waiting + otherWaiting();
  const w = n ? ` · ${n} change${n === 1 ? '' : 's'} waiting` : '';
  if (signedOut) show(`Synapse signed this device out: sign in again to send what you changed offline${w}`);
  else if (offlineNow()) show(`${navigator.onLine ? 'Synapse can’t be reached' : 'Offline'} — saved papers still open${w}`);
  else if (n) show(`Sending${w}…`);
  else show(null);
}
const refresh = refreshPill;

function post(msg: unknown): void {
  void tellWorker(msg);
}

/** Sends the worker a message even before it controls this page (right after registering). */
export async function tellWorker(msg: unknown): Promise<void> {
  if (!offlineEnabled()) return;   // `ready` never settles once the worker is gone
  // The registration's worker, not the page's controller: after turning offline use off and on
  // again, the page is still controlled by the old worker, which no longer saves anything.
  const reg = await navigator.serviceWorker.ready;
  (reg.active || navigator.serviceWorker.controller)?.postMessage(msg);
}

/** Asks the worker to save ``urls`` (it fetches them itself) and resolves with how many it could. */
export function saveFiles(urls: string[], refreshAll = false): Promise<{ done: number; failed: number }> {
  if (!urls.length || !offlineEnabled()) return Promise.resolve({ done: 0, failed: 0 });
  const id = nextId++;
  return new Promise((resolve) => {
    asked.set(id, resolve);
    tellWorker({ keep: urls, id, refresh: refreshAll });
  });
}

/** Forgets saved files of ``kinds`` (sw.js ``prune``) that are not in ``allowed``. */
export const pruneFiles = (allowed: string[], kinds: ('pdf' | 'item' | 'list')[] = ['pdf']): Promise<void> => tellWorker({ prune: allowed, kinds });

/** Saves ``data`` as the answer to ``url`` (papers read in a batch are saved one by one, as the app reads them). */
export async function putSaved(entries: [string, unknown][]): Promise<void> {
  if (!offlineEnabled() || signedOut || !entries.length) return;
  const c = await caches.open(CACHE);
  for (const [url, data] of entries) {
    await c.put(url, new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
}

/** Synapse's answer as saved here, or null. */
export async function readSaved<T>(url: string): Promise<T | null> {
  if (!offlineEnabled()) return null;
  try { const hit = await (await caches.open(CACHE)).match(url); return hit ? await hit.json() as T : null; } catch { return null; }
}

/** Asks the worker to delete the saved copies of ``urls``. */
export function forgetFiles(urls: string[]): Promise<void> {
  if (!urls.length || !offlineEnabled()) return Promise.resolve();
  const id = nextId++;
  return new Promise((resolve) => {
    asked.set(id, () => resolve());
    tellWorker({ forget: urls, id });
  });
}

function checkServer(): void {
  // /sw.js is never answered from the saved copies, so this asks the server itself.
  const again = () => { window.clearTimeout(probe); probe = window.setTimeout(checkServer, 15000); };
  if ((serverUp && !signedOut) || !offlineEnabled()) return;
  fetch('/sw.js', { method: 'HEAD', cache: 'no-store' })
    .then((r) => {
      if (r.status === 401) { deviceSignedOut(); again(); return; }
      if (r.ok) { serverUp = true; signedOut = false; changed(); refresh(); post('flush'); } else again();
    })
    .catch(again);
}

/** Says once that Synapse refused annotation changes made offline (they wait in Settings → Offline Use). */
let onRefused = (n: number): void => { console.warn(`[offline] ${n} annotation change(s) refused`); };
export function setRefusedNotice(fn: (n: number) => void): void { onRefused = fn; }

function onMessage(e: MessageEvent<OutboxMsg | DoneMsg | ReachMsg | SignedOutMsg>): void {
  const m = e.data;
  if (m?.type === 'outbox') {
    waiting = m.waiting;
    refusedTotal = m.refusedTotal ?? refusedTotal;
    refresh();
    changed();
    if (m.refused && !inFrame) onRefused(m.refused);
  } else if (m?.type === 'keep-done') {
    asked.get(m.id)?.({ done: m.done, failed: m.failed });
    asked.delete(m.id);
  } else if (m?.type === 'reach') {
    serverUp = m.up;
    if (m.signedOut !== undefined) signedOut = m.signedOut;
    refresh();
    changed();
    if (!m.up) { window.clearTimeout(probe); probe = window.setTimeout(checkServer, 15000); }
  } else if (m?.type === 'signed-out') {
    deviceSignedOut();
  }
}

/** Synapse answered 401 (sw.js, or api.ts for a call the worker does not see): the saved library is
 *  deleted; what was changed offline stays, to be sent once this device signs in again. */
export function deviceSignedOut(): void {
  if (!offlineEnabled()) return;
  signedOut = true;
  saved = new Set();
  void caches.delete(CACHE).catch(() => null);
  if (!inFrame) window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
  refresh();
  changed();
  window.clearTimeout(probe);
  probe = window.setTimeout(checkServer, 15000);   // signed in again: what waits is sent
}

let listening = false;

/** Registers the worker and starts listening to it. Call after the setting was turned on. */
export async function startOffline(): Promise<void> {
  if (!offlineSupported()) throw new Error('Offline use needs a secure page: https, or localhost.');
  if (!listening) {
    listening = true;
    navigator.serviceWorker.addEventListener('message', onMessage as EventListener);
    window.addEventListener('online', () => { refresh(); changed(); post('flush'); checkServer(); });
    window.addEventListener('offline', () => { void refreshSaved(); refresh(); });
  }
  await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  post('on');
  post('status');
  await refreshSaved();
  refresh();
}

/* ------------------------------------------------------------------ the annotation queue, for Settings */
/** An annotation change made offline: waiting in sw.js's outbox, or refused by Synapse. */
export interface AnnotationChange { seq: number; method: string; url: string; body: string | null; at: number; status?: number; why?: string }

function outboxDb(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open('synapse-offline', 2);   // as in sw.js
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
      if (!db.objectStoreNames.contains('refused')) db.createObjectStore('refused', { keyPath: 'seq' });
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}

async function outboxTx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await outboxDb();
  return new Promise((ok, no) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => { db.close(); ok(req ? req.result : undefined); };
    t.onerror = () => { db.close(); no(t.error); };
  });
}

/** The annotation changes waiting, and those Synapse refused. */
export async function annotationChanges(): Promise<{ waiting: AnnotationChange[]; refused: AnnotationChange[] }> {
  if (!offlineEnabled()) return { waiting: [], refused: [] };
  try {
    const [waitingNow, refusedNow] = await Promise.all([
      outboxTx<AnnotationChange[]>('outbox', 'readonly', (s) => s.getAll()), outboxTx<AnnotationChange[]>('refused', 'readonly', (s) => s.getAll())]);
    return { waiting: waitingNow || [], refused: refusedNow || [] };
  } catch { return { waiting: [], refused: [] }; }
}

/** A refused annotation change is sent once more (at the end of the queue), or forgotten. */
export async function retryAnnotationChange(seq: number, again: boolean): Promise<void> {
  const r = (await outboxTx<AnnotationChange>('refused', 'readonly', (s) => s.get(seq)));
  await outboxTx('refused', 'readwrite', (s) => s.delete(seq));
  if (again && r) {
    const { seq: _q, status: _s, why: _w, ...entry } = r as AnnotationChange & { refusedAt?: number };
    delete (entry as { refusedAt?: number }).refusedAt;
    await outboxTx('outbox', 'readwrite', (s) => s.add(entry));
    post('flush');
  }
  post('status');
}

export function setOfflineFlag(on: boolean): void {
  try { if (on) localStorage.setItem(KEY, '1'); else localStorage.removeItem(KEY); } catch { /* private mode */ }
}

/** Forgets everything offline use saved on this device: the worker, the saved files, the queue,
 *  what was remembered in this browser, and any save that was still running. */
export async function removeOfflineCopy(): Promise<void> {
  setOfflineFlag(false);
  serverUp = true; waiting = 0; refusedTotal = 0; signedOut = false; saved = new Set();
  window.clearTimeout(probe);
  for (const resolve of asked.values()) resolve({ done: 0, failed: 0 });   // a save in progress stops
  asked.clear();
  try {
    for (const reg of await navigator.serviceWorker.getRegistrations()) {
      reg.active?.postMessage('off');   // it keeps serving open pages until they close: it must stop saving
      await reg.unregister();
    }
  } catch { /* nothing registered */ }
  try { await caches.delete(CACHE); } catch { /* none */ }
  // the annotation queue; the notes (offlineNotes.ts); plugins' writes (plugins/offlineQueue.ts); the library's (offlineLibrary.ts)
  for (const db of ['synapse-offline', 'synapse-offline-notes', 'synapse-offline-plugins', 'synapse-offline-library']) {
    await new Promise<void>((done) => {
      try {
        const del = indexedDB.deleteDatabase(db);
        del.onsuccess = del.onerror = del.onblocked = () => done();
      } catch { done(); }
    });
  }
  try { for (const k of ['zc.offline.shell', 'zc.offline.synced', 'zc.offline.notes']) localStorage.removeItem(k); sessionStorage.removeItem('zc.offline.seeded'); } catch { /* private mode */ }
  refresh();
  changed();
}

/** Whether changes made offline wait in this browser (annotations, notes, plugins, the library),
 *  looking only at the databases that exist (opening one would create it). */
export async function anythingWaiting(): Promise<boolean> {
  const stores: Record<string, string[]> = {
    'synapse-offline': ['outbox', 'refused'], 'synapse-offline-notes': ['places'],
    'synapse-offline-plugins': ['queue'], 'synapse-offline-library': ['queue'],
  };
  let names: string[];
  try { names = (await indexedDB.databases()).map((d) => d.name || ''); } catch { return true; }   // cannot tell: assume so
  for (const name of names.filter((n) => n in stores)) {
    const n = await new Promise<number>((done) => {
      const r = indexedDB.open(name);
      r.onerror = () => done(1);
      r.onsuccess = () => {
        const db = r.result;
        const have = stores[name].filter((s) => db.objectStoreNames.contains(s));
        // kept notes count only with versions not yet in Synapse
        const notes = name === 'synapse-offline-notes' && db.objectStoreNames.contains('notes');
        if (!have.length && !notes) { db.close(); done(0); return; }
        const t = db.transaction([...have, ...(notes ? ['notes'] : [])], 'readonly');
        let total = 0;
        for (const s of have) { const c = t.objectStore(s).count(); c.onsuccess = () => { total += c.result; }; }
        if (notes) {
          const all = t.objectStore('notes').getAll();
          all.onsuccess = () => { total += (all.result as { versions?: unknown[]; conflict?: unknown; trashed?: number }[])
            .filter((x) => x.versions?.length || x.conflict || x.trashed).length; };
        }
        t.oncomplete = () => { db.close(); done(total); };
        t.onerror = () => { db.close(); done(1); };
      };
    });
    if (n) return true;
  }
  return false;
}

if (offlineEnabled()) {
  if (offlineSupported()) {
    startOffline().catch((e) => console.warn('[offline] service worker:', e));
  } else setOfflineFlag(false);
} else if (offlineSupported() && !inFrame) {
  // Off, with a worker still there: left by an earlier build or by turning this off elsewhere, it is
  // removed. But the switch lives in localStorage, which a browser can clear on its own: when changes
  // made offline still wait, offline use is turned back on instead of deleting them.
  navigator.serviceWorker.getRegistrations().then(async (regs) => {
    if (!regs.length) return;
    if (await anythingWaiting()) {
      setOfflineFlag(true);
      await startOffline();
      window.dispatchEvent(new Event(OFFLINE_EVENT));
      console.warn('[offline] offline use was turned back on: changes made offline still wait to be sent');
    } else void removeOfflineCopy();
  }).catch(() => null);
}

export {};
