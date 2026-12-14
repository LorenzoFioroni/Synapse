// Author Figurines' part of its section in Settings: when the next authors come, the photo search
// key, the image model, and the authors picked: pick the right photo for each (it is cropped here to
// the model's size and sent), see the figurines made the night after, each author's quest (its
// figurine is unlocked when the quest is done) and the milestones. The shelf comes in a later version.
import type { PluginContext } from '../../../frontend/src/plugins/api.js';

interface Photo { id: number; source: string; match: string; page_url: string; license: string; license_url: string; artist: string; chosen: number }
interface Author {
  key: string; name: string; institution: string | null; rank: number; rarity: string; score: number;
  personal: number; citations: number | null; status: string; papers: string[]; photos: Photo[];
  error: string; notified: number; made_at: string | null; unlocked_at: string | null; frame: string | null;
  quest: { text: string; goal: number; progress: number } | null;
}
interface Milestone { id: string; title: string; text: string; goal: number; value: number; reward: string; earned_at: string | null; used: boolean; notified: boolean }
interface Status {
  runs: number; last_run: string | null; next_run: string | null; running: boolean; last_note: string;
  web_search: string; serpapi_key_set: boolean; model_status: string; night: [number, number]; authors: Author[];
}

const BASE = '/api/plugins/author-figurines';
const WIDTH = 944, HEIGHT = 1104;   // portrait.SIZE in the backend
const CHECK_EVERY = 30 * 60 * 1000;

const hour = (h: number) => `${String(h).padStart(2, '0')}:00`;
const enc = encodeURIComponent;

/** The photo cropped to the model's size (cover, a little above the middle: faces sit high), as a
    base64 JPEG. Photos come from the plugin's own routes or the user's file, so the canvas is clean. */
async function cropped(src: string): Promise<string> {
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

export function activate(p: PluginContext): void {
  p.settingsPage.register({ id: 'figurines', title: 'Author Figurines', icon: 'star', mount: (el) => mount(p, el) });
  const tell = async () => {
    try {
      const st = await p.backend.get<Status>('/status');
      const review = st.authors.filter((a) => a.status === 'review' && a.notified < 1);
      const made = st.authors.filter((a) => a.status === 'made' && a.notified < 2);
      const review_ = review.length === 1 ? `${review[0].name}: pick the right photo` : `${review.length} new authors: pick their photos`;
      if (review.length) p.notify(review_, { type: 'info', desktop: true, sourceId: 'review', action: { label: 'Review', run: () => p.settingsPage.open() } });
      const unlocked = st.authors.filter((a) => a.unlocked_at && a.notified < 3);
      for (const a of made.filter((m) => !m.unlocked_at)) p.notify(`Figurine ready: ${a.name}. ${a.quest ? `${a.quest.text} to unlock it.` : ''}`, { type: 'success', desktop: true, sourceId: `made-${a.key}`, action: { label: 'Show', run: () => p.settingsPage.open() } });
      if (review.length) await p.backend.post('/notified', { keys: review.map((a) => a.key), stage: 1 });
      if (made.length) await p.backend.post('/notified', { keys: made.map((a) => a.key), stage: 2 });
      for (const a of unlocked) p.notify(`You unlocked ${a.name} (${a.rarity})`, { type: 'success', desktop: true, sourceId: `unlocked-${a.key}`, action: { label: 'Show', run: () => p.settingsPage.open() } });
      if (unlocked.length) await p.backend.post('/notified', { keys: unlocked.map((a) => a.key), stage: 3 });
      const ms = (await p.backend.get<{ milestones: Milestone[] }>('/achievements')).milestones.filter((m) => m.earned_at && !m.notified);
      for (const m of ms) p.notify(`Milestone: ${m.title}. ${m.reward === 'extra' ? 'An extra author is on the way.' : 'You can give a figurine a better frame.'}`, { type: 'success', desktop: true, sourceId: `milestone-${m.id}`, action: { label: 'Show', run: () => p.settingsPage.open() } });
      if (ms.length) await p.backend.post('/milestones/notified', { ids: ms.map((m) => m.id) });
    } catch { /* told next time */ }
  };
  void tell();
  const timer = window.setInterval(() => void tell(), CHECK_EVERY);
  p.onUnload(() => window.clearInterval(timer));
}

function mount(p: PluginContext, el: HTMLElement): () => void {
  const { icon, escapeHtml, formatDate } = p.ui;
  let alive = true;
  let night: [number, number] = [3, 6];
  el.innerHTML = `
    <p class="lead">Every few days, the most influential authors of your library not collected yet, each with
      photos found on Wikimedia Commons and, with a SerpApi key, Google Images. Pick the right photo; its figurine is made the night after.</p>
    <div class="card">
      <div class="setting"><div class="s-text"><div class="s-title">Next authors</div><div class="s-desc" data-fg-when>…</div></div>
        <div class="s-control"><button class="btn btn-sm" data-fg-run>${icon('refresh', 'icon-sm')} Find Now</button></div></div>
      <div class="setting"><div class="s-text"><div class="s-title">Image model</div><div class="s-desc" data-fg-model>…</div></div>
        <div class="s-control"><button class="btn btn-sm" data-fg-check>Check Again</button></div></div>
      <div class="setting stack"><div class="s-text"><div class="s-title">SerpApi key</div>
        <div class="s-desc">For Google Images. A free account at <a href="https://serpapi.com" target="_blank" rel="noopener">serpapi.com</a>
          gives 250 searches a month; each author takes one. The key stays on the server. <span data-fg-keystate></span></div></div>
        <div style="display:flex;gap:8px"><input class="input mono" type="password" data-fg-key autocomplete="off" spellcheck="false" placeholder="Paste the key">
          <button class="btn btn-sm" data-fg-savekey>Save</button></div></div>
    </div>
    <div data-fg-list></div>
    <h3 class="fg-heading">Milestones</h3>
    <div data-fg-milestones></div>
    <input type="file" accept="image/jpeg,image/png,image/webp" data-fg-file hidden>`;
  const when = el.querySelector<HTMLElement>('[data-fg-when]')!;
  const modelState = el.querySelector<HTMLElement>('[data-fg-model]')!;
  const list = el.querySelector<HTMLElement>('[data-fg-list]')!;
  const keyState = el.querySelector<HTMLElement>('[data-fg-keystate]')!;
  const keyInput = el.querySelector<HTMLInputElement>('[data-fg-key]')!;
  const fileInput = el.querySelector<HTMLInputElement>('[data-fg-file]')!;
  const milestoneList = el.querySelector<HTMLElement>('[data-fg-milestones]')!;
  let spare = 0;   // upgrades earned and not given yet
  let uploadFor = '';

  const credit = (ph: Photo) => ph.source === 'wikimedia'
    ? `${escapeHtml(ph.artist || 'Wikimedia Commons')}, ${ph.license_url ? `<a href="${escapeHtml(ph.license_url)}" target="_blank" rel="noopener">${escapeHtml(ph.license)}</a>` : escapeHtml(ph.license)}`
    : ph.source === 'upload' ? 'Your photo' : `<a href="${escapeHtml(ph.page_url)}" target="_blank" rel="noopener noreferrer">Google Images</a>`;
  const how = (ph: Photo) => ph.match === 'orcid' ? 'Matched by ORCID' : ph.match === 'doi' ? 'Matched by a paper' : 'Found by name and institution';
  const photoHtml = (a: Author, ph: Photo) => `<figure class="fg-photo">
      <img src="${BASE}/photo/${ph.id}" alt="" loading="lazy">
      <figcaption>${how(ph)}<br>${credit(ph)}</figcaption>
      ${a.status === 'review' ? `<button class="btn btn-sm" data-fg-choose="${escapeHtml(a.key)}" data-photo="${ph.id}">${icon('check', 'icon-sm')} This is them</button>` : ''}
    </figure>`;
  const actions = (a: Author) => {
    const k = escapeHtml(a.key);
    switch (a.status) {
      case 'review': return `<button class="btn btn-ghost btn-sm" data-fg-act="none" data-key="${k}">None of these</button>
        <button class="btn btn-ghost btn-sm" data-fg-add="${k}">Add a photo</button>
        <button class="btn btn-ghost btn-sm" data-fg-act="skip" data-key="${k}">Skip this author</button>`;
      case 'no_photo': return `<button class="btn btn-sm" data-fg-add="${k}">Add a photo</button>
        <button class="btn btn-ghost btn-sm" data-fg-act="skip" data-key="${k}">Skip this author</button>`;
      case 'confirmed': return `<button class="btn btn-ghost btn-sm" data-fg-now>Make Now</button>`;
      case 'made': return `${a.unlocked_at && spare && a.frame !== 'holo' ? `<button class="btn btn-sm" data-fg-act="frame" data-key="${k}">${icon('star', 'icon-sm')} ${a.frame ? 'Holographic' : 'Gold'} Frame</button>` : ''}
        <button class="btn btn-ghost btn-sm" data-fg-act="regenerate" data-key="${k}">Make Again</button>
        <button class="btn btn-ghost btn-sm" data-fg-act="skip" data-key="${k}" data-confirm>Wrong person: remove</button>`;
      default: return '';
    }
  };
  const stateLine = (a: Author) => {
    switch (a.status) {
      case 'review': return 'Pick the photo that shows them.';
      case 'no_photo': return 'No photo of them was found. Add one, or skip them.';
      case 'confirmed': return `Photo picked: the figurine is made between ${hour(night[0])} and ${hour(night[1])}.` + (a.error ? ` Last try: ${escapeHtml(a.error)}` : '');
      case 'made': return a.unlocked_at ? `Unlocked ${formatDate(a.unlocked_at, false)}.` : `Figurine made ${a.made_at ? formatDate(a.made_at, false) : ''}; locked until the quest is done.`;
      default: return '';
    }
  };
  const authorHtml = (a: Author) => {
    const shown = a.status === 'review' ? a.photos : a.photos.filter((ph) => ph.chosen);
    return `
    <div class="setting stack fg-author"><div class="s-text"><div class="s-title">${escapeHtml(a.name)}
      <span class="fg-rarity fg-${escapeHtml(a.rarity)}">${escapeHtml(a.rarity)}</span></div>
      <div class="s-desc">#${a.rank} in your library${a.institution ? ` · ${escapeHtml(a.institution)}` : ''} · ${a.papers.length} papers${a.citations != null ? ` · ${a.citations.toLocaleString()} citations` : ''}</div>
      <div class="s-desc">${stateLine(a)}</div>
      ${a.quest && !a.unlocked_at ? `<div class="s-desc fg-quest">${icon('flag', 'icon-sm')} Quest: ${escapeHtml(a.quest.text)} <progress max="${a.quest.goal}" value="${a.quest.progress}"></progress> ${a.quest.progress}/${a.quest.goal}</div>` : ''}</div>
      <div class="fg-photos">${a.status === 'made' ? `<figure class="fg-photo fg-figure${a.unlocked_at ? '' : ' fg-locked'}${a.frame ? ` fg-frame-${escapeHtml(a.frame)}` : ''}"><img src="${BASE}/figure/${enc(a.key)}?t=${enc(a.made_at || '')}" alt="Figurine of ${escapeHtml(a.name)}"></figure>` : ''}${shown.map((ph) => photoHtml(a, ph)).join('')}</div>
      <div class="fg-actions">${actions(a)}</div></div>`;
  };

  const draw = (st: Status) => {
    night = st.night;
    when.textContent = st.running ? 'Looking for authors and photos…'
      : st.last_run ? `Last looked ${formatDate(st.last_run, true)}; next after ${formatDate(st.next_run || '', false)}.` + (st.last_note ? ` ${st.last_note}` : '')
      : 'Not looked yet.';
    keyState.textContent = st.serpapi_key_set ? 'A key is saved.' : st.web_search === 'serpapi' ? 'No key yet: only Wikimedia Commons is searched.' : '';
    if (st.model_status) modelState.textContent = st.model_status;
    const shown = st.authors.filter((a) => a.status !== 'rejected');
    list.innerHTML = shown.length ? `<div class="card">${shown.map(authorHtml).join('')}</div>` : '';
  };
  const milestoneHtml = (m: Milestone) => `<div class="setting"><div class="s-text"><div class="s-title">${m.earned_at ? icon('check', 'icon-sm') : ''} ${escapeHtml(m.title)}</div>
      <div class="s-desc">${escapeHtml(m.text)} · reward: ${m.reward === 'extra' ? 'an extra author' : 'a better frame'}${m.earned_at ? ` · earned ${formatDate(m.earned_at, false)}` : ''}</div></div>
      <div class="s-control">${m.earned_at ? '' : `<progress max="${m.goal}" value="${m.value}"></progress> <span class="fg-count">${m.value}/${m.goal}</span>`}</div></div>`;
  const refresh = async () => {
    try {
      const ms = (await p.backend.get<{ milestones: Milestone[] }>('/achievements')).milestones;
      spare = ms.filter((m) => m.earned_at && m.reward === 'upgrade' && !m.used).length;
      if (alive) milestoneList.innerHTML = `<div class="card">${ms.map(milestoneHtml).join('')}</div>`;
    } catch { /* shown with the authors' error below */ }
    try { const st = await p.backend.get<Status>('/status'); if (alive) draw(st); }
    catch (e) { if (alive) when.textContent = (e as Error).message; }
  };
  const checkModel = async () => {
    modelState.textContent = 'Checking LocalAI…';
    try { const r = await p.backend.get<{ message: string }>('/model-status'); if (alive) modelState.textContent = r.message; }
    catch (e) { if (alive) modelState.textContent = (e as Error).message; }
  };
  const act = async (work: () => Promise<unknown>) => {
    try { await work(); await refresh(); }
    catch (e) { p.notify((e as Error).message, { type: 'error', transient: true }); }
  };

  el.addEventListener('click', (ev) => {
    const t = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!t) return;
    if (t.dataset.fgChoose) {
      const key = t.dataset.fgChoose, id = Number(t.dataset.photo);
      t.disabled = true;
      void act(async () => p.backend.post(`/authors/${enc(key)}/choose`, { photo_id: id, image: await cropped(`${BASE}/photo/${id}`) }));
    } else if (t.dataset.fgAdd) {
      uploadFor = t.dataset.fgAdd;
      fileInput.value = '';
      fileInput.click();
    } else if (t.dataset.fgAct && t.dataset.key) {
      const key = t.dataset.key, what = t.dataset.fgAct;
      void act(async () => {
        if (t.dataset.confirm && !(await p.ui.confirm('Its images are deleted and this author is never picked again.', { title: 'Remove this figurine?', confirm: 'Remove', danger: true }))) return;
        await p.backend.post(`/authors/${enc(key)}/${what}`);
      });
    } else if ('fgNow' in t.dataset) {
      void act(async () => { await p.backend.post('/make-now'); p.notify('Making the figurine now: about two minutes.', { type: 'info', transient: true }); });
    }
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file || !uploadFor) return;
    const url = URL.createObjectURL(file);
    const key = uploadFor;
    void act(async () => {
      try { await p.backend.post(`/authors/${enc(key)}/choose`, { image: await cropped(url) }); }
      finally { URL.revokeObjectURL(url); }
    });
  });
  el.querySelector('[data-fg-check]')!.addEventListener('click', () => void checkModel());
  el.querySelector('[data-fg-run]')!.addEventListener('click', async () => {
    await p.backend.post('/run');
    when.textContent = 'Looking for authors and photos…';
    const timer = window.setInterval(async () => {
      if (!alive) return window.clearInterval(timer);
      const st = await p.backend.get<Status>('/status');
      if (alive) draw(st);
      if (!st.running) window.clearInterval(timer);
    }, 3000);
  });
  el.querySelector('[data-fg-savekey]')!.addEventListener('click', async () => {
    try {
      await p.backend.put('/serpapi-key', { key: keyInput.value.trim() });
      keyInput.value = '';
      p.notify('SerpApi key saved.', { type: 'success', transient: true });
      void refresh();
    } catch (e) { p.notify((e as Error).message, { type: 'error', transient: true }); }
  });
  void refresh().then(() => { if (!modelState.textContent || modelState.textContent === '…') void checkModel(); });
  return () => { alive = false; };
}
