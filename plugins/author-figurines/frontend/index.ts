// Author Figurines' part of its section in Settings: when the next authors come, the photo search
// key, the image model, and the authors picked: pick the right photo for each (it is cropped here to
// the model's size and sent), and see where each one is. The collection itself is the Figurines
// page (shelf.ts).
import type { PluginContext } from '../../../frontend/src/plugins/api.js';
import { chooseFromLink, cropped, enc, figureUrl, photoUrl, hour, PAGE, spareUpgrades, tell, waiting, WAITING_POLL, type Author, type Milestone, type Photo, type Status } from './common.js';
import { registerPage } from './shelf.js';

const CHECK_EVERY = 30 * 60 * 1000;

export function activate(p: PluginContext): void {
  p.settingsPage.register({ id: 'figurines', title: 'Author Figurines', icon: 'star', mount: (el) => mount(p, el) });
  registerPage(p);
  const check = () => void tell(p).catch(() => undefined);   // told next time
  check();
  const timer = window.setInterval(check, CHECK_EVERY);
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
      <div class="setting" data-fg-makerow hidden><div class="s-text"><div class="s-title">Figurines to make</div><div class="s-desc" data-fg-makestate></div></div>
        <div class="s-control"><button class="btn btn-sm btn-primary" data-fg-now>Make Now</button></div></div>
      <div class="setting"><div class="s-text"><div class="s-title">Image model</div><div class="s-desc" data-fg-model>…</div></div>
        <div class="s-control"><button class="btn btn-sm" data-fg-check>Check Again</button></div></div>
      <div class="setting stack"><div class="s-text"><div class="s-title">SerpApi key</div>
        <div class="s-desc">For Google Images. A free account at <a href="https://serpapi.com" target="_blank" rel="noopener">serpapi.com</a>
          gives 250 searches a month; each author takes one. The key stays on the server. <span data-fg-keystate></span></div></div>
        <div style="display:flex;gap:8px"><input class="input mono" type="password" data-fg-key autocomplete="off" spellcheck="false" placeholder="Paste the key">
          <button class="btn btn-sm" data-fg-savekey>Save</button></div></div>
    </div>
    <div data-fg-list></div>
    <p class="fg-more"><button class="btn btn-sm" data-fg-page>${icon('star', 'icon-sm')} Show the Figurines</button>
      Your collection, its quests and the milestones.</p>
    <input type="file" accept="image/jpeg,image/png,image/webp" data-fg-file hidden>`;
  const when = el.querySelector<HTMLElement>('[data-fg-when]')!;
  const modelState = el.querySelector<HTMLElement>('[data-fg-model]')!;
  const makeRow = el.querySelector<HTMLElement>('[data-fg-makerow]')!;
  const makeState = el.querySelector<HTMLElement>('[data-fg-makestate]')!;
  const makeButton = el.querySelector<HTMLButtonElement>('[data-fg-now]')!;
  const list = el.querySelector<HTMLElement>('[data-fg-list]')!;
  const keyState = el.querySelector<HTMLElement>('[data-fg-keystate]')!;
  const keyInput = el.querySelector<HTMLInputElement>('[data-fg-key]')!;
  const fileInput = el.querySelector<HTMLInputElement>('[data-fg-file]')!;
  let spare = 0;   // upgrades earned and not given yet
  let uploadFor = '';
  let making = false;
  let poll = 0;

  const credit = (ph: Photo) => ph.source === 'wikimedia'
    ? `${escapeHtml(ph.artist || 'Wikimedia Commons')}, ${ph.license_url ? `<a href="${escapeHtml(ph.license_url)}" target="_blank" rel="noopener">${escapeHtml(ph.license)}</a>` : escapeHtml(ph.license)}`
    : ph.source === 'upload' ? 'Your photo' : ph.source === 'link' ? `<a href="${escapeHtml(ph.page_url)}" target="_blank" rel="noopener noreferrer">Your link</a>` : `<a href="${escapeHtml(ph.page_url)}" target="_blank" rel="noopener noreferrer">Google Images</a>`;
  const how = (ph: Photo) => ph.match === 'orcid' ? 'Matched by ORCID' : ph.match === 'doi' ? 'Matched by a paper' : 'Found by name and institution';
  const photoHtml = (a: Author, ph: Photo) => `<figure class="fg-photo">
      <img src="${photoUrl(ph)}" alt="" loading="lazy">
      <figcaption>${how(ph)}<br>${credit(ph)}</figcaption>
      ${a.status === 'review' ? `<button class="btn btn-sm" data-fg-choose="${escapeHtml(a.key)}" data-photo="${ph.id}">${icon('check', 'icon-sm')} This is them</button>` : ''}
    </figure>`;
  const actions = (a: Author) => {
    const k = escapeHtml(a.key);
    switch (a.status) {
      case 'review': return `<button class="btn btn-ghost btn-sm" data-fg-act="none" data-key="${k}">None of these</button>
        <button class="btn btn-ghost btn-sm" data-fg-add="${k}">Add a photo</button>
        <button class="btn btn-ghost btn-sm" data-fg-link="${k}">Photo from a link</button>
        <button class="btn btn-ghost btn-sm" data-fg-act="skip" data-key="${k}">Skip this author</button>`;
      case 'no_photo': return `<button class="btn btn-sm" data-fg-add="${k}">Add a photo</button>
        <button class="btn btn-ghost btn-sm" data-fg-link="${k}">Photo from a link</button>
        <button class="btn btn-ghost btn-sm" data-fg-act="skip" data-key="${k}">Skip this author</button>`;
      case 'confirmed': return '';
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
      case 'confirmed': return (making ? 'Photo picked: the figurine is being made now (about two minutes each).' : `Photo picked: the figurine is made between ${hour(night[0])} and ${hour(night[1])}.`) + (a.error ? ` Last try: ${escapeHtml(a.error)}` : '');
      case 'made': return a.unlocked_at ? `Unlocked ${formatDate(a.unlocked_at, false)}.` : `Figurine made ${a.made_at ? formatDate(a.made_at, false) : ''}; it stays a silhouette on the shelf until the quest is done.`;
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
      <div class="fg-photos">${a.status === 'made' && a.unlocked_at ? `<figure class="fg-photo fg-figure${a.frame ? ` fg-frame-${escapeHtml(a.frame)}` : ''}"><img src="${figureUrl(a)}" alt="Figurine of ${escapeHtml(a.name)}"></figure>` : ''}${shown.map((ph) => photoHtml(a, ph)).join('')}</div>
      <div class="fg-actions">${actions(a)}</div></div>`;
  };

  const draw = (st: Status) => {
    night = st.night;
    if (making && !st.making) void tell(p).catch(() => undefined);   // done: say which are ready
    making = st.making;
    window.clearTimeout(poll);
    if (waiting(st)) poll = window.setTimeout(() => void refresh(), WAITING_POLL);
    when.textContent = st.running ? 'Looking for authors and photos…'
      : st.last_run ? `Last looked ${formatDate(st.last_run, true)}; next after ${formatDate(st.next_run || '', false)}.` + (st.last_note ? ` ${st.last_note}` : '')
      : 'Not looked yet.';
    keyState.textContent = st.serpapi_key_set ? 'A key is saved.' : st.web_search === 'serpapi' ? 'No key yet: only Wikimedia Commons is searched.' : '';
    if (st.model_status) modelState.textContent = st.model_status;
    // one button for every figurine waiting: they are made one after the other
    const waitingNow = st.authors.filter((a) => a.status === 'confirmed').length;
    makeRow.hidden = !waitingNow && !making;
    makeButton.disabled = making;
    makeButton.innerHTML = making ? '<span class="spinner"></span> Making…' : 'Make Now';
    makeState.textContent = making
      ? `Making ${waitingNow === 1 ? 'the figurine' : `${waitingNow} figurines`}, about two minutes each. This page updates when they are done.`
      : `${waitingNow === 1 ? 'One photo is' : `${waitingNow} photos are`} picked: made tonight between ${hour(night[0])} and ${hour(night[1])}, or now.`;
    const shown = st.authors.filter((a) => a.status !== 'rejected');
    list.innerHTML = shown.length ? `<div class="card">${shown.map(authorHtml).join('')}</div>` : '';
  };
  const refresh = async () => {
    try {
      spare = spareUpgrades((await p.backend.get<{ milestones: Milestone[] }>('/achievements')).milestones);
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
      const src = t.closest('figure')?.querySelector('img')?.getAttribute('src') || '';
      t.disabled = true;
      void act(async () => p.backend.post(`/authors/${enc(key)}/choose`, { photo_id: id, image: await cropped(src) }));
    } else if (t.dataset.fgLink) {
      const key = t.dataset.fgLink;
      const name = t.closest('.fg-author')?.querySelector('.s-title')?.firstChild?.textContent?.trim() || 'them';
      void act(async () => { await chooseFromLink(p, key, name); });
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
    } else if ('fgPage' in t.dataset) {
      p.pages.open(PAGE);
    } else if ('fgNow' in t.dataset) {
      making = true;
      makeButton.disabled = true;
      void act(async () => { await p.backend.post('/make-now'); });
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
  return () => { alive = false; window.clearTimeout(poll); };
}
