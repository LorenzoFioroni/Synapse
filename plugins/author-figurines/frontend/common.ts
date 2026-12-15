// What the settings part and the Figurines page share: the backend's answers, the photo crop sent
// to the model, and the silhouette shown while a figurine is locked.
import type { PluginContext } from '../../../frontend/src/plugins/api.js';

export interface Photo { id: number; source: string; match: string; file: string; page_url: string; license: string; license_url: string; artist: string; chosen: number }
export interface Author {
  key: string; name: string; institution: string | null; rank: number; rarity: string; score: number;
  personal: number; citations: number | null; status: string; papers: string[]; photos: Photo[];
  error: string; notified: number; made_at: string | null; unlocked_at: string | null; frame: string | null;
  silhouette: string | null; quest: { text: string; goal: number; progress: number } | null;
}
export interface Milestone { id: string; title: string; text: string; goal: number; value: number; reward: string; earned_at: string | null; used: boolean; notified: boolean }
export interface Status {
  runs: number; last_run: string | null; next_run: string | null; running: boolean; making: boolean; last_note: string;
  web_search: string; serpapi_key_set: boolean; model_status: string; night: [number, number]; authors: Author[];
}
export interface Card {
  papers: { id: string; title: string; year: number | null; cited_by_library: number; notes: number }[];
  notes: { path: string; title: string }[];
  note_count: number;
}

export const BASE = '/api/plugins/author-figurines';
export const PAGE = 'shelf';
const WIDTH = 944, HEIGHT = 1104;   // portrait.SIZE in the backend

export const hour = (h: number) => `${String(h).padStart(2, '0')}:00`;
export const enc = encodeURIComponent;
/** A photo's address, with its file name: ids can come back after photos are removed, and the
    browser keeps photos for a day. */
export const photoUrl = (ph: { id: number; file: string }) => `${BASE}/photo/${ph.id}?v=${enc(ph.file)}`;
export const figureUrl = (a: Author) => `${BASE}/figure/${enc(a.key)}?t=${enc(a.made_at || '')}`;

/** While figurines are being made, the pages ask again this often, so they show them once made. */
export const WAITING_POLL = 15000;
export const waiting = (st: Status) => st.making;

/** Upgrades earned and not given to a figurine yet. */
export const spareUpgrades = (ms: Milestone[]) => ms.filter((m) => m.earned_at && m.reward === 'upgrade' && !m.used).length;

/** The photo cropped to the model's size (cover, a little above the middle: faces sit high), as a
    base64 JPEG. Photos come from the plugin's own routes or the user's file, so the canvas is clean. */
export async function cropped(src: string): Promise<string> {
  const img = new Image();
  img.src = src;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH; canvas.height = HEIGHT;
  const scale = Math.max(WIDTH / img.naturalWidth, HEIGHT / img.naturalHeight);
  const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(img, (WIDTH - w) / 2, Math.min(0, Math.max(HEIGHT - h, (HEIGHT - h) * 0.35)), w, h);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The photo could not be read'))), 'image/jpeg', 0.92));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Ask for an image's address, fetch it on the server as one of the author's photos, and choose
    it (cropped here like any photo). False when the user cancelled. */
export async function chooseFromLink(p: PluginContext, key: string, name: string): Promise<boolean> {
  const url = await p.ui.prompt('Image address', {
    title: `A photo of ${name} from the web`, placeholder: 'https://…', confirm: 'Use This Photo',
    hint: 'Right-click the photo on its page and copy the image address.',
  });
  if (!url?.trim()) return false;
  const ph = await p.backend.post<{ id: number; file: string }>(`/authors/${enc(key)}/photo-from-link`, { url: url.trim() });
  await p.backend.post(`/authors/${enc(key)}/choose`, { photo_id: ph.id, image: await cropped(photoUrl(ph)) });
  return true;
}

const silhouettes = new Map<string, Promise<string | null>>();

/** The silhouette: the figure the model put on a green screen, the green made clear and the rest
    black, or null when there is none or it does not look like one (then the shelf shows "?").
    Kept per author and figure, as the drawing is a little work. */
export function silhouette(a: Author): Promise<string | null> {
  if (!a.silhouette) return Promise.resolve(null);
  const id = `${a.key}|${a.made_at}|${a.silhouette}`;
  let found = silhouettes.get(id);
  if (!found) {
    found = drawSilhouette(`${BASE}/silhouette/${enc(a.key)}?t=${enc(a.made_at || '')}`).catch(() => null);
    silhouettes.set(id, found);
  }
  return found;
}

async function drawSilhouette(src: string): Promise<string | null> {
  const img = new Image();
  img.src = src;
  await img.decode();
  const w = 236, h = Math.round((236 * img.naturalHeight) / img.naturalWidth) || 276;
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h);
  const px = data.data;
  let dark = 0;
  for (let i = 0; i < px.length; i += 4) {
    const green = px[i + 1] - Math.max(px[i], px[i + 2]);
    // green screen → clear, anything else → solid, a soft edge between
    const alpha = Math.max(0, Math.min(1, (110 - green) / 60));
    if (alpha > 0.5) dark++;
    px[i] = px[i + 1] = px[i + 2] = 17;
    px[i + 3] = Math.round(alpha * 255);
  }
  const share = dark / (w * h);
  // A person covers part of the picture, never nearly all of it: anything else means the model
  // did not put the figure on a green screen.
  if (share < 0.1 || share > 0.92) return null;
  ctx.putImageData(data, 0, 0);
  return canvas.toDataURL('image/png');
}

/** Notifications: new authors to review, figurines made, unlocked, milestones. */
export async function tell(p: PluginContext): Promise<void> {
  const st = await p.backend.get<Status>('/status');
  const showPage = { label: 'Show', run: () => p.pages.open(PAGE) };
  const review = st.authors.filter((a) => a.status === 'review' && a.notified < 1);
  const made = st.authors.filter((a) => a.status === 'made' && a.notified < 2);
  const unlocked = st.authors.filter((a) => a.unlocked_at && a.notified < 3);
  if (review.length) {
    const text = review.length === 1 ? `${review[0].name}: pick the right photo` : `${review.length} new authors: pick their photos`;
    p.notify(text, { type: 'info', desktop: true, sourceId: 'review', action: { label: 'Review', run: () => p.settingsPage.open() } });
    await p.backend.post('/notified', { keys: review.map((a) => a.key), stage: 1 });
  }
  for (const a of made.filter((m) => !m.unlocked_at)) p.notify(`Figurine ready: ${a.name}. ${a.quest ? `${a.quest.text} to unlock it.` : ''}`, { type: 'success', desktop: true, sourceId: `made-${a.key}`, action: showPage });
  if (made.length) await p.backend.post('/notified', { keys: made.map((a) => a.key), stage: 2 });
  for (const a of unlocked) p.notify(`You unlocked ${a.name} (${a.rarity})`, { type: 'success', desktop: true, sourceId: `unlocked-${a.key}`, action: showPage });
  if (unlocked.length) await p.backend.post('/notified', { keys: unlocked.map((a) => a.key), stage: 3 });
  const ms = (await p.backend.get<{ milestones: Milestone[] }>('/achievements')).milestones.filter((m) => m.earned_at && !m.notified);
  for (const m of ms) p.notify(`Milestone: ${m.title}. ${m.reward === 'extra' ? 'An extra author is on the way.' : 'You can give a figurine a better frame.'}`, { type: 'success', desktop: true, sourceId: `milestone-${m.id}`, action: showPage });
  if (ms.length) await p.backend.post('/milestones/notified', { ids: ms.map((m) => m.id) });
  p.pages.setBadge(PAGE, st.authors.filter((a) => a.status === 'review').length || null);
}
