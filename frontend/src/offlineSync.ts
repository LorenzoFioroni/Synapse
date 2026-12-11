// Saving the library for offline use (the main page only; offline.ts is shared with the viewer).
// Turning offline use on saves the app's files and the library in the browser; the app then repeats
// it quietly when it starts, so a new version and new papers are saved too. PDFs are saved only one
// by one, when the user makes them available offline (offlineMenuEntry). See docs/offline.md.
import { api, fileUrl } from './api.js';
import { OFFLINE_EVENT, SIGNED_OUT_EVENT, forgetFiles, putSaved, refreshPill, setRefusedNotice, setWaitingCounter, signInNeeded, tellWorker, tryAgainLater, offlineEnabled, offlineNow, offlineSupported, pdfSaved, pruneFiles, refreshSaved, removeOfflineCopy, saveFiles, setOfflineFlag, startOffline } from './offline.js';
import { NOTES_EVENT, PLACES_EVENT, type LocalNote, type PlaceOp, chosen, chosenPaths, dropNote, dropOp, folderChosen, setChosen, loadNotes, localNote, localNotes, notePending, noteChosen, originsAfter, originsGone, placeOps, privateNote, retarget, putNote, rekeyNote, removeLocalNotes, sentTrash, setNotesPusher, settleRecords } from './offlineNotes.js';
import { PLUGINS_QUEUE_EVENT, flushQueue, loadQueue, queuedCount, removeQueue, setBeforeFlush } from './plugins/offlineQueue.js';
import { loadItems } from './actions.js';
import { type ApiError } from './api.js';
import { LIBRARY_EVENT, dropLibraryOp, forgetSavedLibrary, libraryOps, loadLibraryQueue, removeLibraryQueue, setLibraryOpAside, setLibraryPusher } from './offlineLibrary.js';
import { emit, state } from './store.js';
import { openDialog } from './ui/dialog.js';
import type { Attachment, Item, ItemList, NotesListing, Sidebar } from './types.js';
import type { MenuEntry } from './ui/menu.js';
import { toast } from './ui/toast.js';
import { escapeHtml, plural, storage, store } from './util.js';

export const SYNC_EVENT = 'zc:offline-sync';
const VERSION_KEY = 'zc.offline.shell';   // the app version that was saved
const DONE_KEY = 'zc.offline.synced';     // when everything was last saved
const CHUNK = 8;                          // files per request to the worker: it may stop between requests

export interface SyncState {
  running: boolean;
  /** What is being saved now: "App files" or "Library". */
  step: string;
  done: number;
  total: number;
  failed: number;
}

export const syncState: SyncState = { running: false, step: '', done: 0, total: 0, failed: 0 };

/** The result of the last complete save, kept across reloads: when, and how many files failed. */
export interface SyncResult { at: number; failed: number }
export const lastSynced = (): SyncResult | null => storage<SyncResult | null>(DONE_KEY, null);

const tick = () => window.dispatchEvent(new Event(SYNC_EVENT));

/** Saves ``urls`` a few at a time, counting them into ``syncState``. */
async function saveAll(step: string, urls: string[], refresh = false): Promise<number> {
  Object.assign(syncState, { step, done: 0, total: urls.length });
  tick();
  let failed = 0;
  for (let i = 0; i < urls.length; i += CHUNK) {
    if (!offlineEnabled()) throw new Error('Offline use was turned off.');
    const r = await saveFiles(urls.slice(i, i + CHUNK), refresh);
    failed += r.failed;
    syncState.done = Math.min(urls.length, i + CHUNK);
    syncState.failed += r.failed;
    tick();
  }
  return failed;
}

/** The data the app asked for while starting (settings, folders, tags, the plugins and their
 *  frontends' files…): it is saved again so it is there offline. */
function startupData(): string[] {
  return [...new Set(performance.getEntriesByType('resource')
    .map((e) => [new URL(e.name, location.href), (e as PerformanceResourceTiming).initiatorType] as const)
    .filter(([u, how]) => u.origin === location.origin && (u.pathname.startsWith('/api/plugin-files/')
      || (how === 'fetch' && u.pathname.startsWith('/api/') && !u.pathname.startsWith('/api/items/'))))
    .map(([u]) => u.pathname + u.search))];
}

let running: Promise<void> | null = null;

/** Saves what is missing (or, with ``all``, everything again). Calls while one runs share it. */
export function syncOffline(all = false): Promise<void> {
  if (!offlineEnabled() || !navigator.onLine || signInNeeded()) return Promise.resolve();
  running ||= run(all).finally(() => { running = null; syncState.running = false; tick(); });
  return running;
}

async function run(all: boolean): Promise<void> {
  Object.assign(syncState, { running: true, failed: 0 });
  tick();
  // 1. the app itself
  const shell = await fetch('/api/offline/shell', { cache: 'no-store' }).then((r) => r.json() as Promise<{ version: string; files: string[] }>);
  const stale = all || storage<string>(VERSION_KEY, '') !== shell.version;
  const appFailed = await saveAll('App files', shell.files, stale);
  if (!appFailed && offlineEnabled()) store(VERSION_KEY, shell.version);
  // 2. the library, and what the app needs to show it
  Object.assign(syncState, { step: 'Library', done: 0, total: 0 });
  tick();
  await tellWorker('flush');   // the annotation changes waiting
  await pushNotes();
  await flushLibrary();
  await flushPlugins();
  const [library, notes, plugins] = await Promise.all([api.listItems({ view: 'library' }), api.notes().catch(() => null), api.plugins().catch(() => null)]);
  // the trash and the duplicates too: offline, every other view is worked out from these (offlineLibrary.ts)
  const [trash] = await Promise.all([api.listItems({ view: 'trash' }).catch(() => null), api.listItems({ view: 'duplicates' }).catch(() => null)]);
  await scrubPrivate([...library.items, ...(trash?.items || [])], library.sidebar, notes);
  // the routes plugins keep for offline use (API 1.16)
  const kept = (plugins?.plugins || []).filter((p) => p.running && p.offline?.keep.length)
    .flatMap((p) => p.offline!.keep.map((k) => `/api/plugins/${encodeURIComponent(p.id)}${k}`));
  await saveFiles(kept, true);
  if (notes) await keepNotes(chosenPaths(notes));
  await saveFiles(startupData(), true);
  // private folders' papers and notes (backend/library/private.py) are never kept offline: those
  // saved before they became private go with what left the library
  const items = library.items.filter((it) => !it._outside && !it.private);
  await savePapers(items, all);
  // 3. the PDFs made available offline (and new papers' PDFs in folders kept offline): their
  //    annotations again (they may have changed elsewhere); a PDF changed in Synapse is saved
  //    again; what left the library is forgotten
  await refreshSaved();
  const pdfs = [...pdfsOf(items), ...(notes?.pdfs || []).filter((p) => !p.private).map((p) => ({ id: 0, url: `/api/note-pdfs/${p.id}/file`, type: 'pdf' }))];
  const inFolders = pdfsOf(items.filter((it) => inKeptFolder(it, library.sidebar))).filter((a) => !pdfSaved(fileUrl(a)));
  if (inFolders.length) await saveAll('PDFs', inFolders.flatMap((a) => [fileUrl(a), annotationsUrl(a)]), true);
  await refreshSaved();
  const keptPdfs = pdfs.filter((a) => pdfSaved(fileUrl(a)));
  await saveFiles(keptPdfs.map(annotationsUrl), true);
  await saveFiles(await changedPdfs(keptPdfs.map((a) => fileUrl(a))), true);
  await pruneFiles(pdfs.flatMap((a) => [fileUrl(a), annotationsUrl(a)]));
  await pruneFiles([...items, ...(trash?.items || []).filter((it) => !it.private)].map((it) => `/api/items/${encodeURIComponent(it.id)}`), ['item']);
  await pruneFiles([], ['list']);
  await refreshSaved();
  forgetSavedLibrary();
  if (offlineEnabled()) store(DONE_KEY, { at: Date.now(), failed: syncState.failed });
  await warnIfStorageFull();
}

/* ------------------------------------------------------------------ private folders */
/** What was saved before it became private (backend/library/private.py) goes from the saved copy.
 *  While private folders are unlocked nothing new is saved (sw.js skips answers marked
 *  ``X-Synapse-Private``), but the lists saved earlier may hold papers or notes that are private
 *  now: they are rewritten without them, and the answers that would name them are forgotten.
 *  ``items``, ``sidebar`` and ``notes`` are Synapse's answers now, which mark what is private. */
async function scrubPrivate(items: Item[], sidebar: Sidebar, notes: NotesListing | null): Promise<void> {
  const ids = new Set(items.filter((it) => it.private).map((it) => it.id));
  const folders = new Set(sidebar.folders.filter((f) => f.private).map((f) => f.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const f of sidebar.folders) if (f.parent_id !== null && folders.has(f.parent_id) && !folders.has(f.id)) { folders.add(f.id); grew = true; }
  }
  const noteFolders = Object.keys(notes?.private_folders || {});
  const inNoteFolder = (p: string) => noteFolders.some((f) => p === f || p.startsWith(`${f}/`));
  const privateNotes = new Set((notes?.notes || []).filter((n) => n.private).map((n) => n.path));
  // locked, Synapse's answers hold nothing private, and the save that runs now keeps them instead
  const unlocked = ids.size || privateNotes.size || sidebar.folders.some((f) => f.private && !f.locked)
    || Object.values(notes?.private_folders || {}).some((v) => !v.locked);
  if (!unlocked) return;
  let c: Cache;
  try { c = await caches.open('synapse-offline-v1'); } catch { return; }
  for (const req of await c.keys()) {
    const u = new URL(req.url);
    try {
      if (u.pathname === '/api/items' && !u.searchParams.get('ids')) {
        const r = await c.match(req);
        const list = r ? await r.json() as ItemList : null;
        if (!list?.items) continue;
        await c.put(req, new Response(JSON.stringify({
          ...list,
          items: list.items.filter((it) => !ids.has(it.id) && !it.private),
          sidebar: list.sidebar && { ...list.sidebar, folders: list.sidebar.folders.filter((f) => !folders.has(f.id)) },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      } else if (u.pathname === '/api/notes') {
        const r = await c.match(req);
        const list = r ? await r.json() as NotesListing : null;
        if (!list?.notes) continue;
        await c.put(req, new Response(JSON.stringify({
          ...list,
          notes: list.notes.filter((n) => !privateNotes.has(n.path) && !inNoteFolder(n.path)),
          pdfs: (list.pdfs || []).filter((p) => !inNoteFolder(p.path)),
          folders: list.folders.filter((f) => !noteFolders.some((pf) => f.startsWith(`${pf}/`)) && !(f in (notes?.private_folders || {}))),
          private_folders: {},
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      } else if (['/api/graph/citations', '/api/notes/keys', '/api/notes/cite_index', '/api/folders', '/api/tags', '/api/stats', '/api/missing-pdfs'].includes(u.pathname)) {
        await c.delete(req);   // they may name private papers: saved again once private folders are locked
      }
    } catch { /* unreadable: left as it is */ }
  }
  forgetSavedLibrary();
}

/* ------------------------------------------------------------------ papers */
const PAPERS_KEY = 'zc.offline.papers';   // id → what the saved copy of the paper was, to save only papers that changed
const signature = (it: Item) => JSON.stringify([it.date_modified, it.title, (it.attachments || []).map((a) => [a.id, a.name]), it.tags, it.folder_ids, it._f]);

/** Saves each paper's details (the item pane reads them) in batches, only for papers new or changed
 *  since the last save (all of them with ``all``). */
async function savePapers(items: Item[], all: boolean): Promise<void> {
  const before = all ? {} : storage<Record<string, string>>(PAPERS_KEY, {});
  const want = items.filter((it) => before[it.id] !== signature(it));
  const now: Record<string, string> = Object.fromEntries(items.filter((it) => before[it.id] === signature(it)).map((it) => [it.id, before[it.id]]));
  Object.assign(syncState, { step: 'Library', done: 0, total: want.length });
  tick();
  const BATCH = 100;
  for (let i = 0; i < want.length; i += BATCH) {
    if (!offlineEnabled()) return;
    const ids = want.slice(i, i + BATCH);
    try {
      const r = await api.offlineLibraryOps.full(ids.map((it) => it.id));
      await putSaved(r.items.map((it) => [`/api/items/${encodeURIComponent(it.id)}`, it]));
      for (const it of ids) if (r.items.some((x) => x.id === it.id)) now[it.id] = signature(it);
    } catch (e) {
      if (tryAgainLater(e)) break;
      syncState.failed += ids.length;
    }
    syncState.done = Math.min(want.length, i + BATCH);
    tick();
  }
  if (offlineEnabled()) store(PAPERS_KEY, now);
}

/** The saved PDFs whose file changed in Synapse (asked with HEAD, compared by ETag, date and size). */
async function changedPdfs(urls: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const u of urls) {
    const old = await savedHeaders(u);
    if (!old) continue;
    try {
      const r = await fetch(u, { method: 'HEAD', cache: 'no-store' });
      if (!r.ok) continue;
      const same = (k: string) => !r.headers.get(k) || !old.get(k) || r.headers.get(k) === old.get(k);
      if (!same('ETag') || !same('Last-Modified') || !same('Content-Length')) out.push(u);
    } catch { return out; }   // unreachable: next time
  }
  return out;
}

async function savedHeaders(url: string): Promise<Headers | null> {
  try { return (await (await caches.open('synapse-offline-v1')).match(url))?.headers ?? null; } catch { return null; }
}

/* ------------------------------------------------------------------ storage */
let warned = false;
/** Says once per page when the saved copy uses most of what the browser allows Synapse. */
async function warnIfStorageFull(): Promise<void> {
  if (warned) return;
  const s = await storageUse();
  if (!s || s.usage / s.quota < 0.8) return;
  warned = true;
  toast(`Offline copies use ${Math.round((100 * s.usage) / s.quota)} % of the space this browser allows Synapse. Remove some PDFs' offline copies before it runs out.`,
    { type: 'error', timeout: 0, action: { label: 'Show', run: () => emit('open-settings', 'offline') } });
}

export async function storageUse(): Promise<{ usage: number; quota: number } | null> {
  try {
    const { usage, quota } = await navigator.storage.estimate();
    return usage !== undefined && quota ? { usage, quota } : null;
  } catch { return null; }
}

/* ------------------------------------------------------------------ the library's changes */
let libraryFlushing: Promise<void> | null = null;

/** Sends the changes to papers made offline (offlineLibrary.ts), in order. A field changed in
 *  Synapse meanwhile asks (keep Synapse's or mine); a final refusal sets the change aside. */
export function flushLibrary(): Promise<void> {
  libraryFlushing ||= doFlushLibrary().finally(() => { libraryFlushing = null; });
  return libraryFlushing;
}

async function doFlushLibrary(): Promise<void> {
  await loadLibraryQueue();
  const todo = libraryOps();
  if (!todo.length) return;
  const L = api.offlineLibraryOps;
  let any = false;
  for (const op of todo) {
    try {
      if (op.kind === 'update') await L.update(op.id, op.changes, op.base, op.at);
      else if (op.kind === 'tags') await L.tags(op.ids, op.add, op.remove, op.at);
      else if (op.kind === 'folders') await L.folders(op.ids, op.add, op.remove, op.at);
      else if (op.kind === 'trash') await L.trash(op.ids, op.at);
      else await L.restore(op.ids, op.at);
    } catch (e) {
      if (tryAgainLater(e)) break;   // still away, failing or signed out: the rest waits, in order
      const err = e as ApiError;
      const c = (err.data as { conflict?: { message?: string; retry?: Record<string, unknown> } } | null)?.conflict;
      if (err.status === 409 && c && op.kind === 'update') {
        // the other fields went in; these were changed in Synapse too
        const keep = await openDialog({
          title: 'Changed in Synapse too',
          subtitle: 'While you were offline, this paper was also changed in Synapse.',
          dismissable: false,
          render: (b) => { b.innerHTML = `<p style="margin:0">${escapeHtml(c.message || err.message)}</p>`; },
          buttons: [{ label: 'Keep the version in Synapse', value: 'theirs' }, { label: 'Keep mine', kind: 'primary', value: 'mine' }],
        });
        if (keep === 'mine' && c.retry) {
          try { await L.update(op.id, c.retry, null, op.at); } catch (e2) {
            if (tryAgainLater(e2)) break;
            await setLibraryOpAside(op, (e2 as ApiError).status ?? 0, (e2 as Error).message);
            any = true;
            continue;
          }
        }
      } else {
        await setLibraryOpAside(op, err.status ?? 0, err.message);
        toast(`A change to papers made offline was not accepted: ${err.message}. It waits in Settings → Offline Use.`,
          { type: 'error', timeout: 10000, action: { label: 'Show', run: () => emit('open-settings', 'offline') } });
        any = true;
        continue;
      }
    }
    await dropLibraryOp(op);
    any = true;
  }
  if (any) { forgetSavedLibrary(); await loadItems(); }
}

/* ------------------------------------------------------------------ plugins */
let pluginNames: Record<string, string> = {};
/** Sends the plugins' writes made offline (plugins/offlineQueue.ts). */
export async function flushPlugins(): Promise<void> {
  await loadQueue();
  if (!queuedCount()) return;
  try { pluginNames = Object.fromEntries((await api.plugins()).plugins.map((p) => [p.id, p.name])); } catch { /* ids then */ }
  await flushQueue((id) => pluginNames[id] || id);
}

/* ------------------------------------------------------------------ notes */
let pushing: Promise<void> | null = null;

/** Sends the notes' offline edits to Synapse; a conflict waits for the user (resolveNote). */
export function pushNotes(): Promise<void> {
  pushing ||= doPush().finally(() => { pushing = null; });
  return pushing;
}

async function doPush(): Promise<void> {
  await loadNotes();
  // first what changes the notes' places, so the edits go to where the notes are now
  const places = placeOps().length > 0 || localNotes().some((n) => n.origin !== undefined);
  const done = await pushPlaces();
  if (places) window.dispatchEvent(new Event(PLACES_EVENT));
  if (!done) return;
  let conflicts = 0;
  for (const n of localNotes()) {
    if (!n.versions.length || n.conflict || n.trashed || n.origin !== undefined) continue;
    const sent = n.versions.length;
    let r;
    try { r = await api.applyOfflineNote(n.path, n.baseHash, n.baseText, n.versions); } catch (e) {
      if (tryAgainLater(e)) return;   // still away, failing or signed out: try again later
      toast(`Your offline edits to “${n.path}” could not be brought in: ${(e as Error).message}`, { type: 'error', timeout: 8000 });
      continue;
    }
    const now = localNote(n.path) || n;   // saves may have come in meanwhile
    if (r.status === 'conflict' || r.status === 'deleted') {
      conflicts++;
      await putNote({ ...now, conflict: { status: r.status, hash: r.hash, current: r.current, base: r.base, mine: r.mine, merged: r.merged } });
      continue;
    }
    const rest = now.versions.slice(sent);
    const last = n.versions[sent - 1].text;
    const moved = r.renamed_from && r.path !== n.path;   // made offline under a name taken meanwhile
    if (moved) {
      await rekeyNote(n.path, { ...now, path: r.path });
      toast(`“${nameOf(n.path)}” was also made in Synapse while you were offline: yours is saved as “${nameOf(r.path)}”.`,
        { timeout: 12000, action: { label: 'Open', run: () => emit('open-note', { path: r.path }) } });
    }
    await putNote({
      ...now, path: r.path, versions: rest, conflict: null, file: { ...(now.file || {}), info: (r as { info?: NoteLocalInfo }).info ?? now.file?.info ?? null },
      // edits made while these went in are merged next time against what was sent (or taken as they are when it went in unchanged)
      baseHash: rest.length && r.status === 'merged' ? `merged:${r.hash}` : r.hash!,
      baseText: rest.length ? last : r.text!,
      text: rest.length ? now.text : r.text!,
      synced: now.localHash ? { local: now.localHash, hash: r.hash! } : undefined,
    });
  }
  if (conflicts) {
    toast(conflicts === 1 ? 'A note edited offline was also changed in Synapse: open it to choose.' : `${conflicts} notes edited offline were also changed in Synapse: open them to choose.`,
      { type: 'error', timeout: 10000, action: { label: 'Open', run: () => { const c = localNotes().find((x) => x.conflict); if (c) emit('open-note', { path: c.path }); } } });
  }
}
type NoteLocalInfo = NonNullable<LocalNote['file']>['info'];

const status = (e: unknown) => (e as { status?: number } | null)?.status;
const nameOf = (p: string) => p.replace(/^.*\//, '').replace(/\.md$/i, '');
const why = (e: unknown) => String((e as Error).message || e).replace(/\.$/, '');
const under = (p: string, f: string) => p === f || p.startsWith(`${f}/`);

/** Makes the place changes made offline in Synapse, in the order they were made. One Synapse
 *  refuses (a name taken meanwhile, something gone) is left out and said; a deletion leaves out
 *  what was changed or added in Synapse meanwhile. False while Synapse still cannot be reached. */
async function pushPlaces(): Promise<boolean> {
  const refused: string[] = [];
  for (const op of placeOps()) {
    try {
      if (op.kind === 'mkdir') await api.offlineNoteOps.newFolder(op.path);
      else if (op.kind === 'color') await api.offlineNoteOps.folderColor(op.path, op.color);
      else if (op.kind === 'pdf') {
        const r = await api.offlineNoteOps.addPdf(op.file, op.path);
        if (r.path !== op.path) await retarget(op.path, r.path);
      }
      else if (op.kind === 'move') {
        await (op.what === 'folder' ? api.offlineNoteOps.moveFolder(op.from, op.to) : api.offlineNoteOps.move(op.from, op.to));
        await originsAfter(op);
      } else await pushTrash(op, refused);
    } catch (e) {
      if (tryAgainLater(e)) return false;
      if (op.kind === 'move') {
        if (status(e) === 404) await originsGone(op);
        refused.push(`“${nameOf(op.from)}” could not be ${op.what === 'folder' || op.from.replace(/[^/]*$/, '') === op.to.replace(/[^/]*$/, '') ? 'renamed' : 'moved'} to “${op.to}”: ${why(e)}`);
      } else if (op.kind === 'trash') refused.push(`Something could not be deleted: ${why(e)}`);
      else if (op.kind === 'pdf') refused.push(`“${nameOf(op.path)}” could not be added: ${why(e)}`);
      else if (op.kind === 'color') refused.push(`The folder “${op.path}” could not be coloured: ${why(e)}`);
      else refused.push(`The folder “${op.path}” could not be made: ${why(e)}`);
    }
    await dropOp(op);
  }
  await settleRecords();   // what Synapse refused is undone here
  if (refused.length) {
    toast(`${refused[0]}${refused.length > 1 ? ` (and ${plural(refused.length - 1, 'other change')} made offline).` : '.'}`, { type: 'error', timeout: 12000 });
  }
  return true;
}

/** A deletion made offline: only what Synapse still has as this device saw it goes to the trash. */
async function pushTrash(op: Extract<PlaceOp, { kind: 'trash' }>, refused: string[]): Promise<void> {
  const live = await api.offlineNoteOps.listing();
  const now = new Map<string, number>([...live.notes.map((n) => [n.path, n.mtime] as const), ...(live.pdfs || []).map((x) => [x.path, x.size] as const)]);
  const target = (p: string) => op.paths.includes(p) || op.folders.some((f) => under(p, f));
  const present = [...now.keys()].filter(target);
  const changed = new Set<string>();
  for (const p of present) {
    const kept = localNotes().find((n) => n.origin === p && n.baseHash !== null);
    // a kept note: its text decides (the listing's time may be older than what this device saw)
    const same = kept ? await api.offlineNoteOps.unchanged(p, kept.baseHash!.replace(/^merged:/, '')) : op.seen[p] === now.get(p);
    if (!same) changed.add(p);
  }
  const folders = op.folders.filter((f) => live.folders.includes(f) && ![...changed].some((p) => under(p, f)));
  const paths = present.filter((p) => !changed.has(p) && !folders.some((f) => under(p, f)));
  if (changed.size) {
    const first = [...changed][0];
    refused.push(changed.size === 1 ? `“${nameOf(first)}” was changed in Synapse while you were offline, so it was not deleted`
      : `${plural(changed.size, 'file')} changed or added in Synapse while you were offline were not deleted`);
  }
  if (!paths.length && !folders.length) return;
  const r = await api.offlineNoteOps.trash(paths, folders);
  sentTrash.set(op.trashId, r.trash_id);
  await originsAfter(op, [...r.paths, ...r.pdfs]);
}

/** Keeps the chosen notes' latest text here (api.getNote remembers it); forgets the ones no longer chosen. */
async function keepNotes(paths: string[]): Promise<void> {
  await loadNotes();
  Object.assign(syncState, { step: 'Notes', done: 0, total: paths.length });
  tick();
  for (let i = 0; i < paths.length; i++) {
    if (!offlineEnabled()) return;
    if (!notePending(paths[i])) { try { await api.getNote(paths[i]); } catch { /* locked or gone: not kept */ } }
    syncState.done = i + 1;
    if (i % 8 === 7) tick();
  }
  const keep = new Set(paths);
  for (const n of localNotes()) if (!keep.has(n.path) && !notePending(n.path) && !noteChosen(n.path)) await dropNote(n.path);
}

/** The user's choice for a note whose offline edits conflicted (or which was deleted meanwhile).
 *  ``text`` is what goes into the editor: the merge with conflict markers, the offline version or
 *  Synapse's; afterwards the note saves as usual, based on Synapse's version. */
export async function resolveNote(path: string, choice: 'merge' | 'mine' | 'theirs'): Promise<{ text: string; hash: string | null; deleted: boolean }> {
  const n = localNote(path);
  const c = n?.conflict;
  if (!n || !c) throw new Error('There is nothing to resolve for this note any more.');
  const deleted = c.status === 'deleted';
  const theirs = c.current ?? '';
  const text = deleted ? c.mine : choice === 'merge' ? (c.merged ?? c.mine) : choice === 'mine' ? c.mine : theirs;
  const hash = deleted ? null : c.hash ?? null;
  if (deleted && choice === 'theirs') await dropNote(path);
  else await putNote({ ...n, conflict: null, versions: [], baseHash: hash, baseText: deleted ? null : theirs, text: deleted ? text : theirs, localHash: undefined, synced: undefined });
  return { text, hash, deleted };
}

/** The notes list's menu entry that keeps these notes and folders for offline use, or stops; none while offline use is off. */
export function notesOfflineEntry(notes: string[], folders: string[]): MenuEntry | null {
  notes = notes.filter((p) => !privateNote(p));   // private notes are never kept offline
  folders = folders.filter((f) => !privateNote(f));
  if (!offlineEnabled() || (!notes.length && !folders.length)) return null;
  const all = notes.every(noteChosen) && folders.every(folderChosen);
  if (!all) {
    return { label: 'Make Available Offline', icon: 'download', run: async () => {
      setChosen(notes, folders, true);
      let paths = notes;
      if (folders.length) { try { paths = [...notes, ...chosenPaths(await api.notes()).filter((p) => folders.some((f) => p.startsWith(`${f}/`)))]; } catch { /* saved at the next save */ } }
      await keepNotes([...new Set([...paths, ...localNotes().map((n) => n.path)])]);
      toast(`${paths.length === 1 ? 'The note is' : `${plural(paths.length, 'note')} are`} available offline`, { type: 'success' });
    } };
  }
  return { label: 'Remove Offline Copy', icon: 'download', run: async () => {
    setChosen(notes, folders, false);
    const still = notes.filter(noteChosen);
    for (const n of localNotes()) {
      if (noteChosen(n.path) || notePending(n.path)) continue;
      if (notes.includes(n.path) || folders.some((f) => n.path.startsWith(`${f}/`))) await dropNote(n.path);
    }
    toast(still.length ? `Still kept through its folder (${chosen().folders.find((f) => still[0].startsWith(`${f}/`))})` : 'No longer available offline');
  } };
}

/* ------------------------------------------------------------------ PDFs, one by one */
type Pdf = Pick<Attachment, 'id' | 'url' | 'type'>;
export const pdfsOf = (items: Item[]): Pdf[] => items.flatMap((it) => (it.attachments || []).filter((a) => a.type === 'pdf'));
/** The list of a PDF's annotations (the viewer reads it), saved with the PDF. */
const annotationsUrl = (a: Pdf): string => (a.url.startsWith('/api/note-pdfs/') ? a.url.replace(/\/file$/, '/annotations') : `/api/attachments/${a.id}/annotations`);

/** Saves the PDFs (and their annotations) for offline use, or deletes their saved copies. */
export async function setPdfsOffline(pdfs: Pdf[], on: boolean): Promise<void> {
  const what = pdfs.length === 1 ? 'PDF' : plural(pdfs.length, 'PDF');
  if (!pdfs.length) return;
  if (!on) {
    await forgetFiles(pdfs.flatMap((a) => [fileUrl(a), annotationsUrl(a)]));
    await refreshSaved();
    toast(`${what === 'PDF' ? 'The PDF' : what} will no longer be available offline`);
    return;
  }
  toast(`Saving ${what === 'PDF' ? 'the PDF' : what} for offline use…`, { timeout: 2500 });
  for (let i = 0; i < pdfs.length; i += CHUNK / 2) {
    await saveFiles(pdfs.slice(i, i + CHUNK / 2).flatMap((a) => [fileUrl(a), annotationsUrl(a)]), true);
  }
  await refreshSaved();
  const missing = pdfs.filter((a) => !pdfSaved(fileUrl(a))).length;
  if (missing) toast(`${plural(missing, 'PDF')} could not be saved for offline use. Try again when Synapse can be reached.`, { type: 'error' });
  else toast(`${what === 'PDF' ? 'The PDF is' : `${what} are`} available offline`, { type: 'success' });
}

/* ------------------------------------------------------------------ a folder's PDFs */
const PDF_FOLDERS_KEY = 'zc.offline.pdfFolders';   // folders whose papers' PDFs are kept offline, new ones included
const pdfFolders = (): number[] => storage<number[]>(PDF_FOLDERS_KEY, []);

function folderScope(ids: number[], sidebar: Sidebar): Set<number> {
  const out = new Set(ids);
  if (state.settings?.show_subfolder_items === false) return out;
  for (let grew = true; grew;) {
    grew = false;
    for (const f of sidebar.folders) if (f.parent_id !== null && out.has(f.parent_id) && !out.has(f.id)) { out.add(f.id); grew = true; }
  }
  return out;
}

/** Whether the folder is private, or in a private folder: its papers are never kept offline. */
function privateFolder(id: number): boolean {
  for (let f = state.sidebar.folders.find((x) => x.id === id), n = 0; f && n < 100; n++) {
    if (f.private) return true;
    f = state.sidebar.folders.find((x) => x.id === f!.parent_id);
  }
  return false;
}

/** Whether ``it`` is in a folder whose PDFs are kept offline. */
function inKeptFolder(it: Item, sidebar: Sidebar): boolean {
  const kept = pdfFolders();
  if (!kept.length || it.deleted_at) return false;
  const scope = folderScope(kept, sidebar);
  return (it.folder_ids || []).some((f) => scope.has(f));
}

/** The folder menu's entry that keeps the PDFs of its papers offline, those added later too, or
 *  stops; none while offline use is off. */
export function folderOfflineEntry(folderId: number): MenuEntry | null {
  if (!offlineEnabled() || privateFolder(folderId)) return null;
  const papers = async () => (await api.listItems({ view: `folder:${folderId}` })).items.filter((it) => !it._outside);
  if (pdfFolders().includes(folderId)) {
    return { label: 'Remove Offline Copies of Its PDFs', icon: 'download', run: async () => {
      store(PDF_FOLDERS_KEY, pdfFolders().filter((f) => f !== folderId));
      try {
        // PDFs still kept through another folder stay
        const still = (it: Item) => inKeptFolder(it, state.sidebar);
        await setPdfsOffline(pdfsOf((await papers()).filter((it) => !still(it))).filter((a) => pdfSaved(fileUrl(a))), false);
      } catch (e) { toast((e as Error).message, { type: 'error' }); }
    } };
  }
  return { label: 'Make Its PDFs Available Offline', icon: 'download', run: async () => {
    store(PDF_FOLDERS_KEY, [...new Set([...pdfFolders(), folderId])]);
    try {
      const pdfs = pdfsOf(await papers());
      if (pdfs.length) await setPdfsOffline(pdfs, true);
      else toast('This folder has no PDFs yet: the ones added later are saved for offline use.', { type: 'success' });
    } catch (e) { toast(`The PDFs are saved at the next save, when Synapse can be reached: ${(e as Error).message}`, { type: 'error' }); }
  } };
}

/** The menu entry that makes these PDFs available offline, or removes them; none while offline use
 *  is off. Callers leave out private papers' PDFs: they are never kept offline. */
export function offlineMenuEntry(pdfs: Pdf[]): MenuEntry | null {
  pdfs = pdfs.filter((a) => a.type === 'pdf');
  if (!offlineEnabled() || !pdfs.length) return null;
  const all = pdfs.every((a) => pdfSaved(fileUrl(a)));
  const n = pdfs.length > 1 ? ` (${pdfs.length} PDFs)` : '';
  return all
    ? { label: `Remove Offline Copy${n}`, icon: 'download', run: () => { void setPdfsOffline(pdfs, false); } }
    : { label: `Make Available Offline${n}`, icon: 'download', run: () => { void setPdfsOffline(pdfs, true); } };
}

/** Turns offline use on: registers the worker and saves everything. Rejects when this browser cannot do it. */
export async function enableOffline(): Promise<void> {
  if (!offlineSupported()) throw new Error('Offline use needs a secure page: open Synapse over https, or on this computer as localhost.');
  setOfflineFlag(true);
  try {
    await startOffline();
  } catch (e) { setOfflineFlag(false); throw e; }
  // without this, Safari deletes a site's data after a week without a visit, and other browsers when space runs low
  try { await navigator.storage?.persist?.(); } catch { /* not offered: the copy may still be evicted */ }
  window.dispatchEvent(new Event(OFFLINE_EVENT));
  await syncOffline(true).catch((e) => { if (offlineEnabled()) throw e; });   // turned off meanwhile: not an error
}

export async function disableOffline(): Promise<void> {
  await removeOfflineCopy();
  await removeLocalNotes();
  await removeQueue();
  await removeLibraryQueue();
  try { for (const k of [PAPERS_KEY, PDF_FOLDERS_KEY]) localStorage.removeItem(k); } catch { /* private mode */ }
  await running?.catch(() => null);   // the save that was running notices and stops
  Object.assign(syncState, { running: false, step: '', done: 0, total: 0, failed: 0 });
  tick();
}

// The pill counts every change waiting, not only the annotations the worker knows about.
setWaitingCounter(() => localNotes().filter((n) => notePending(n.path)).length + placeOps().length + queuedCount() + libraryOps().length);
for (const ev of [NOTES_EVENT, LIBRARY_EVENT, PLUGINS_QUEUE_EVENT]) window.addEventListener(ev, () => refreshPill());

// Annotation changes Synapse refused: said once, and they wait in Settings → Offline Use (timeout 0: until closed).
setRefusedNotice((n) => {
  toast(`Synapse did not accept ${n === 1 ? 'an annotation change' : `${n} annotation changes`} made offline. ${n === 1 ? 'It waits' : 'They wait'} in Settings → Offline Use, to retry or discard.`,
    { type: 'error', timeout: 0, action: { label: 'Show', run: () => emit('open-settings', 'offline') } });
});

// Signed out (sw.js deleted the saved library): the kept notes go too, except those with changes not
// yet in Synapse, which wait for signing in again.
window.addEventListener(SIGNED_OUT_EVENT, () => {
  void loadNotes().then(async () => { for (const n of localNotes()) if (!notePending(n.path)) await dropNote(n.path); });
});

// A change of place while Synapse answers, behind an earlier one that still waits: send them now.
setNotesPusher(() => { setTimeout(() => { void pushNotes(); }, 0); });
setLibraryPusher(() => { if (!offlineNow()) setTimeout(() => { void flushLibrary(); }, 0); });
setBeforeFlush(() => pushNotes());

// Quietly, a little after the app has started: new papers, and a new version of the app, get saved too.
// (checked then, not now: offline use may have turned itself back on meanwhile, offline.ts)
setTimeout(() => { if (offlineEnabled()) syncOffline().catch(() => null); }, 8000);
window.addEventListener('online', () => { if (offlineEnabled()) setTimeout(() => { syncOffline().catch(() => null); }, 3000); });
// Synapse answers again (the browser may have been online all along): bring the notes' edits in at once.
let wasOffline = false;
window.addEventListener(OFFLINE_EVENT, () => {
  const off = offlineNow();
  if (wasOffline && !off) {
    // the notes first: a task made offline may be shown in a note made offline
    void pushNotes().then(() => flushLibrary()).then(() => (queuedCount() ? flushPlugins() : undefined)).catch(() => null);
  }
  wasOffline = off;
});
