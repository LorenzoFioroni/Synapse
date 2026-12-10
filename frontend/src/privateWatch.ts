// Private folders on this device (backend/library/private.py), for every page of the app: the
// library page and the PDF viewer, in the app's tabs or in browser tabs of their own.
//
// - While they are unlocked, using a page (clicks, keys, wheel, touches) tells the server, at most
//   every TOUCH_EVERY: the unlock lasts Settings' time from the last use. Reading does not.
// - Each page knows when the unlock runs out and asks again then: a page left open notices that it
//   locked without being used.
// - With "Lock when Synapse is out of sight", a page that is hidden asks the other pages of this
//   browser whether one is still visible, and locks when none is.
// - Pages tell each other (BroadcastChannel) when they unlock or lock, so every window follows.
// The server decides; this only keeps the pages in step with it.
import type { PrivateStatus } from './types.js';

const CHANNEL = 'synapse-private';
const TOUCH_EVERY = 20000;   // ms
const ACTIVE = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

type Listener = (now: PrivateStatus, before: PrivateStatus | null) => void;
type Message = { type: 'status'; status: PrivateStatus } | { type: 'who-visible'; ask: string } | { type: 'visible'; ask: string };

let current: PrivateStatus | null = null;
const listeners = new Set<Listener>();
let expiry: ReturnType<typeof setTimeout> | null = null;
let lastTouch = 0;
let started = false;
const channel: BroadcastChannel | null = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null;

async function call(method: 'GET' | 'POST', url: string): Promise<PrivateStatus | null> {
  try {
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    return res.ok ? await res.json() as PrivateStatus : null;
  } catch { return null; }   // the server is away for a moment: nothing changes here
}

/** This device's private folders as the page last heard (null: not asked yet). */
export const privateStatus = (): PrivateStatus | null => current;

/** Call ``fn`` whenever the status changes (unlocked, locked, settings). */
export function onPrivateChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The server's answer: keep it, tell the listeners (and, ``tell``, the other pages). */
export function setPrivateStatus(s: PrivateStatus | null, tell = true): void {
  if (!s) return;
  const before = current;
  current = s;
  if (expiry) clearTimeout(expiry);
  expiry = s.unlocked && s.unlocked_for ? setTimeout(() => { void refreshPrivate(); }, s.unlocked_for * 1000 + 500) : null;
  if (tell) channel?.postMessage({ type: 'status', status: s } satisfies Message);
  if (!before || before.unlocked !== s.unlocked || before.lock_on_hide !== s.lock_on_hide || before.minutes !== s.minutes) {
    for (const fn of [...listeners]) { try { fn(s, before); } catch { /* one listener must not stop the others */ } }
  }
}

/** Ask the server again (the unlock may have run out, or another device changed nothing here). */
export async function refreshPrivate(): Promise<PrivateStatus | null> {
  const s = await call('GET', '/api/private');
  setPrivateStatus(s);
  return s;
}

const beforeLock: (() => Promise<unknown>)[] = [];

/** Run ``fn`` before this page locks private folders (to save what was just typed). */
export function beforePrivateLock(fn: () => Promise<unknown>): void { beforeLock.push(fn); }

/** Lock private folders on this device now (after saving what the page has; a few seconds at most). */
export async function lockPrivateNow(): Promise<void> {
  const saved = Promise.all(beforeLock.map((fn) => fn().catch(() => null)));
  await Promise.race([saved, new Promise((r) => setTimeout(r, 3000))]);
  setPrivateStatus(await call('POST', '/api/private/lock'));
}

function used(): void {
  if (!current?.unlocked || document.hidden || Date.now() - lastTouch < TOUCH_EVERY) return;
  lastTouch = Date.now();
  void call('POST', '/api/private/touch').then((s) => setPrivateStatus(s));
}

/** When this page is hidden: lock unless another page of this browser is still visible. */
function hidden(): void {
  if (!current?.unlocked || !current.lock_on_hide || !document.hidden) return;
  const ask = Math.random().toString(36).slice(2);
  let seen = false;
  const answer = (e: MessageEvent<Message>) => { if (e.data?.type === 'visible' && e.data.ask === ask) seen = true; };
  channel?.addEventListener('message', answer);
  channel?.postMessage({ type: 'who-visible', ask } satisfies Message);
  setTimeout(() => {
    channel?.removeEventListener('message', answer);
    if (!seen && document.hidden) void lockPrivateNow();
  }, 600);
}

/** Start following this device's private folders on this page (once). */
export function watchPrivate(): void {
  if (started) return;
  started = true;
  for (const t of ACTIVE) document.addEventListener(t, used, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => { if (document.hidden) hidden(); else void refreshPrivate(); });
  channel?.addEventListener('message', (e: MessageEvent<Message>) => {
    const m = e.data;
    if (m?.type === 'status') setPrivateStatus(m.status, false);
    else if (m?.type === 'who-visible' && !document.hidden) channel.postMessage({ type: 'visible', ask: m.ask } satisfies Message);
  });
  void refreshPrivate();
}
