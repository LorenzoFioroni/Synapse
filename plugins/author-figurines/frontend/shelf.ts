// The Figurines page: the shelf (made figurines by rarity; locked ones as their silhouette, or a
// question mark, with the quest that unlocks them), each figurine's card, and the milestones.
// The photo review stays in Settings, where the banner leads.
import type { PluginContext, PhoneNav } from '../../../frontend/src/plugins/api.js';
import { chooseFromLink, cropped, enc, figureUrl, hour, PAGE, silhouette, spareUpgrades, tell, waiting, WAITING_POLL, type Author, type Card, type Milestone, type Status } from './common.js';

const SHELVES: [string, string[]][] = [['Legendary', ['legendary']], ['Epic', ['epic']], ['Rare and common', ['rare', 'common']]];

interface View {
  /** Show the card of a figurine. */
  open(a: Author, host: HTMLElement, done: () => void): void;
  openNote(path: string): void;
  openItem(id: string): void;
}

export function registerPage(p: PluginContext): void {
  p.pages.register({
    id: PAGE, title: 'Figurines', icon: 'star',
    mount: (el) => mountShelf(p, el, {
      open: (a, host, done) => openModal(p, a, host, done),
      openNote: (path) => void p.notes.open(path),
      openItem: (id) => p.library.show(id),
    }),
    phone: (el, nav: PhoneNav) => mountShelf(p, el, {
      open: (a, _host, done) => nav.push({ title: a.name, mount: (box) => mountCard(p, a, box, { close: () => nav.back(), changed: done, openNote: nav.openNote, openItem: nav.openItem }) }),
      openNote: (path) => nav.openNote(path),
      openItem: (id) => nav.openItem(id),
    }),
  });
}

function mountShelf(p: PluginContext, el: HTMLElement, view: View): () => void {
  const { icon, escapeHtml, formatDate } = p.ui;
  let alive = true;
  let tab: 'shelf' | 'milestones' = 'shelf';
  let st: Status | null = null;
  let milestones: Milestone[] = [];
  let poll = 0;
  el.classList.add('fg-page');
  el.innerHTML = `
    <header class="fg-head"><div class="fg-sub" data-fg-sub></div>
      <div class="fg-tabs" role="tablist">
        <button class="fg-tab" role="tab" data-fg-tab="shelf">Shelf</button>
        <button class="fg-tab" role="tab" data-fg-tab="milestones">Milestones</button></div></header>
    <div data-fg-body></div>`;
  const sub = el.querySelector<HTMLElement>('[data-fg-sub]')!;
  const body = el.querySelector<HTMLElement>('[data-fg-body]')!;

  const tile = (a: Author) => {
    const made = a.status === 'made';
    const locked = !made || !a.unlocked_at;
    const note = !made ? (st!.making ? 'Being made now' : `Made tonight from ${hour(st!.night[0])}`)
      : locked && a.quest ? `${a.quest.text} · ${a.quest.progress}/${a.quest.goal}` : '';
    return `<button class="fg-tile${locked ? ' fg-locked' : ''}" data-fg-open="${escapeHtml(a.key)}" ${made ? '' : 'disabled'}
        aria-label="${escapeHtml(a.name)}${locked ? ', locked' : ''}">
      <span class="fg-bust fg-r-${escapeHtml(a.rarity)}${a.frame && !locked ? ` fg-frame-${escapeHtml(a.frame)}` : ''}">
        ${locked ? `<span class="fg-q" data-fg-sil="${escapeHtml(a.key)}">?</span>` : `<img src="${figureUrl(a)}" alt="" loading="lazy">`}
      </span>
      <span class="fg-plinth"></span>
      <span class="fg-name">${escapeHtml(a.name)}</span>
      ${note ? `<span class="fg-note">${escapeHtml(note)}</span>` : ''}
    </button>`;
  };
  const shelfHtml = (s: Status) => {
    const waiting = s.authors.filter((a) => a.status === 'review' || a.status === 'no_photo');
    const banner = waiting.length ? `<div class="fg-banner">${icon('star', 'icon-sm')}
      <span>${waiting.length === 1 ? `${escapeHtml(waiting[0].name)}: pick the right photo.` : `${waiting.length} new authors: pick their photos.`} Their figurines are made the night after.</span>
      <button class="btn btn-sm" data-fg-review>Review</button></div>` : '';
    const shown = s.authors.filter((a) => a.status === 'made' || a.status === 'confirmed');
    const shelves = SHELVES.map(([title, kinds]) => {
      const here = shown.filter((a) => kinds.includes(a.rarity)).sort((x, y) => x.rank - y.rank);
      return here.length ? `<section class="fg-shelf"><h3>${title}</h3><div class="fg-row">${here.map(tile).join('')}</div></section>` : '';
    }).join('');
    return banner + (shelves || `<p class="fg-empty">No figurines yet. ${s.last_run ? 'The next authors come soon.' : 'Find the first authors in Settings.'}</p>`);
  };
  const milestoneHtml = (m: Milestone) => `<div class="fg-milestone${m.earned_at ? ' fg-earned' : ''}">
      <span class="fg-medal">${icon(m.earned_at ? 'check' : 'flag', 'icon-sm')}</span>
      <div class="fg-m-text"><div class="fg-m-title">${escapeHtml(m.title)}</div>
        <div class="fg-m-desc">${escapeHtml(m.text)} · reward: ${m.reward === 'extra' ? 'an extra author' : 'a better frame'}${m.earned_at ? ` · earned ${formatDate(m.earned_at, false)}` : ''}</div></div>
      ${m.earned_at ? '' : `<progress max="${m.goal}" value="${m.value}"></progress><span class="fg-count">${m.value}/${m.goal}</span>`}
    </div>`;

  const draw = () => {
    if (!st || !alive) return;
    const made = st.authors.filter((a) => a.status === 'made');
    sub.textContent = `${made.filter((a) => a.unlocked_at).length} of ${made.length} unlocked`
      + (st.next_run ? ` · next authors after ${formatDate(st.next_run, false)}` : '');
    el.querySelectorAll<HTMLElement>('[data-fg-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.fgTab === tab)));
    body.innerHTML = tab === 'shelf' ? shelfHtml(st) : `<div class="fg-milestones">${milestones.map(milestoneHtml).join('')}</div>`;
    if (tab !== 'shelf') return;
    for (const a of st.authors) {
      if (a.status !== 'made' || a.unlocked_at || !a.silhouette) continue;
      void silhouette(a).then((url) => {
        const q = body.querySelector<HTMLElement>(`[data-fg-sil="${CSS.escape(a.key)}"]`);
        if (url && q && alive) q.outerHTML = `<img class="fg-sil" src="${url}" alt="">`;
      });
    }
  };
  const refresh = async () => {
    try {
      const [s, m] = await Promise.all([p.backend.get<Status>('/status'), p.backend.get<{ milestones: Milestone[] }>('/achievements')]);
      if (st?.making && !s.making) void tell(p).catch(() => undefined);   // done: say which are ready
      st = s; milestones = m.milestones;
      draw();
      window.clearTimeout(poll);
      if (alive && waiting(s)) poll = window.setTimeout(() => void refresh(), WAITING_POLL);
    } catch (e) { if (alive) body.textContent = (e as Error).message; }
  };

  el.addEventListener('click', (ev) => {
    const t = (ev.target as HTMLElement).closest<HTMLElement>('button');
    if (!t || !st) return;
    if (t.dataset.fgTab) { tab = t.dataset.fgTab as typeof tab; draw(); }
    else if ('fgReview' in t.dataset) p.settingsPage.open();
    else if (t.dataset.fgOpen) {
      const a = st.authors.find((x) => x.key === t.dataset.fgOpen);
      if (a) view.open(a, el, () => void refresh());
    }
  });
  const off = p.onChange((kinds) => { if (kinds.includes('plugins')) void refresh(); });
  void refresh();
  void tell(p).catch(() => undefined);
  return () => { alive = false; off(); window.clearTimeout(poll); el.classList.remove('fg-page'); };
}

function openModal(p: PluginContext, a: Author, host: HTMLElement, changed: () => void): void {
  const back = document.createElement('div');
  back.className = 'fg-modal-back';
  back.innerHTML = `<div class="fg-modal" role="dialog" aria-modal="true" aria-label="${p.ui.escapeHtml(a.name)}"></div>`;
  host.append(back);
  const box = back.firstElementChild as HTMLElement;
  let cleanup: (() => void) | void;
  const close = () => {
    if (cleanup) cleanup();
    back.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  back.addEventListener('click', (ev) => { if (ev.target === back) close(); });
  cleanup = mountCard(p, a, box, { close, changed, openNote: (path) => { close(); void p.notes.open(path); }, openItem: (id) => { close(); p.library.show(id); } });
  box.querySelector<HTMLElement>('[data-fg-close]')?.focus();
}

interface CardHooks { close(): void; changed(): void; openNote(path: string): void; openItem(id: string): void }

function mountCard(p: PluginContext, a: Author, el: HTMLElement, hooks: CardHooks): () => void {
  const { icon, escapeHtml, formatDate } = p.ui;
  let alive = true;
  const locked = !a.unlocked_at;
  const chosen = a.photos.find((ph) => ph.chosen);
  const credit = !chosen ? '' : chosen.source === 'wikimedia'
    ? `Photo: ${escapeHtml(chosen.artist || 'Wikimedia Commons')}, ${chosen.license_url ? `<a href="${escapeHtml(chosen.license_url)}" target="_blank" rel="noopener">${escapeHtml(chosen.license)}</a>` : escapeHtml(chosen.license)}, Wikimedia Commons`
    : chosen.source === 'upload' ? 'Photo: yours' : chosen.source === 'link' ? `Photo: <a href="${escapeHtml(chosen.page_url)}" target="_blank" rel="noopener noreferrer">from your link</a>` : `Photo: <a href="${escapeHtml(chosen.page_url)}" target="_blank" rel="noopener noreferrer">found on Google Images</a>`;
  const scholar = `https://scholar.google.com/scholar?q=${encodeURIComponent(`author:"${a.name}"`)}`;
  el.innerHTML = `<div class="fg-card">
    <div class="fg-card-art">
      <div class="fg-card-portrait fg-r-${escapeHtml(a.rarity)}${a.frame && !locked ? ` fg-frame-${escapeHtml(a.frame)}` : ''}">
        ${locked ? '<span class="fg-q" data-fg-sil>?</span>' : `<img src="${figureUrl(a)}" alt="Figurine of ${escapeHtml(a.name)}">`}</div>
      <div class="fg-credit">${credit}</div>
    </div>
    <div class="fg-card-info">
      <div class="fg-card-top"><div>
        <div class="fg-badges"><span class="fg-rarity fg-${escapeHtml(a.rarity)}">${escapeHtml(a.rarity)}</span>
          ${a.frame && !locked ? `<span class="fg-rarity">${a.frame === 'holo' ? 'Holographic' : 'Gold'} frame</span>` : ''}</div>
        <h2>${escapeHtml(a.name)}</h2>
        <div class="fg-sub">${a.institution ? `${escapeHtml(a.institution)} · ` : ''}#${a.rank} in your library · ${a.papers.length} paper${a.papers.length === 1 ? '' : 's'}${a.citations != null ? ` · ${a.citations.toLocaleString()} citations` : ''}</div>
      </div><button class="btn btn-ghost btn-icon fg-x" data-fg-close aria-label="Close">${icon('close')}</button></div>
      <div class="fg-callout">${locked
        ? `${icon('lock', 'icon-sm')} <span>${a.quest ? `Locked. Quest: ${escapeHtml(a.quest.text)} <progress max="${a.quest.goal}" value="${a.quest.progress}"></progress> ${a.quest.progress}/${a.quest.goal}` : 'Locked.'}</span>`
        : `${icon('unlock', 'icon-sm')} <span>Unlocked on ${formatDate(a.unlocked_at!, false)}${a.quest ? `, quest done: ${escapeHtml(a.quest.text.charAt(0).toLowerCase() + a.quest.text.slice(1))}` : ''}.</span>`}</div>
      <h3>Key papers in your library</h3><ul class="fg-list" data-fg-papers><li class="fg-dim">…</li></ul>
      <h3 data-fg-notes-head>Notes citing them</h3><ul class="fg-list" data-fg-notes></ul>
      <a class="fg-scholar" href="${scholar}" target="_blank" rel="noopener noreferrer">${icon('globe', 'icon-sm')} Search Google Scholar for ${escapeHtml(a.name)}</a>
      <div class="fg-actions" data-fg-actions></div>
    </div></div>
    <input type="file" accept="image/jpeg,image/png,image/webp" data-fg-file hidden>`;
  const actions = el.querySelector<HTMLElement>('[data-fg-actions]')!;
  const fileInput = el.querySelector<HTMLInputElement>('[data-fg-file]')!;
  if (locked) void silhouette(a).then((url) => {
    const q = el.querySelector('[data-fg-sil]');
    if (url && q && alive) q.outerHTML = `<img class="fg-sil" src="${url}" alt="">`;
  });

  const drawActions = (spare: number) => {
    const next = a.frame === 'gold' ? 'Holographic' : 'Gold';
    actions.innerHTML = `${!locked && spare && a.frame !== 'holo' ? `<button class="btn btn-sm" data-fg-do="frame">${icon('star', 'icon-sm')} ${next} frame (${spare} upgrade${spare > 1 ? 's' : ''})</button>` : ''}
      <button class="btn btn-ghost btn-sm" data-fg-do="regenerate">Make again</button>
      <button class="btn btn-ghost btn-sm" data-fg-photo>Use another photo</button>
      <button class="btn btn-ghost btn-sm" data-fg-link>Photo from a link</button>
      <button class="btn btn-ghost btn-sm" data-fg-do="unknown">Don't know them</button>
      <button class="btn btn-ghost btn-sm fg-danger" data-fg-do="skip">Wrong person: remove</button>`;
  };
  drawActions(0);
  const act = async (work: () => Promise<boolean | void>) => {
    try { if ((await work()) !== false) { hooks.changed(); hooks.close(); } }
    catch (e) { p.notify((e as Error).message, { type: 'error', transient: true }); }
  };
  el.addEventListener('click', (ev) => {
    const t = (ev.target as HTMLElement).closest<HTMLElement>('button, [data-fg-item], [data-fg-note]');
    if (!t) return;
    if ('fgClose' in t.dataset) hooks.close();
    else if (t.dataset.fgItem) hooks.openItem(t.dataset.fgItem);
    else if (t.dataset.fgNote) hooks.openNote(t.dataset.fgNote);
    else if ('fgPhoto' in t.dataset) { fileInput.value = ''; fileInput.click(); }
    else if ('fgLink' in t.dataset) {
      void act(async () => {
        if (!(await chooseFromLink(p, a.key, a.name))) return false;
        p.notify(`${a.name}: the figurine is made again tonight from that photo.`, { type: 'info', transient: true });
      });
    }
    else if (t.dataset.fgDo) {
      const what = t.dataset.fgDo;
      void act(async () => {
        if (what === 'skip' && !(await p.ui.confirm('Its images are deleted and this author is never picked again.', { title: 'Remove this figurine?', confirm: 'Remove', danger: true }))) return false;
        if (what === 'unknown' && !(await p.ui.confirm('Its images are deleted, and another author you are more likely to know comes in a few minutes.', { title: `Replace ${a.name}?`, confirm: 'Replace', danger: true }))) return false;
        await p.backend.post(`/authors/${enc(a.key)}/${what}`);
        if (what === 'regenerate') p.notify(`${a.name}: a new figurine is made tonight.`, { type: 'info', transient: true });
      });
    }
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    void act(async () => {
      try { await p.backend.post(`/authors/${enc(a.key)}/choose`, { image: await cropped(url) }); }
      finally { URL.revokeObjectURL(url); }
      p.notify(`${a.name}: the figurine is made again tonight from your photo.`, { type: 'info', transient: true });
    });
  });

  void (async () => {
    try {
      const [card, ms] = await Promise.all([
        p.backend.get<Card>(`/authors/${enc(a.key)}/card`),
        p.backend.get<{ milestones: Milestone[] }>('/achievements'),
      ]);
      if (!alive) return;
      drawActions(spareUpgrades(ms.milestones));
      const papers = el.querySelector<HTMLElement>('[data-fg-papers]')!;
      papers.innerHTML = card.papers.map((ph) => {
        const why = [ph.cited_by_library ? `cited by ${ph.cited_by_library} of your papers` : '', ph.notes ? `cited in ${ph.notes} note${ph.notes > 1 ? 's' : ''}` : ''].filter(Boolean);
        return `<li><a href="#" data-fg-item="${escapeHtml(ph.id)}">${escapeHtml(ph.title || 'Untitled')}</a>${ph.year ? ` · ${ph.year}` : ''}${why.length ? ` · ${why.join(', ')}` : ''}</li>`;
      }).join('') || '<li class="fg-dim">None left in the library.</li>';
      const notes = el.querySelector<HTMLElement>('[data-fg-notes]')!;
      notes.innerHTML = card.notes.map((n) => `<li><a href="#" data-fg-note="${escapeHtml(n.path)}">${escapeHtml(n.title)}</a></li>`).join('')
        + (card.note_count > card.notes.length ? `<li class="fg-dim">and ${card.note_count - card.notes.length} more</li>` : '');
      if (!card.notes.length) { notes.remove(); el.querySelector('[data-fg-notes-head]')?.remove(); }
    } catch (e) { if (alive) el.querySelector<HTMLElement>('[data-fg-papers]')!.innerHTML = `<li class="fg-dim">${escapeHtml((e as Error).message)}</li>`; }
  })();
  el.addEventListener('click', (ev) => { if ((ev.target as HTMLElement).closest('a[href="#"]')) ev.preventDefault(); }, true);
  return () => { alive = false; };
}
