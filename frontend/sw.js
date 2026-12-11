// Synapse's service worker: keeps the app usable on a bad connection (docs/offline.md). The page
// registers it only when the user turned on Settings → Offline Use, and removes it when it is turned off.
//
// Reading: what the app needs offline (KEEP) is saved in the Cache Storage when it succeeds. Pages,
// scripts and data are fetched from the network first (with a timeout) and fall back to the
// saved copy. PDFs are saved only when the user makes them available offline (``keep``), and
// then come from the saved copy first, since a file does not change (also in byte ranges).
// Annotations: a create/change/delete that cannot reach the server is queued in IndexedDB,
// answered with 202 at once, applied to the saved annotation list, and sent once the server
// answers again (in order). One the server refuses is kept aside (``refused``) for the user.
'use strict';

const CACHE = 'synapse-offline-v1';   // keep the name: renaming it would drop what was saved
const TIMEOUT_MS = 6000;
const DB = 'synapse-offline';
const STORE = 'outbox';
const REFUSED = 'refused';

// What is saved: the app's files and the data the app needs to work offline. Anything else (AI
// conversations, backups, devices, search results, note texts…) goes to the network only, so the
// browser keeps no copy of it. Note texts live in IndexedDB (offlineNotes.ts), never here, so a
// locked note cannot outlive its lock in a cache.
const KEEP = [
  /^\/$/, /^\/(viewer\.html|manifest\.webmanifest|favicon\.ico|apple-touch-icon\.png)$/, /^\/(js|css|assets|vendor)\//,
  /^\/pdfs\//, /^\/api\/attachments\/\d+\/(remote|annotations)$/, /^\/api\/note-pdfs\/\d+(\/(file|annotations|page\/\d+))?$/,
  /^\/api\/items$/, /^\/api\/items\/[^/]+(\/(fields|notes|annotations|references))?$/,
  /^\/api\/(schema|stats|folders|tags|smart|formats|settings|plugin-host|plugin-fields|missing-pdfs|ai\/status)$/,
  /^\/api\/plugin-files\//, /^\/api\/plugins\/[^/]+(\/.*)?$/,
  /^\/api\/notes$/, /^\/api\/notes\/(keys|cite_index)$/, /^\/api\/notes\/attachments\/(?!trash\/)/,
  /^\/api\/graph\/citations$/,
];
// Never even looked at: streams and the worker itself.
const PASS = [/^\/api\/changes/, /^\/api\/presence/, /^\/sw\.js$/, /^\/mcp/];
const PDF = [/^\/pdfs\//, /^\/api\/attachments\/\d+\/remote$/, /^\/api\/note-pdfs\/\d+\/file$/];
const ANNO_WRITE = [/^\/api\/(attachments|note-pdfs)\/\d+\/annotations$/, /^\/api\/annotations\/[^/]+$/];
// Settings the browser does not need to keep: keys for other services.
const SECRET_SETTING = /(api_key|token|secret|password)$/i;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

let off = false;   // turned off in Settings: this worker only waits for its pages to close

self.addEventListener('message', (e) => {
  if (e.data === 'off') off = true;
  if (e.data === 'on') off = false;   // turned on again soon enough that the browser revived this same worker
  if (e.data === 'flush') e.waitUntil(flush());
  if (e.data === 'status') e.waitUntil(broadcast().then(() => post({ type: 'reach', up: reachable, signedOut })));
  if (e.data && e.data.keep) e.waitUntil(keep(e.data));
  if (e.data && e.data.prune) e.waitUntil(prune(e.data.prune, e.data.kinds));
  if (e.data && e.data.forget) e.waitUntil(forget(e.data.forget, e.data.id));
});

self.addEventListener('fetch', (e) => {
  if (off) return;
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (PASS.some((r) => r.test(path))) return;
  if (req.method === 'GET') {
    if (req.headers.get('accept') === 'text/event-stream') return;
    const pdf = PDF.some((r) => r.test(path));
    if (req.headers.get('range')) { if (pdf) e.respondWith(rangeFromSaved(req)); return; }
    if (!KEEP.some((r) => r.test(path))) return;
    e.respondWith(pdf ? cacheFirst(req) : networkFirst(req));
    return;
  }
  if (ANNO_WRITE.some((r) => r.test(path))) e.respondWith(write(req));
});

// ------------------------------------------------------------------------- reachability
/** Statuses that mean Synapse itself did not answer: a proxy in front of it did (Cloudflare Tunnel
 *  answers 502/530 when Synapse is stopped, 524 when it is too slow). As in offline.ts. */
const proxyDown = (s) => s === 502 || s === 503 || s === 504 || (s >= 520 && s <= 530);

let reachable = true;
let signedOut = false;
/** Tells the pages when the server stops or starts answering (the browser can be online and the server not). */
function reach(up) { if (up !== reachable) { reachable = up; post({ type: 'reach', up, signedOut }); } }

/** A fetch given at most ``ms``, cancelled after that (so a slow answer does not keep downloading). */
async function fetchWithin(input, init, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(input, { ...init, signal: ctl.signal });
    clearTimeout(timer);   // the body may take longer: only waiting for the answer is limited
    return res;
  } catch (err) { clearTimeout(timer); throw err; }
}

/** The server answered 401: this device was signed out of Synapse (Settings → Devices), or its
 *  sign-in ran out. Its saved copy of the library goes at once; the changes made offline stay
 *  (they are this device's own work) and are sent after signing in again. */
async function signedOutNow() {
  if (signedOut) return;
  signedOut = true;
  try { await caches.delete(CACHE); } catch { /* none */ }
  post({ type: 'signed-out' });
}
function signedInAgain() { if (signedOut) { signedOut = false; post({ type: 'reach', up: true, signedOut }); } }

// ------------------------------------------------------------------------- reading
async function save(req, res) {
  if (off || signedOut || !res.ok || res.status !== 200 || res.type !== 'basic' || res.redirected) return res;
  // what may hold private folders' papers or notes (backend/library/private.py) is never kept
  if (res.headers.get('X-Synapse-Private') === '1') return res;
  const path = new URL(req.url).pathname;
  if (!KEEP.some((r) => r.test(path)) || noSearch(req.url)) return res;
  const c = await caches.open(CACHE);
  if (path === '/api/settings') {
    await c.put(req, await redacted(res.clone()));
  } else {
    await c.put(req, res.clone());
    if (/\/annotations$/.test(path)) await reapplyQueued(c);
  }
  return res;
}

/** Of the lists of papers, only the library, the trash, the duplicates and plugins' lists are kept.
 *  Folders, smart folders, searches (``q=``), tag filters and a few papers (``ids=``) are worked
 *  out offline from the saved library by the app itself (offlineLibrary.ts). */
function noSearch(u) {
  const url = new URL(u);
  if (url.pathname !== '/api/items') return false;
  if (['q', 'tags', 'ids'].some((k) => url.searchParams.get(k) !== null)) return true;
  const view = url.searchParams.get('view') || 'library';
  return !['library', 'trash', 'duplicates'].includes(view) && !view.startsWith('source:');
}

/** The settings without keys for other services (OpenAlex, Semantic Scholar…). */
async function redacted(res) {
  let json;
  try { json = await res.json(); } catch { return res; }
  const strip = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, SECRET_SETTING.test(k) && v ? '' : v]));
  if (json && json.settings) json.settings = strip(json.settings);
  return new Response(JSON.stringify(json), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function saved(req) {
  const c = await caches.open(CACHE);
  const hit = await c.match(req);
  if (hit) return hit;
  // A page (viewer.html?file=…) works with any query: its script reads the query itself.
  if (req.mode === 'navigate' || /\.html$/.test(new URL(req.url).pathname)) return c.match(req, { ignoreSearch: true });
  return undefined;
}

async function networkFirst(req) {
  let res;
  try {
    res = await fetchWithin(req, {}, TIMEOUT_MS);
  } catch {
    reach(false);
    return (await saved(req)) || offlineAnswer(req);
  }
  if (proxyDown(res.status)) {
    reach(false);
    return (await saved(req)) || res;
  }
  if (res.status === 401) { await signedOutNow(); return res; }
  reach(true);
  if (res.ok) signedInAgain();
  flushSoon();
  await save(req, res);
  // a saved annotation list shows the changes still waiting to be sent
  if (res.ok && /\/annotations$/.test(new URL(req.url).pathname) && (await queued()).length) return (await saved(req)) || res;
  return res;
}

async function cacheFirst(req) {
  const hit = await saved(req);
  if (hit) return hit;
  try { return await fetch(req); } catch { reach(false); return offlineAnswer(req); }   // not saved: the user chooses which PDFs
}

/** A part of a saved PDF (the viewer reads large files in parts); one not saved comes from the network. */
async function rangeFromSaved(req) {
  const c = await caches.open(CACHE);
  const hit = await c.match(req.url);
  if (!hit) {
    try { return await fetch(req); } catch { reach(false); return offlineAnswer(req); }
  }
  const blob = await hit.blob();
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') || '');
  let start = m && m[1] !== '' ? Number(m[1]) : 0;
  let end = m && m[2] !== '' ? Number(m[2]) : blob.size - 1;
  if (m && m[1] === '' && m[2] !== '') { start = Math.max(0, blob.size - Number(m[2])); end = blob.size - 1; }   // the last n bytes
  end = Math.min(end, blob.size - 1);
  if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${blob.size}` } });
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      'Content-Type': hit.headers.get('Content-Type') || 'application/pdf',
      'Content-Range': `bytes ${start}-${end}/${blob.size}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    },
  });
}

function offlineAnswer(req) {
  const isApi = new URL(req.url).pathname.startsWith('/api/');
  if (isApi || req.destination === '') {
    return new Response(JSON.stringify({ error: 'Offline, and this was not saved for offline use.' }),
      { status: 503, headers: { 'Content-Type': 'application/json', 'X-Synapse-Offline': '1' } });
  }
  return new Response('Offline, and this page was not saved for offline use.',
    { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Synapse-Offline': '1' } });
}

/** Saves a list of URLs (pages, scripts, data, PDFs) for offline use, four at a time, each given at
 *  most 30 s, and tells the pages how many worked (``id`` says which request). With ``refresh`` a
 *  URL already saved is fetched again. The page sends short lists one after another, so a long
 *  save never depends on this worker staying alive. */
async function keep({ keep: urls, id, refresh }) {
  let done = 0, failed = 0, next = 0;
  const one = async (u) => {
    const req = new Request(u, { credentials: 'same-origin' });
    if (!KEEP.some((r) => r.test(new URL(req.url).pathname))) return;
    if (!refresh && await saved(req)) return;
    const res = await fetchWithin(req, {}, 30000);
    if (res.status === 401) { await signedOutNow(); throw new Error('401'); }
    if (!res.ok) throw new Error(String(res.status));
    await save(req, res);
  };
  const worker = async () => {
    while (next < urls.length) {
      const u = urls[next++];
      try { await one(u); done++; } catch { failed++; }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  await post({ type: 'keep-done', id, done, failed });
}

/** Forgets the saved copies of ``urls`` (PDFs the user no longer wants offline). */
async function forget(urls, id) {
  const c = await caches.open(CACHE);
  for (const u of urls) await c.delete(new Request(u, { credentials: 'same-origin' }));
  await post({ type: 'keep-done', id, done: urls.length, failed: 0 });
}

/** Forgets saved files of the given kinds that are not in ``allowed`` (the library no longer has
 *  them): ``pdf`` (PDFs and annotation lists), ``item`` (a paper's details), ``list`` (lists no
 *  longer kept: a folder's, a search's, saved by an earlier version). */
async function prune(allowed, kinds = ['pdf']) {
  const keepSet = new Set(allowed);
  const c = await caches.open(CACHE);
  for (const req of await c.keys()) {
    const u = new URL(req.url);
    const kind = PDF.some((r) => r.test(u.pathname)) || /\/annotations$/.test(u.pathname) ? 'pdf'
      : /^\/api\/items\/[^/]+(\/.*)?$/.test(u.pathname) ? 'item'
        : noSearch(u.href) ? 'list' : null;
    if (kind && kinds.includes(kind) && !keepSet.has(u.pathname + u.search)) await c.delete(req);
  }
}

// ------------------------------------------------------------------------- the outbox
function idb() {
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
async function tx(mode, fn, store = STORE) {
  const db = await idb();
  return new Promise((ok, no) => {
    const t = db.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => { db.close(); ok(out && 'result' in out ? out.result : undefined); };   // an open connection would block deleting the database
    t.onerror = () => { db.close(); no(t.error); };
  });
}
const queued = () => tx('readonly', (s) => s.getAll());
const enqueue = (entry) => tx('readwrite', (s) => s.add(entry));
const dequeue = (seq) => tx('readwrite', (s) => s.delete(seq));
const refusedCount = () => tx('readonly', (s) => s.count(), REFUSED);
/** An entry the server refused moves aside, with why, for the user to retry or discard (Settings → Offline Use). */
async function setAside(e, status, why) {
  await tx('readwrite', (s) => s.put({ ...e, status, why, refusedAt: Date.now() }), REFUSED);
  await dequeue(e.seq);
}

async function write(req) {
  const body = req.method === 'DELETE' ? null : await req.clone().text();
  const pending = await queued();
  if (!pending.length) {   // nothing waiting: try the server first (keeps the order otherwise)
    try {
      const res = await fetchWithin(req.clone(), {}, TIMEOUT_MS);
      if (!proxyDown(res.status) && res.status !== 401) { reach(true); return res; }
      if (res.status === 401) await signedOutNow(); else reach(false);
    } catch { reach(false); /* offline: queue it */ }
  }
  const entry = { method: req.method, url: req.url, body, client: req.headers.get('X-Synapse-Client') || '', at: Date.now() };
  await enqueue(entry);
  const annotation = await applyLocally(entry);
  broadcast();
  flushSoon();
  return new Response(JSON.stringify(req.method === 'DELETE' ? { ok: true, queued: true } : { annotation, queued: true }),
    { status: 202, headers: { 'Content-Type': 'application/json', 'X-Synapse-Queued': '1' } });
}

/** Applies a queued change to the saved annotation lists, so a reload offline shows it. */
async function applyLocally(entry, c) {
  c = c || await caches.open(CACHE);
  const path = new URL(entry.url).pathname;
  const data = entry.body ? JSON.parse(entry.body) : {};
  if (entry.method === 'POST') {
    const listUrl = new URL(entry.url).origin + path;
    await editList(c, listUrl, (list) => list.filter((a) => a.id !== data.id).concat([data]));
    return data;
  }
  const id = decodeURIComponent(path.split('/').pop());
  let result = { id, ...data };
  for (const req of await c.keys()) {
    if (!/\/annotations$/.test(new URL(req.url).pathname)) continue;
    await editList(c, req.url, (list) => {
      const i = list.findIndex((a) => a.id === id);
      if (i < 0) return null;
      if (entry.method === 'DELETE') return list.filter((a) => a.id !== id);
      list[i] = result = { ...list[i], ...data };
      return list;
    });
  }
  return result;
}

/** A list saved again from the server lacks the changes still waiting: they are applied again. */
async function reapplyQueued(c) {
  for (const e of await queued()) await applyLocally(e, c);
}

async function editList(c, url, fn) {
  const hit = await c.match(url);
  if (!hit) return;
  let json;
  try { json = await hit.json(); } catch { return; }
  const next = fn([...(json.annotations || [])]);
  if (!next) return;
  await c.put(url, new Response(JSON.stringify({ ...json, annotations: next }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }));
}

let flushing = null;
let flushTimer = null;
let retryTimer = null;
function flushSoon() { if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; flush(); }, 1500); }

function flush() {
  if (off) return Promise.resolve();   // turned off: opening the database would create it again
  if (!flushing) flushing = doFlush().finally(() => { flushing = null; });
  return flushing;
}

/** Whether the annotation a queued create made is in Synapse already (the first try did reach it). */
async function alreadyThere(e) {
  try {
    const id = JSON.parse(e.body || '{}').id;
    if (!id) return false;
    const res = await fetchWithin(e.url, { credentials: 'same-origin' }, 15000);
    if (!res.ok) return false;
    return ((await res.json()).annotations || []).some((a) => a.id === id);
  } catch { return false; }
}

async function doFlush() {
  const list = await queued();
  if (!list.length) return;
  let sent = 0, refused = 0;
  for (const e of list) {
    const headers = { 'X-Synapse-Client': e.client };
    if (e.body) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetchWithin(e.url, { method: e.method, headers, body: e.body, credentials: 'same-origin' }, 15000);
    } catch { reach(false); break; }                    // still offline: keep the rest, in order
    const s = res.status;
    if (s === 401) { await signedOutNow(); break; }
    // not the server's answer, or "try later": keep it and the rest, in order
    if (proxyDown(s) || s === 403 || s === 408 || s === 429 || s >= 500) { if (proxyDown(s)) reach(false); break; }
    reach(true);
    signedInAgain();
    let why = '';
    if (!res.ok) { try { why = (await res.clone().json()).error || ''; } catch { /* not JSON */ } }
    // a create that reached the server the first time, or a deletion of what is gone already: done
    const done = res.ok || (e.method === 'DELETE' && s === 404) || (e.method === 'POST' && s < 500 && await alreadyThere(e));
    if (done) { sent++; await dequeue(e.seq); } else { refused++; await setAside(e, s, why || `Refused (${s})`); }
  }
  await broadcast({ sent, refused });
  clearTimeout(retryTimer);
  if ((await queued()).length) retryTimer = setTimeout(flush, 30000);
}

async function post(msg) {
  for (const c of await self.clients.matchAll({ includeUncontrolled: true })) c.postMessage(msg);
}
async function broadcast(extra = {}) {
  if (off) return;
  await post({ type: 'outbox', waiting: (await queued()).length, refusedTotal: await refusedCount(), ...extra });
}
