// Author Figurines' part of its section in Settings: when the next authors come, the photo search
// key, and the authors picked so far with their candidate photos. The review, the figurines and the
// shelf come in later versions; for now this shows what a run finds.
import type { PluginContext } from '../../../frontend/src/plugins/api.js';

interface Photo { id: number; source: string; match: string; page_url: string; license: string; license_url: string; artist: string }
interface Author {
  key: string; name: string; institution: string | null; rank: number; rarity: string; score: number;
  personal: number; citations: number | null; status: string; papers: string[]; photos: Photo[];
}
interface Status {
  runs: number; last_run: string | null; next_run: string | null; running: boolean; last_note: string;
  web_search: string; serpapi_key_set: boolean; authors: Author[];
}

const BASE = '/api/plugins/author-figurines';

export function activate(p: PluginContext): void {
  p.settingsPage.register({ id: 'figurines', title: 'Author Figurines', icon: 'star', mount: (el) => mount(p, el) });
}

function mount(p: PluginContext, el: HTMLElement): () => void {
  const { icon, escapeHtml, formatDate } = p.ui;
  let alive = true;
  el.innerHTML = `
    <p class="lead">Every few days, the most influential authors of your library not collected yet, each with
      photos found on Wikimedia Commons and, with a SerpApi key, Google Images. You will pick the right photo for each.</p>
    <div class="card">
      <div class="setting"><div class="s-text"><div class="s-title">Next authors</div><div class="s-desc" data-fg-when>…</div></div>
        <div class="s-control"><button class="btn btn-sm" data-fg-run>${icon('refresh', 'icon-sm')} Find Now</button></div></div>
      <div class="setting stack"><div class="s-text"><div class="s-title">SerpApi key</div>
        <div class="s-desc">For Google Images. A free account at <a href="https://serpapi.com" target="_blank" rel="noopener">serpapi.com</a>
          gives 250 searches a month; each author takes one. The key stays on the server. <span data-fg-keystate></span></div></div>
        <div style="display:flex;gap:8px"><input class="input mono" type="password" data-fg-key autocomplete="off" spellcheck="false" placeholder="Paste the key">
          <button class="btn btn-sm" data-fg-savekey>Save</button></div></div>
    </div>
    <div data-fg-list></div>`;
  const when = el.querySelector<HTMLElement>('[data-fg-when]')!;
  const list = el.querySelector<HTMLElement>('[data-fg-list]')!;
  const keyState = el.querySelector<HTMLElement>('[data-fg-keystate]')!;
  const keyInput = el.querySelector<HTMLInputElement>('[data-fg-key]')!;

  const photoHtml = (ph: Photo) => {
    const credit = ph.source === 'wikimedia'
      ? `${escapeHtml(ph.artist || 'Wikimedia Commons')}, ${ph.license_url ? `<a href="${escapeHtml(ph.license_url)}" target="_blank" rel="noopener">${escapeHtml(ph.license)}</a>` : escapeHtml(ph.license)}`
      : 'Google Images';
    const how = ph.match === 'orcid' ? 'Matched by ORCID' : ph.match === 'doi' ? 'Matched by a paper' : 'Found by name and institution';
    return `<figure class="fg-photo"><a href="${escapeHtml(ph.page_url)}" target="_blank" rel="noopener noreferrer">
      <img src="${BASE}/photo/${ph.id}" alt="" loading="lazy"></a><figcaption>${how}<br>${credit}</figcaption></figure>`;
  };
  const authorHtml = (a: Author) => `
    <div class="setting stack fg-author"><div class="s-text"><div class="s-title">${escapeHtml(a.name)}
      <span class="fg-rarity fg-${escapeHtml(a.rarity)}">${escapeHtml(a.rarity)}</span></div>
      <div class="s-desc">#${a.rank} in your library${a.institution ? ` · ${escapeHtml(a.institution)}` : ''} · ${a.papers.length} papers${a.citations != null ? ` · ${a.citations.toLocaleString()} citations` : ''}</div></div>
      ${a.photos.length ? `<div class="fg-photos">${a.photos.map(photoHtml).join('')}</div>` : '<div class="s-desc">No photo found.</div>'}</div>`;

  const draw = (st: Status) => {
    when.textContent = st.running ? 'Looking for authors and photos…'
      : st.last_run ? `Last found ${formatDate(st.last_run, true)}; next after ${formatDate(st.next_run || '', false)}.` + (st.last_note ? ` ${st.last_note}` : '')
      : 'Not looked yet.';
    keyState.textContent = st.serpapi_key_set ? 'A key is saved.' : st.web_search === 'serpapi' ? 'No key yet: only Wikimedia Commons is searched.' : '';
    list.innerHTML = st.authors.length ? `<div class="card">${st.authors.map(authorHtml).join('')}</div>` : '';
  };
  const refresh = async () => {
    try { const st = await p.backend.get<Status>('/status'); if (alive) draw(st); }
    catch (e) { if (alive) when.textContent = (e as Error).message; }
  };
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
  void refresh();
  return () => { alive = false; };
}
