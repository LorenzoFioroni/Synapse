// The library while Synapse cannot be reached (docs/offline.md): changes to papers made offline
// (a field, tags, folders, moving to the trash and back) wait here, in order, in IndexedDB, and
// every list, paper and count the app reads shows them at once (``overlay``). Offline, any view
// (a folder, the trash, a smart folder) and any search is worked out from the saved library
// (librarySearch.ts). offlineSync.ts sends the changes once Synapse answers: a field changed in
// Synapse meanwhile asks (keep Synapse's or mine), the rest merges.
//
// The calls of api.ts go through ``libraryOffline``, so the views need no changes. This module
// does not import api.ts.
import { offlineEnabled, unreachable } from './offline.js';
import { type SearchContext, normalize, searchItems } from './librarySearch.js';
import { state } from './store.js';
import type { Counts, Item, ItemList, ItemsByIds, Sidebar, Tag } from './types.js';

const DB = 'synapse-offline-library';
const STORE = 'queue';
const REFUSED = 'refused';
const CACHE = 'synapse-offline-v1';   // as in sw.js
export const LIBRARY_EVENT = 'zc:offline-library';

export type LibOp = { seq?: number; at: number } & (
  /** A paper's fields (also tags, folder_ids as a whole); ``base``: the values this device had. */
  | { kind: 'update'; id: string; changes: Record<string, unknown>; base: Record<string, unknown> }
  | { kind: 'tags'; ids: string[]; add: string[]; remove: string[] }
  | { kind: 'folders'; ids: string[]; add: number[]; remove: number[] }
  | { kind: 'trash' | 'restore'; ids: string[] }
);
/** A change Synapse refused: kept aside, with why, until the user retries or discards it. */
export type RefusedOp = LibOp & { status: number; why: string; refusedAt: number };

let ops: LibOp[] = [];
let refused: RefusedOp[] = [];
let loaded: Promise<void> | null = null;

function idb(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore(STORE, { keyPath: 'seq', autoIncrement: true });
      r.result.createObjectStore(REFUSED, { keyPath: 'seq' });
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

const changed = () => window.dispatchEvent(new Event(LIBRARY_EVENT));

/** Reads the changes waiting into memory (once). */
export function loadLibraryQueue(): Promise<void> {
  if (!offlineEnabled()) return Promise.resolve();
  loaded ||= Promise.all([tx<LibOp[]>('readonly', (s) => s.getAll()), tx<RefusedOp[]>('readonly', (s) => s.getAll(), REFUSED)])
    .then(([all, no]) => { ops = (all || []).sort((a, b) => a.seq! - b.seq!); refused = no || []; changed(); })
    .catch(() => { loaded = null; });
  return loaded;
}

export const libraryOps = (): LibOp[] => ops.map((o) => ({ ...o }));
export const refusedLibraryOps = (): RefusedOp[] => refused.map((o) => ({ ...o }));

async function addOp(op: LibOp): Promise<void> {
  op.seq = await tx<IDBValidKey>('readwrite', (s) => s.add(op)) as number;
  ops.push(op);
  changed();
  pushSoon();
}

/** Synapse made the change: it leaves the queue. */
export async function dropLibraryOp(op: LibOp): Promise<void> {
  ops = ops.filter((o) => o.seq !== op.seq);
  await tx('readwrite', (s) => s.delete(op.seq!));
  changed();
}

/** Synapse refused the change: it moves aside, for Settings → Offline Use. */
export async function setLibraryOpAside(op: LibOp, status: number, why: string): Promise<void> {
  const r = { ...op, status, why, refusedAt: Date.now() } as RefusedOp;
  await tx('readwrite', (s) => s.put(r), REFUSED);
  refused.push(r);
  await dropLibraryOp(op);
}

/** A refused change is sent once more (at the end of the queue), or forgotten. */
export async function retryLibraryOp(seq: number, again: boolean): Promise<void> {
  await loadLibraryQueue();
  const r = refused.find((x) => x.seq === seq);
  if (!r) return;
  await tx('readwrite', (s) => s.delete(seq), REFUSED);
  refused = refused.filter((x) => x.seq !== seq);
  if (again) {
    const { status: _s, why: _w, refusedAt: _r, seq: _q, ...op } = r;
    await addOp(op as LibOp);
  } else changed();
}

/** Forgets a change still waiting (Settings → Offline Use → Discard): the library shows Synapse's again. */
export async function discardLibraryOp(seq: number): Promise<void> {
  const op = ops.find((o) => o.seq === seq);
  if (op) await dropLibraryOp(op);
}

/** Deletes every waiting change (offline use turned off). */
export async function removeLibraryQueue(): Promise<void> {
  ops = [];
  refused = [];
  loaded = null;
  saved = null;
  await new Promise<void>((done) => {
    try {
      const del = indexedDB.deleteDatabase(DB);
      del.onsuccess = del.onerror = del.onblocked = () => done();
    } catch { done(); }
  });
  changed();
}

/** Asks offlineSync.ts to send what waits (set there; this module does not import it). */
let pushSoon = (): void => {};
export function setLibraryPusher(fn: () => void): void { pushSoon = fn; }

/* ------------------------------------------------------------------ the saved library */
interface SavedLibrary { items: Item[]; counts: Counts; sidebar: Sidebar; duplicates: Item[] | null }
let saved: Promise<SavedLibrary | null> | null = null;

/** The library list (and the trash) as last saved here (sw.js keeps them; offlineSync.ts saves them). */
function savedLibrary(): Promise<SavedLibrary | null> {
  saved ||= (async () => {
    if (!('caches' in window)) return null;
    const c = await caches.open(CACHE);
    const lists = new Map<string, ItemList>();
    for (const req of await c.keys()) {
      const u = new URL(req.url);
      const view = u.searchParams.get('view');
      if (u.pathname !== '/api/items' || !view || u.searchParams.get('q') || u.searchParams.get('tags') || lists.has(view)) continue;
      if (!['library', 'trash', 'duplicates'].includes(view)) continue;
      try { lists.set(view, await (await c.match(req))!.json()); } catch { /* unreadable */ }
    }
    const lib = lists.get('library');
    if (!lib) return null;
    const trash = lists.get('trash')?.items || [];
    return { items: [...lib.items, ...trash.map((t) => ({ ...t, deleted_at: t.deleted_at || 'trash' }))], counts: lib.counts, sidebar: lib.sidebar, duplicates: lists.get('duplicates')?.items || null };
  })().catch(() => null);
  return saved;
}

/** Titles of the papers saved here, by paper id and by the id of each of their attachments (Settings → Offline Use). */
export async function savedTitles(): Promise<{ papers: Map<string, string>; attachments: Map<number, string> }> {
  const lib = await savedLibrary();
  const papers = new Map<string, string>();
  const attachments = new Map<number, string>();
  for (const it of lib?.items || []) {
    const t = String(it.title || 'Untitled');
    papers.set(it.id, t);
    for (const a of it.attachments || []) attachments.set(a.id, t);
  }
  return { papers, attachments };
}

/** The saved library changed (offlineSync.ts saved it again): read it again next time. */
export function forgetSavedLibrary(): void { saved = null; }

/* ------------------------------------------------------------------ the changes, applied */
const touched = (): Set<string> => new Set(ops.flatMap((o) => (o.kind === 'update' ? [o.id] : o.ids)));

/** ``item`` with the changes waiting applied, in order. */
function applyOps(item: Item): Item {
  let it = item;
  for (const o of ops) {
    if (o.kind === 'update') { if (o.id === it.id) it = { ...it, ...o.changes }; continue; }
    if (!o.ids.includes(it.id)) continue;
    if (o.kind === 'tags') {
      const drop = new Set(o.remove.map(normalize));
      const tags = (it.tags || []).filter((t) => !drop.has(normalize(t)));
      for (const t of o.add) if (!tags.some((x) => normalize(x) === normalize(t))) tags.push(t);
      it = { ...it, tags };
    } else if (o.kind === 'folders') {
      const f = new Set((it.folder_ids || []).filter((x) => !o.remove.includes(x)));
      for (const x of o.add) f.add(x);
      it = { ...it, folder_ids: [...f] };
    } else if (o.kind === 'trash') it = { ...it, deleted_at: it.deleted_at || new Date(o.at).toISOString() };
    else it = { ...it, deleted_at: null };
  }
  return it;
}

function folderPaths(sidebar: Sidebar): Record<number, string[]> {
  const byId = new Map(sidebar.folders.map((f) => [f.id, f]));
  const out: Record<number, string[]> = {};
  for (const f of sidebar.folders) {
    const names: string[] = [];
    for (let x: typeof f | undefined = f, n = 0; x && n < 64; x = x.parent_id === null ? undefined : byId.get(x.parent_id), n++) names.unshift(x.name);
    out[f.id] = names;
  }
  return out;
}

function searchContext(sidebar: Sidebar): SearchContext {
  const fields = state.schema?.fields || [];
  return {
    basicKeys: fields.filter((f) => f.basic_search).map((f) => f.key),
    allKeys: fields.filter((f) => f.searchable).map((f) => f.key),
    typeLabels: Object.fromEntries((state.schema?.itemTypes || []).map((t) => [t.key, t.label])),
    folderPaths: folderPaths(sidebar),
  };
}

function descendants(sidebar: Sidebar, id: number): Set<number> {
  const out = new Set([id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const f of sidebar.folders) if (f.parent_id !== null && out.has(f.parent_id) && !out.has(f.id)) { out.add(f.id); grew = true; }
  }
  return out;
}

/** Whether ``it`` belongs in ``view`` (null: this view cannot be worked out here). */
function inView(it: Item, view: string, sidebar: Sidebar, dupIds: Set<string> | null): boolean | null {
  const live = !it.deleted_at;
  if (view === 'library') return live;
  if (view === 'trash') return !live;
  if (view === 'unfiled') return live && !(it.folder_ids || []).length;
  if (view === 'duplicates') return dupIds ? live && dupIds.has(it.id) : null;
  if (view.startsWith('folder:')) {
    const id = Number(view.slice(7));
    const scope = state.settings?.show_subfolder_items !== false ? descendants(sidebar, id) : new Set([id]);
    return live && (it.folder_ids || []).some((f) => scope.has(f));
  }
  if (view.startsWith('smart:')) {
    const sf = sidebar.smart.find((s) => s.id === Number(view.slice(6)));
    if (!sf) return null;
    return live && searchItems([it], sf.query, sf.mode, searchContext(sidebar)).length > 0;
  }
  return null;   // a plugin's list of outside papers
}

/** Tags in the sidebar, with names first used offline added (and counts left as they were). */
function sidebarWith(sidebar: Sidebar, items: Item[]): Sidebar {
  const known = new Set(sidebar.tags.map((t) => normalize(t.name)));
  const extra: Tag[] = [];
  for (const it of items) for (const t of it.tags || []) {
    if (!known.has(normalize(t))) { known.add(normalize(t)); extra.push({ id: -1 - extra.length, name: t, color: null, count: 0 }); }
  }
  return extra.length ? { ...sidebar, tags: [...sidebar.tags, ...extra] } : sidebar;
}

function countsOf(all: Item[], before: Counts): Counts {
  return { ...before, library: all.filter((x) => !x.deleted_at).length, trash: all.filter((x) => x.deleted_at).length };
}

interface ListParams { view: string; q?: string; mode?: string; tags?: string[] }

function matches(it: Item, p: ListParams, sidebar: Sidebar): boolean {
  if (p.tags?.length) {
    const have = new Set((it.tags || []).map(normalize));
    if (!p.tags.every((t) => have.has(normalize(t)))) return false;
  }
  return !p.q || searchItems([it], p.q, p.mode || state.settings?.default_search_mode || 'basic', searchContext(sidebar)).length > 0;
}

/** The library as this device has it: the saved list with the changes waiting. */
async function localLibrary(): Promise<{ all: Item[]; lib: SavedLibrary } | null> {
  const lib = await savedLibrary();
  if (!lib) return null;
  return { all: lib.items.map(applyOps), lib };
}

/* ------------------------------------------------------------------ the calls */
type Net<T> = () => Promise<T>;

/** Whether a change is made here: while earlier ones wait (they go in in order), or when Synapse cannot be reached. */
const queueHere = (e?: unknown) => (e === undefined ? ops.length > 0 : offlineEnabled() && unreachable(e));

async function viaQueue<T>(net: Net<T>, op: () => LibOp | Promise<LibOp>, answer: () => Promise<T> | T): Promise<T> {
  await loadLibraryQueue();
  if (queueHere()) { await addOp(await op()); return answer(); }
  try { return await net(); } catch (e) {
    if (!queueHere(e)) throw e;
    await addOp(await op());
    return answer();
  }
}

/** The fields' values ``it`` has now, for the change made offline to be merged against. */
function baseOf(it: Item | undefined, changes: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.keys(changes).map((k) => [k, it ? (it[k] ?? null) : null]));
}

async function localItem(id: string): Promise<Item | undefined> {
  try {
    const hit = await (await caches.open(CACHE)).match(`/api/items/${encodeURIComponent(id)}`);
    if (hit) return applyOps(await hit.json() as Item);
  } catch { /* not saved */ }
  return (await localLibrary())?.all.find((x) => x.id === id);
}

export const libraryOffline = {
  /** A list of the library: Synapse's, with the changes waiting applied; offline, worked out here. */
  async list(p: ListParams, net: Net<ItemList>): Promise<ItemList> {
    await loadLibraryQueue();
    let res: ItemList;
    try { res = await net(); } catch (e) {
      if (!offlineEnabled() || !unreachable(e)) throw e;
      const here = await localLibrary();
      if (!here) throw e;
      const dup = here.lib.duplicates ? new Set(here.lib.duplicates.map((x) => x.id)) : null;
      if (inView({ id: '' } as Item, p.view, here.lib.sidebar, dup) === null) throw e;   // a plugin's list: not here
      const items = here.all.filter((it) => inView(it, p.view, here.lib.sidebar, dup) && matches(it, p, here.lib.sidebar));
      return { items, hits: {}, counts: countsOf(here.all, here.lib.counts), mode: (p.mode || 'basic') as ItemList['mode'], query: p.q || '', sidebar: sidebarWith(here.lib.sidebar, here.all) };
    }
    if (!ops.length) return res;
    // Synapse answered while changes wait: show them; the papers they touch may join or leave the list
    const ids = touched();
    const here = await localLibrary();
    const byId = new Map((here?.all || []).map((x) => [x.id, x]));
    const kept = res.items.filter((x) => !ids.has(x.id));
    const dup = new Set(res.items.map((x) => x.id));
    const sidebar = res.sidebar || state.sidebar;
    for (const id of ids) {
      const fromList = res.items.find((x) => x.id === id);
      const it = fromList ? applyOps(fromList) : byId.get(id);
      if (!it) continue;
      const fits = inView(it, p.view, sidebar, p.view === 'duplicates' ? dup : null);
      if ((fits ?? !!fromList) && matches(it, p, sidebar)) kept.push(it);
    }
    return { ...res, items: kept, counts: here ? countsOf(here.all, res.counts) : res.counts, sidebar: sidebarWith(res.sidebar, kept) };
  },

  /** A few papers (lean), with counts and sidebar. */
  async byIds(ids: string[], net: Net<ItemsByIds>): Promise<ItemsByIds> {
    await loadLibraryQueue();
    try {
      const res = await net();
      return ops.length ? { ...res, items: res.items.map(applyOps) } : res;
    } catch (e) {
      if (!offlineEnabled() || !unreachable(e)) throw e;
      const here = await localLibrary();
      if (!here) throw e;
      const byId = new Map(here.all.map((x) => [x.id, x]));
      return {
        items: ids.filter((id) => byId.has(id)).map((id) => byId.get(id)!),
        missing: ids.filter((id) => !byId.has(id)),
        counts: countsOf(here.all, here.lib.counts),
        sidebar: sidebarWith(here.lib.sidebar, here.all),
      };
    }
  },

  /** A whole paper: Synapse's (or the saved one), with the changes waiting; else the list's entry. */
  async item(id: string, net: Net<Item>): Promise<Item> {
    await loadLibraryQueue();
    try { return applyOps(await net()); } catch (e) {
      if (!offlineEnabled() || !unreachable(e)) throw e;
      const it = await localItem(id);
      if (!it) throw e;
      return it;
    }
  },

  /** A paper's fields (also its tags or folders as a whole). */
  async update(id: string, changes: Record<string, unknown>, net: Net<Item>): Promise<Item> {
    return viaQueue(net, async () => ({ kind: 'update', id, changes, base: baseOf(await localItem(id), changes), at: Date.now() }),
      async () => (await localItem(id)) || ({ id, ...changes } as Item));
  },

  async tags(ids: string[], add: string[], remove: string[], net: Net<unknown>): Promise<unknown> {
    return viaQueue(net, () => ({ kind: 'tags', ids, add, remove, at: Date.now() }), () => ({ ok: true, queued: true }));
  },

  async folders(ids: string[], add: number[], remove: number[], net: Net<unknown>): Promise<unknown> {
    return viaQueue(net, () => ({ kind: 'folders', ids, add, remove, at: Date.now() }), () => ({ ok: true, queued: true }));
  },

  async trash(ids: string[], net: Net<unknown>): Promise<unknown> {
    return viaQueue(net, () => ({ kind: 'trash', ids, at: Date.now() }), () => ({ ok: true, queued: true, count: ids.length }));
  },

  async restore(ids: string[], net: Net<unknown>): Promise<unknown> {
    return viaQueue(net, () => ({ kind: 'restore', ids, at: Date.now() }), () => ({ ok: true, queued: true, count: ids.length }));
  },
};
