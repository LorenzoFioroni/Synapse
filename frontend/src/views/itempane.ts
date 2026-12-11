// Right-hand item pane: editable metadata, authors, abstract, attachments.
import * as A from '../actions.js';
import { itemSections } from '../extend.js';
import { type ApiError, api, openAttachment, openPdfInNewWindow } from '../api.js';
import { icon, typeIcon } from '../icons.js';
import { byId, currentSource, emit, fieldText, folderById, folderPath, itemTypeLabel, on, selectedItems, state } from '../store.js';
import { openMenu } from '../ui/menu.js';
import { toast, toastError } from '../ui/toast.js';
import { copyText, debounce, escapeHtml, formatDate, plural, shortAuthors, storage, store } from '../util.js';
import { openExport } from './exportDialog.js';
import { copyKeys, deleteAttachment, downloadAttachment, pickFiles, renameAttachment } from './itemlist/menus.js';
import { openMetadataReview } from './metadataReview.js';
import { confirmKeyChange } from './notes/rekeyDialog.js';
import { fetchReferencesBulk, fillReferences } from './referencesSection.js';
import { addSelectionToFolder, editTagsDialog, pickFolder, tagInput } from './organizeDialogs.js';
import { fillReasons, outsideFields, outsideHeader, outsideInfo, reasonsBody } from './itempane/outside.js';
import type { Item, ItemFieldValue, ItemNotes } from '../types.js';

let root: HTMLElement;
let shownId: string | null = null;
// Sections open/closed: the user's choice per section, else the default (Abstract and
// References start collapsed; Notes, Info, Folder & Tags and Attachments open).
const DEFAULT_COLLAPSED = new Set(['abstract', 'references']);
const sectionState: Record<string, boolean> = storage<Record<string, boolean> | null>('zc.sectionState', null)
  || Object.fromEntries(storage<string[]>('zc.collapsedSections', []).map((id) => [id, true]));   // older setting
const isCollapsed = (id: string) => (id in sectionState ? sectionState[id] : DEFAULT_COLLAPSED.has(id));
let showAllFields = storage('zc.showAllFields', false);
// Sections plugins add (extend.ts): mounted once the selection rests, cleaned up before the pane
// is drawn again.
let sectionCleanups: (() => void)[] = [];
const phone = matchMedia('(max-width: 700px)');
function cleanupSections(): void {
  for (const fn of sectionCleanups.splice(0)) {
    try { fn(); } catch (e) { console.error(e); }
  }
}

export function initItemPane(): void {
  root = document.getElementById('item-pane')!;
  root.addEventListener('click', handleClick);
  root.addEventListener('dragover', (e) => { if (shownId && [...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
  root.addEventListener('drop', (e) => {
    if (shownId && e.dataTransfer?.files.length && !e.defaultPrevented) { e.preventDefault(); A.uploadAttachments(shownId, e.dataTransfer.files); }
  });
  on('selection', () => {
    render();
    document.body.classList.toggle('mobile-item-open', phone.matches && selectedItems().length > 0);
  });
  on('workspace', () => {
    if (document.body.dataset.workspace) document.body.classList.remove('mobile-item-open');
  });
  on('items', () => render());
  on('item-updated', (id) => { if (id === shownId) refreshHeader(); });
  itemSections.subscribe(() => render(true));
  on('item-fields', () => {
    // plugins' fields appeared or their values changed: the section, without redrawing the pane
    const it = shownId ? byId(shownId) : undefined;
    const has = !!root.querySelector('[data-ip-pfields]');
    if (!it) return;
    if (has !== !!state.fieldDefs.length) render(true); else if (has) fillPluginFields(it);
  });
  on('focus-field', ({ id, field }) => {
    if (shownId !== id) render(true);
    setTimeout(() => {
      const el = root.querySelector<HTMLElement>(`[data-field="${field}"]`);
      if (el) { el.focus(); selectAll(el); }
    }, 30);
  });
  render();
}

function selectAll(el: HTMLElement): void {
  if (el.isContentEditable) {
    const r = document.createRange(); r.selectNodeContents(el);
    const s = getSelection()!; s.removeAllRanges(); s.addRange(r);
  } else (el as HTMLInputElement).select?.();
}

function render(force = false): void {
  const items = selectedItems();
  if (items.length === 1) {
    const it = items[0];
    if (it._outside) {   // a paper from a plugin's list, not in the library
      if (it.id !== shownId || force) renderOutside(it);
      return;
    }
    // don't clobber a field the user is typing in
    if (!force && it.id === shownId && root.contains(document.activeElement) && document.activeElement !== document.body) return;
    const cached = it._lean && whole.get(it.id);
    if (cached && cached.date_modified === it.date_modified) {   // fetched before and unchanged since
      const i = state.items.indexOf(it);
      // plugins' field values change without touching date_modified: the list's copy is the newer one
      const merged: Item = { ...cached };
      if (it._f) merged._f = it._f; else delete merged._f;
      if (i >= 0) state.items[i] = merged;
      renderItem(state.items[i] || cached);
      return;
    }
    renderItem(it);
    if (it._lean) loadWhole(it.id);
  } else if (items.length > 1) {
    shownId = null;
    renderMulti(items);
  } else {
    shownId = null;
    renderEmpty();
  }
}

/** The list holds lean items (no abstract, no empty fields): fetch the whole one for the pane. */
const loading = new Set<string>();
const whole = new Map<string, Item>();   // id → last whole item fetched (the list reloads lean copies)
async function loadWhole(id: string): Promise<void> {
  if (loading.has(id)) return;
  loading.add(id);
  try {
    const full = await api.getItem(id);
    if (whole.size > 200) whole.clear();
    whole.set(id, full);
    const i = state.items.findIndex((x) => x.id === id);
    if (i < 0 || !state.items[i]._lean) return;   // edited meanwhile: the store already has a newer whole item
    // replace (not merge): fields the lean copy left out because they were empty stay empty
    state.items[i] = { ...full };
    if (shownId !== id) return;
    const typing = root.contains(document.activeElement) && document.activeElement !== document.body;
    if (!typing) renderItem(state.items[i]);
    else {   // only fill in the abstract, leave the field being typed in alone
      const slot = root.querySelector('[data-abstract-loading]');
      if (slot) slot.outerHTML = fv('abstract', full.abstract, { multiline: true, placeholder: 'Add an abstract…' });
    }
  } catch { /* the pane keeps the lean copy */ } finally { loading.delete(id); }
}

function renderEmpty(): void {
  cleanupSections();
  const n = state.view.startsWith('source:') ? state.items.length : state.counts[state.view as keyof typeof state.counts] || 0;
  const src = currentSource();
  const where = ({ trash: 'in the Trash', duplicates: 'look like duplicates' } as Record<string, string>)[state.view] || (src ? `in ${src.title}` : 'in your library');
  const tip = state.view === 'duplicates' && n ? '<p class="subtle">Select one item of a group and choose “Keep This One” to trash the others.</p>' : '';
  root.innerHTML = `<div class="empty-state">${icon(state.view === 'trash' ? 'trash' : 'doc')}
    <h3>${state.view === 'trash' ? 'Trash' : 'No item selected'}</h3>
    <p class="muted">${plural(n, 'item')} ${where}.</p>${tip}</div>`;
}

function renderMulti(items: Item[]): void {
  cleanupSections();
  const outside = items.filter((i) => i._outside);
  if (outside.length) {   // papers from a plugin's list: all they offer is being added
    const inLib = items.length - outside.length;
    root.innerHTML = `${mobileBack()}<div class="multi"><div class="count">${outside.length}</div><div class="muted">${outside.length === 1 ? 'paper' : 'papers'} not in your library${inLib ? ` (and ${inLib} that are)` : ''}</div>
      <div class="actions"><button class="btn btn-primary" data-a="add">${icon('plus')} Add to My Library</button>
        <button class="btn" data-a="add-folder">${icon('folderPlus')} Add to Folder…</button></div></div>`;
    root.querySelector('.actions')!.addEventListener('click', async (e) => {
      const a = (e.target as Element).closest<HTMLElement>('[data-a]')?.dataset.a;
      if (a === 'add') A.addOutside(outside);
      if (a === 'add-folder') { const fid = await pickFolder({ title: `Add ${outside.length} Papers to Folder` }); if (fid !== undefined) A.addOutside(outside, fid); }
    });
    return;
  }
  const ids = items.map((i) => i.id);
  const trash = state.view === 'trash';
  root.innerHTML = `${mobileBack()}<div class="multi"><div class="count">${items.length}</div><div class="muted">items selected</div>
    <div class="actions">
      ${trash ? `<button class="btn" data-a="restore">${icon('restore')} Restore to Library</button>
                 <button class="btn btn-danger" data-a="delete">${icon('trash')} Delete Permanently</button>`
    : `<button class="btn" data-a="move">${icon('folderPlus')} Add to Folder…</button>
       <button class="btn" data-a="tags">${icon('tag')} Tags…</button>
       <button class="btn" data-a="metadata">${icon('sparkle')} Retrieve Metadata…</button>
       <button class="btn" data-a="find-pdfs">${icon('find')} Find PDFs${(() => { const n = items.filter((i) => !(i.attachments || []).length).length; return n && n < items.length ? ` (${n} missing)` : ''; })()}</button>
       <button class="btn" data-a="references">${icon('link')} Fetch References</button>
       <button class="btn" data-a="export">${icon('export')} Export…</button>
       <button class="btn" data-a="keys">${icon('key')} Copy Citation Keys</button>
       <button class="btn" data-a="regen">${icon('refresh')} Regenerate Keys</button>
       <button class="btn btn-danger" data-a="trash">${icon('trash')} Move to Trash</button>`}
    </div></div>`;
  root.querySelector('.actions')!.addEventListener('click', (e) => {
    const a = (e.target as Element).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (a === 'move') addSelectionToFolder(ids);
    if (a === 'tags') editTagsDialog(ids);
    if (a === 'metadata') openMetadataReview(ids);
    if (a === 'find-pdfs') A.findPdfs(ids);
    if (a === 'references') fetchReferencesBulk(ids);
    if (a === 'export') openExport(ids);
    if (a === 'keys') copyKeys(items);
    if (a === 'regen') A.regenerateCitekeys(ids);
    if (a === 'trash') A.trashSelected();
    if (a === 'restore') A.restoreSelected();
    if (a === 'delete') A.deleteForever(ids);
  });
}

/* ------------------------------------------------------------ one item */
function fieldLabel(key: string, type: string): string {
  const s = state.schema!;
  if (key === 'journal') return s.containerLabels[type] || 'Publication';
  return s.fieldLabelOverrides[type]?.[key] || s.fields.find((f) => f.key === key)?.label || key;
}

// Info: the citation key first, then the fields that identify the work; everything else
// (type-specific details, URL, Extra, rare identifiers…) is behind "Show more fields".
const MAIN_FIELDS = ['year', 'journal', 'doi'];

function infoFieldKeys(it: Item): { main: string[]; more: string[] } {
  const s = state.schema!;
  const type = it.item_type || 'journalArticle';
  const typeFields = s.typeFields[type] || [];
  const main = MAIN_FIELDS.filter((k) => k !== 'journal' || typeFields.includes('journal'));
  const shown = new Set(['citation_key', 'title', 'authors', 'item_type', 'abstract', ...main]);
  const more: string[] = [];
  for (const k of [...typeFields, ...s.commonFields, ...s.fields.filter((f) => f.editable).map((f) => f.key)]) {
    if (!shown.has(k) && !more.includes(k)) more.push(k);
  }
  return { main, more };
}

function fv(key: string, value: unknown, { multiline = false, placeholder = '' } = {}): string {
  const v = value === null || value === undefined ? '' : String(value);
  return `<div class="fv" contenteditable="plaintext-only" spellcheck="${multiline ? 'true' : 'false'}" data-field="${key}"
    data-multiline="${multiline}" data-empty="${v === ''}" data-placeholder="${escapeHtml(placeholder)}">${escapeHtml(v)}</div>`;
}

function section(id: string, title: string, bodyHtml: string, { count = '' as string | number, act = '' } = {}): string {
  return `<div class="section ${isCollapsed(id) ? 'collapsed' : ''}" data-section="${id}">
    <button class="section-head">${icon('chevronDown', 'icon-sm chev')}${title}${count !== '' ? ` <span class="count">${count}</span>` : ''}${act ? `<span class="act">${act}</span>` : ''}</button>
    <div class="section-body">${bodyHtml}</div></div>`;
}

function renderItem(it: Item): void {
  cleanupSections();
  shownId = it.id;
  const type = it.item_type || 'journalArticle';
  const trash = state.view === 'trash';
  const { main, more } = infoFieldKeys(it);
  const typeOptions = state.schema!.itemTypes.map((t) => `<option value="${t.key}" ${t.key === type ? 'selected' : ''}>${escapeHtml(t.label)}</option>`).join('');

  const fieldRow = (key: string) => {
    let tools = '';
    if (key === 'doi' && it.doi) tools = `<button class="icon-btn" data-tool="open-doi" title="Open DOI">${icon('open', 'icon-sm')}</button>`;
    if (key === 'url' && it.url) tools = `<button class="icon-btn" data-tool="open-url" title="Open URL">${icon('open', 'icon-sm')}</button>`;
    if (key === 'citation_key') tools = `<button class="icon-btn" data-tool="copy-key" title="Copy">${icon('copy', 'icon-sm')}</button><button class="icon-btn" data-tool="regen-key" title="Regenerate from pattern">${icon('refresh', 'icon-sm')}</button>`;
    const multiline = ['extra'].includes(key);
    return `<div class="field-row"><label title="${escapeHtml(fieldLabel(key, type))}">${escapeHtml(fieldLabel(key, type))}</label>
      <div style="display:flex;align-items:start;gap:2px;min-width:0">${fv(key, it[key], { multiline, placeholder: '' })}${tools ? `<span class="field-tools">${tools}</span>` : ''}</div></div>`;
  };

  const authors = (it.authors || '').split(';').map((a) => a.trim()).filter(Boolean);
  const authorRows = (authors.length ? authors : ['']).map((a) => authorRow(a)).join('');

  const info = `
    ${fieldRow('citation_key')}
    <div class="field-row"><label>Title</label>${fv('title', it.title, { multiline: true, placeholder: 'Untitled' })}</div>
    <div class="field-row"><label>Authors</label><div class="authors">${authorRows}</div></div>
    ${main.map(fieldRow).join('')}
    ${showAllFields ? `
    <div class="field-row"><label>Item Type</label><select class="fv" data-field="item_type">${typeOptions}</select></div>
    ${more.map(fieldRow).join('')}
    <div class="field-row"><label>Date Added</label><div class="fv readonly">${escapeHtml(formatDate(it.date_added, true))}</div></div>
    <div class="field-row"><label>Modified</label><div class="fv readonly">${escapeHtml(formatDate(it.date_modified, true))}</div></div>` : ''}
    <button class="more-toggle" data-tool="more">${showAllFields ? 'Show fewer fields' : `Show ${more.length + 1} more fields`}</button>`;

  const atts = it.attachments || [];
  const attHtml = `<div class="att-list">${atts.map((a) => `
      <div class="att" data-att="${a.id}" title="Open ${escapeHtml(a.name)}">${icon('pdf')}
        <div style="flex:1;min-width:0"><div class="att-name">${escapeHtml(a.name || 'Attachment')}</div>
        <div class="att-meta">PDF · added ${escapeHtml(formatDate(a.date_added))}</div></div>
        <button class="icon-btn" data-att-download="${a.id}" title="Download PDF" aria-label="Download ${escapeHtml(a.name || 'PDF')}">${icon('download', 'icon-sm')}</button>
        <button class="icon-btn" data-att-menu="${a.id}" title="More">${icon('drag', 'icon-sm')}</button></div>`).join('')}</div>
    ${trash ? '' : `<div class="att-drop" data-tool="add-pdf">${icon('paperclip', 'icon-sm')} Drop a PDF here or click to attach</div>`}`;

  const snippet = state.hits[it.id]?.fulltext;
  root.innerHTML = `
    <div class="ip-header">
      ${mobileBack()}
      <div class="ip-type">${typeIcon(type, 'icon-sm')} <span data-h="type">${escapeHtml(itemTypeLabel(type))}</span>${trash ? ' <span class="badge warn">In Trash</span>' : ''}</div>
      <h2 class="ip-title" data-h="title">${escapeHtml(it.title || 'Untitled')}</h2>
      <div class="ip-sub" data-h="sub">${escapeHtml(subline(it))}</div>
      ${state.view === 'duplicates' ? `<div class="ip-actions"><button class="btn btn-sm btn-primary" data-tool="keep-only">${icon('check', 'icon-sm')} Keep This One, Trash the Others</button></div>` : ''}
      <div class="ip-actions">
        ${trash ? `<button class="btn btn-sm" data-tool="restore">${icon('restore', 'icon-sm')} Restore</button>`
    : `${atts.length ? `<button class="btn btn-sm btn-primary" data-tool="open-pdf">${icon('pdf', 'icon-sm')} Open PDF</button>`
    : `<button class="btn btn-sm" data-tool="find-pdf" title="Look for an open-access PDF online">${icon('find', 'icon-sm')} Find PDF</button>`}
           <button class="btn btn-sm" data-tool="metadata" title="Fetch metadata from Crossref/arXiv and review changes">${icon('sparkle', 'icon-sm')} Retrieve Metadata</button>
           <button class="icon-btn" data-tool="more-menu" title="More actions">${icon('drag', 'icon-sm')}</button>`}
      </div>
    </div>
    <div class="ip-body">
      ${snippet && state.query ? section('fulltext', 'Full-text match', `<div class="ft-snippet">${snippet}</div>`) : ''}
      ${it.reasons?.length && state.view.startsWith('source:') ? section('why', 'Why It Is Here', reasonsBody(it.reasons)) : ''}
      ${section('info', 'Info', info)}
      ${section('abstract', 'Abstract', it._lean   // the list has no abstracts: shown once the whole item is here (not editable before, so it is never overwritten)
    ? '<div class="muted" data-abstract-loading>Loading…</div>'
    : fv('abstract', it.abstract, { multiline: true, placeholder: 'Add an abstract…' }))}
      ${state.settings.notes_enabled !== false ? section('notes', 'Notes', '<div class="ip-notes" data-ip-notes><span class="muted">Loading…</span></div>') : ''}
      ${trash ? '' : section('organize', 'Folder &amp; Tags', `
        <div class="field-row"><label>${(it.folder_ids || []).length > 1 ? 'Folders' : 'Folder'}</label>
          <div class="folder-chips">${(it.folder_ids || []).filter((f) => folderById(f)).map((f) => `
            <span class="folder-chip" data-open-folder="${f}" title="Open this folder">${icon('folder', 'icon-sm')}<span>${escapeHtml(folderPath(f).join(' / '))}</span>
              <button class="x" data-remove-folder="${f}" title="Remove from this folder (the item stays in your library)">${icon('close', 'icon-sm')}</button></span>`).join('')}
            <button class="folder-add" data-tool="pick-folder" title="Add to a folder — an item can be in several">${icon('plus', 'icon-sm')} ${(it.folder_ids || []).length ? 'Add' : 'Add to folder'}</button>
          </div></div>
        <div class="field-row"><label>Tags</label><div class="ip-tags"></div></div>`, { count: (it.tags || []).length || '' })}
      ${section('references', 'References', '<div class="ip-refs" data-ip-refs><span class="muted">Loading…</span></div>')}
      ${section('attachments', 'Attachments', attHtml, { count: atts.length })}
      ${state.fieldDefs.length ? section('plugin-fields', 'From Plugins', '<div class="ip-pfields" data-ip-pfields><span class="muted">Loading…</span></div>') : ''}
      ${extraSections(it)}
    </div>`;
  bindItem(it);
  // Notes and references take a request each: wait until the selection rests, so holding an
  // arrow key through a big library does not queue hundreds of them.
  clearTimeout(fillTimer);
  const fill = () => {
    if (shownId !== it.id) return;
    fillNotes(it);
    fillReferences(root.querySelector<HTMLElement>('[data-ip-refs]')!, it, () => shownId === it.id);
    fillPluginFields(it);
    const why = root.querySelector<HTMLElement>('.ip-reasons');
    if (why && it.reasons) fillReasons(why, it.reasons, () => shownId === it.id);
    mountSections(it);
  };
  if (Date.now() - lastFill > FILL_SETTLE_MS) { lastFill = Date.now(); fill(); }
  else fillTimer = setTimeout(() => { lastFill = Date.now(); fill(); }, FILL_SETTLE_MS);
}
/** "From Plugins": the values plugins attach to this item (per-item fields), with where and when
    each was fetched. */
async function fillPluginFields(it: Item): Promise<void> {
  const el = root.querySelector<HTMLElement>('[data-ip-pfields]');
  if (!el) return;
  let fields: ItemFieldValue[];
  try { fields = (await api.itemFields(it.id)).fields; } catch (e) { el.innerHTML = `<span class="muted">${escapeHtml((e as Error).message)}</span>`; return; }
  if (shownId !== it.id || !el.isConnected) return;
  el.innerHTML = fields.map((f) => {
    const value = f.value !== null && f.value !== undefined
      ? (f.type === 'url' ? `<a href="${escapeHtml(String(f.value))}" target="_blank" rel="noopener">${escapeHtml(String(f.value))}</a>` : escapeHtml(fieldText(f, f.value)))
      : `<span class="muted">${f.checked ? 'Not found' : 'Not fetched yet'}</span>`;
    const from = [f.source && (f.source_url ? `<a href="${escapeHtml(f.source_url)}" target="_blank" rel="noopener">${escapeHtml(f.source)}</a>` : escapeHtml(f.source)),
      f.updated && escapeHtml(ago(f.updated))].filter(Boolean).join(' · ');
    return `<div class="field-row" data-pfield="${escapeHtml(f.id)}"><label title="${escapeHtml(`${f.label} (${f.plugin_name})${f.description ? `: ${f.description}` : ''}`)}">${escapeHtml(f.label)}</label>
      <div class="fv readonly">${value}${from ? ` <span class="pf-from">${from}</span>` : ''}</div></div>`;
  }).join('') || '<span class="muted">No plugin adds fields.</span>';
}

/** "3 days ago" for a time in seconds since the epoch. */
function ago(secs: number): string {
  const d = (Date.now() / 1000 - secs) / 86400;
  if (d < 1 / 24) return 'just now';
  if (d < 1) return `${Math.round(d * 24)} h ago`;
  if (d < 60) return `${plural(Math.round(d), 'day')} ago`;
  return formatDate(new Date(secs * 1000).toISOString());
}

/** The sections plugins add for this item (their bodies are filled by mountSections). */
function extraSections(it: Item): string {
  return itemSections.all().filter((sec) => { try { return !sec.when || sec.when(it); } catch { return false; } })
    .map((sec) => section(`x:${sec.id}`, `${escapeHtml(sec.title)}${sec.source ? ` <span class="ip-source">${escapeHtml(sec.source)}</span>` : ''}`,
      `<div class="ip-ext" data-ext="${escapeHtml(sec.id)}"${sec.owner ? ` data-plugin="${escapeHtml(sec.owner)}"` : ''}></div>`)).join('');
}

function mountSections(it: Item): void {
  root.querySelectorAll<HTMLElement>('[data-ext]').forEach((el) => {
    const sec = itemSections.get(el.dataset.ext!);
    if (!sec || el.dataset.mounted) return;
    el.dataset.mounted = '1';
    try {
      const r = sec.mount(el, it);
      if (typeof r === 'function') sectionCleanups.push(r);
    } catch (e) { el.innerHTML = `<span class="muted">${escapeHtml((e as Error).message)}</span>`; }
  });
}
const FILL_SETTLE_MS = 180;
let fillTimer: ReturnType<typeof setTimeout> | undefined, lastFill = 0;

/** A paper outside the library (from a plugin's list): what is known about it, why it is listed,
    and buttons to add it. Nothing here is editable: the paper is not stored anywhere yet. */
function renderOutside(it: Item): void {
  cleanupSections();
  shownId = it.id;
  const pluginFields = outsideFields(it);
  root.innerHTML = `${mobileBack()}${outsideHeader(it)}
    <div class="ip-body">
      ${it.reasons?.length ? section('why', 'Why It Is Here', reasonsBody(it.reasons)) : ''}
      ${section('info', 'Info', outsideInfo(it))}
      ${it.abstract ? section('outside-abstract', 'Abstract', `<div class="fv readonly ip-abstract">${escapeHtml(it.abstract)}</div>`) : ''}
      ${pluginFields ? section('plugin-fields', 'From Plugins', pluginFields) : ''}
      ${extraSections(it)}
    </div>`;
  bindSections();
  clearTimeout(fillTimer);
  fillTimer = setTimeout(() => {
    if (shownId !== it.id) return;
    const why = root.querySelector<HTMLElement>('.ip-reasons');
    if (why && it.reasons) fillReasons(why, it.reasons, () => shownId === it.id);
    mountSections(it);
  }, FILL_SETTLE_MS);
}

/* ---------------------------------------------------------------- notes */
async function fillNotes(it: Item): Promise<void> {
  const el = root.querySelector<HTMLElement>('[data-ip-notes]');
  if (!el) return;
  let res: ItemNotes;
  try { res = await api.itemNotes(it.id); } catch (e) { el.innerHTML = `<span class="muted">${escapeHtml((e as Error).message)}</span>`; return; }
  if (shownId !== it.id || !el.isConnected) return;
  if (!res.key) { el.innerHTML = '<span class="muted">Give this item a citation key to write notes about it.</span>'; return; }
  const trash = state.view === 'trash';
  const paper = res.paper_notes[0];
  const byNote = new Map<string, { title: string | null; path: string; refs: ItemNotes['citing'] }>();
  for (const c of res.citing) {
    if (paper && c.path === paper.path) continue;           // its own paper note is shown above
    (byNote.get(c.path) || byNote.set(c.path, { title: c.source_title, path: c.path, refs: [] }).get(c.path)!).refs.push(c);
  }
  const head = paper
    ? `<button class="ip-note paper" data-open-note="${escapeHtml(paper.path)}">${icon('edit', 'icon-sm')}<span class="nm">${escapeHtml(paper.title || 'Paper note')}</span><span class="muted">paper note</span></button>`
    : (trash ? '' : `<button class="btn btn-sm" data-tool="new-paper-note">${icon('plus', 'icon-sm')} Create paper note</button>`);
  const list = [...byNote.values()].map((n) => `
    <div class="ip-cited">
      <button class="ip-note" data-open-note="${escapeHtml(n.path)}" data-open-line="${n.refs[0].line}">${icon('doc', 'icon-sm')}<span class="nm">${escapeHtml(n.title || n.path)}</span>
        ${n.refs.length > 1 ? `<span class="muted">×${n.refs.length}</span>` : ''}</button>
      ${n.refs.slice(0, 3).map((r) => `<button class="ip-quote" data-open-note="${escapeHtml(n.path)}" data-open-line="${r.line}">${escapeHtml(r.context)}</button>`).join('')}
    </div>`).join('');
  el.innerHTML = `${head}${list ? `<div class="ip-cited-label">Cited in</div>${list}` : (paper ? '' : '<div class="muted ip-none">No note cites this item yet.</div>')}`;
  const count = root.querySelector('[data-section="notes"] .section-head');
  const n = (paper ? 1 : 0) + byNote.size;
  if (count && n && !count.querySelector('.count')) count.insertAdjacentHTML('beforeend', ` <span class="count">${n}</span>`);
}

function subline(it: Item): string {
  return [shortAuthors(it.authors), it.year, it.journal].filter(Boolean).join(' · ');
}

function refreshHeader(): void {
  const it = shownId && byId(shownId);
  if (!it) return;
  const t = root.querySelector('[data-h="title"]');
  if (t) t.textContent = it.title || 'Untitled';
  const s = root.querySelector('[data-h="sub"]');
  if (s) s.textContent = subline(it);
  // reflect server-side changes (e.g. an auto-generated citation key) in fields not being edited
  root.querySelectorAll<HTMLElement>('.fv[contenteditable][data-field]').forEach((el) => {
    if (el === document.activeElement) return;
    const v = it[el.dataset.field!] == null ? '' : String(it[el.dataset.field!]);
    if (el.textContent !== v) { el.textContent = v; el.dataset.empty = v === '' ? 'true' : 'false'; }
  });
}

function authorRow(a: string): string {
  const [last, first] = a.includes(',') ? a.split(/,(.*)/s).map((x) => (x || '').trim()) : [a, ''];
  return `<div class="author-row">
    <input class="last" placeholder="Last" value="${escapeHtml(last)}" aria-label="Last name">
    <input class="first" placeholder="First" value="${escapeHtml(first)}" aria-label="First name">
    <button class="icon-btn" data-author="remove" title="Remove author" tabindex="-1">${icon('minus', 'icon-sm')}</button>
    <button class="icon-btn" data-author="add" title="Add author below" tabindex="-1">${icon('plus', 'icon-sm')}</button></div>`;
}

/** Sections open and close on a click on their heading (remembered per section). */
function bindSections(): void {
  root.querySelectorAll('.section-head').forEach((b) => b.addEventListener('click', (e) => {
    if ((e.target as Element).closest('.act')) return;
    const sec = b.parentElement!;
    sectionState[sec.dataset.section!] = sec.classList.toggle('collapsed');
    store('zc.sectionState', sectionState);
  }));
}

function bindItem(it: Item): void {
  const id = it.id;

  // tags: changes are saved immediately
  const tagBox = root.querySelector<HTMLElement>('.ip-tags');
  if (tagBox) {
    tagInput(tagBox, {
      tags: it.tags || [],
      placeholder: (it.tags || []).length ? 'Add…' : 'Add a tag…',
      onAdd: (name) => api.tagItems([id], [name], []).then(() => A.refreshItems([id])).catch(toastError),
      onRemove: (name) => api.tagItems([id], [], [name]).then(() => A.refreshItems([id])).catch(toastError),
    });
  }

  bindSections();

  // text fields
  root.querySelectorAll<HTMLElement>('.fv[contenteditable]').forEach((el) => {
    if (!('contentEditable' in el) || el.contentEditable !== 'plaintext-only') el.contentEditable = 'true'; // Firefox
    let original = el.textContent;
    el.addEventListener('focus', () => { original = el.textContent; });
    el.addEventListener('input', () => { el.dataset.empty = el.textContent === '' ? 'true' : 'false'; });
    el.addEventListener('paste', (e) => {
      e.preventDefault();
      const text = (e.clipboardData?.getData('text/plain') || '').replace(el.dataset.multiline === 'true' && el.dataset.field !== 'title' ? /\r/g : /\s*\n\s*/g, ' ');
      document.execCommand('insertText', false, text);
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { el.textContent = original; el.blur(); e.stopPropagation(); }
      if (e.key === 'Enter' && (el.dataset.multiline !== 'true' || el.dataset.field === 'title') && !e.shiftKey) { e.preventDefault(); el.blur(); }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); el.blur(); }
    });
    el.addEventListener('blur', async () => {
      const content = el.textContent || '';
      const value = el.dataset.field === 'title' ? content.replace(/\s*\n\s*/g, ' ').trim() : content.trim();
      if (value === (original || '').trim()) return;
      if (el.dataset.field === 'citation_key' && state.settings.notes_enabled !== false
          && !(await confirmKeyChange((original || '').trim(), value))) {
        el.textContent = original;
        el.dataset.empty = original ? 'false' : 'true';
        return;
      }
      original = value;
      try {
        await A.updateField(id, el.dataset.field!, value);
        el.classList.remove('saved'); void el.offsetWidth; el.classList.add('saved');
      } catch { el.textContent = original; }
    });
  });

  root.querySelector('select[data-field="item_type"]')?.addEventListener('change', async (e) => {
    await A.updateField(id, 'item_type', (e.target as HTMLSelectElement).value);
    render(true);
  });

  // authors
  const box = root.querySelector<HTMLElement>('.authors')!;
  const saveAuthors = debounce(async () => {
    const value = [...box.querySelectorAll('.author-row')].map((r) => {
      const l = r.querySelector<HTMLInputElement>('.last')!.value.trim(), f = r.querySelector<HTMLInputElement>('.first')!.value.trim();
      return l || f ? (f ? `${l}, ${f}` : l) : '';
    }).filter(Boolean).join('; ');
    if (value === (byId(id)?.authors || '')) return;
    await A.updateField(id, 'authors', value);
  }, 700);
  box.addEventListener('input', saveAuthors);
  box.addEventListener('focusout', (e) => { if (!box.contains(e.relatedTarget as Node | null)) saveAuthors.flush(); });
  box.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('[data-author]');
    if (!b) return;
    const row = b.closest('.author-row')!;
    if (b.dataset.author === 'add') {
      const n = document.createElement('div');
      n.innerHTML = authorRow('');
      row.after(n.firstElementChild!);
      row.nextElementSibling!.querySelector<HTMLElement>('.last')!.focus();
    } else {
      if (box.children.length > 1) row.remove();
      else row.querySelectorAll('input').forEach((i) => { i.value = ''; });
      saveAuthors.flush();
    }
  });
  box.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement;
    if (e.key === 'Enter' && target.tagName === 'INPUT') {
      e.preventDefault();
      const row = target.closest('.author-row')!;
      if (e.shiftKey || target.classList.contains('first')) {
        row.querySelector<HTMLElement>('[data-author="add"]')!.click();
      } else row.querySelector<HTMLElement>('.first')!.focus();
    }
    if (e.key === 'Escape') target.blur();
  });

  // attachment drop zone
  const dz = root.querySelector<HTMLElement>('.att-drop');
  if (dz) {
    dz.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); dz.classList.add('over'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('over'));
    dz.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); dz.classList.remove('over'); if (e.dataTransfer) A.uploadAttachments(id, e.dataTransfer.files); });
  }
}

async function handleClick(e: MouseEvent): Promise<void> {
  if ((e.target as Element).closest('[data-tool="mobile-back"]')) {
    document.body.classList.remove('mobile-item-open');
    return;
  }
  const id = shownId;
  if (!id) return;
  const it = byId(id);
  if (!it) return;
  const target = e.target as Element;
  const lib = target.closest<HTMLElement>('.ip-reasons [data-show-item]');
  if (lib) { emit('show-item', lib.dataset.showItem!); return; }
  const out = target.closest<HTMLElement>('[data-out]')?.dataset.out;
  if (out === 'add') { A.addOutside([it]); return; }
  if (out === 'add-folder') { const fid = await pickFolder({ title: 'Add to Folder' }); if (fid !== undefined) A.addOutside([it], fid); return; }
  if (out === 'online') { window.open(it.url || '', '_blank'); return; }
  if (it._outside) return;
  const rm = target.closest<HTMLElement>('[data-remove-folder]');
  if (rm) { e.stopPropagation(); A.removeFolderMembership(id, Number(rm.dataset.removeFolder)); return; }
  const open = target.closest<HTMLElement>('[data-open-folder]');
  if (open) { A.setView(`folder:${open.dataset.openFolder}`); return; }
  const note = target.closest<HTMLElement>('[data-open-note]');
  if (note) { emit('open-note', { path: note.dataset.openNote!, line: Number(note.dataset.openLine) || null }); return; }
  const t = target.closest<HTMLElement>('[data-tool]')?.dataset.tool;
  const it2 = byId(id) || it;
  if (t === 'new-paper-note') {
    try {
      const res = await api.createNote({ item_id: id });
      emit('open-note', { path: res.path });
    } catch (err) {
      const existing = ((err as ApiError).data as { path?: string } | undefined)?.path;   // the item has a paper note already
      if (existing) emit('open-note', { path: existing }); else toastError(err);
    }
    return;
  }
  if (!t) {
    const att = target.closest<HTMLElement>('.att');
    const menuBtn = target.closest<HTMLElement>('[data-att-menu]');
    const downloadBtn = target.closest<HTMLElement>('[data-att-download]');
    const atts = it2.attachments || [];
    if (downloadBtn) {
      const a = atts.find((x) => String(x.id) === downloadBtn.dataset.attDownload);
      if (a) void downloadAttachment(a);
    } else if (menuBtn) {
      const a = atts.find((x) => String(x.id) === menuBtn.dataset.attMenu);
      if (!a) return;
      openMenu([
        { label: 'Open', icon: 'open', run: () => openAttachment(it2, a) },
        { label: 'Open in New Window', icon: 'newWindow', run: () => openPdfInNewWindow(it2, a) },
        { label: 'Rename…', icon: 'edit', run: () => renameAttachment(a) },
        { label: 'Download', icon: 'download', run: () => downloadAttachment(a) },
        'sep',
        { label: 'Delete Attachment', icon: 'trash', danger: true, run: () => deleteAttachment(a) },
      ], menuBtn);
    } else if (att) {
      const a = atts.find((x) => String(x.id) === att.dataset.att);
      if (a) openAttachment(it2, a);
    }
    return;
  }
  if (t === 'open-pdf') {
    const atts = it2.attachments || [];
    if (atts.length > 1) openMenu(atts.map((a) => ({ label: `Open “${a.name || 'PDF'}”`, icon: 'pdf', run: () => openAttachment(it2, a) })), target.closest<HTMLElement>('[data-tool]')!);
    else A.openPdf(it2);
  }
  if (t === 'pick-folder') addSelectionToFolder([id]);
  if (t === 'keep-only') A.keepOnly(id);
  if (t === 'metadata') openMetadataReview(id);
  if (t === 'find-pdf') A.findPdf(id);
  if (t === 'restore') A.restoreSelected();
  if (t === 'open-doi') window.open(`https://doi.org/${it2.doi}`, '_blank');
  if (t === 'open-url' && it2.url) window.open(it2.url, '_blank');
  if (t === 'copy-key') { if (it2.citation_key) { await copyText(it2.citation_key); toast(`Copied ${it2.citation_key}`, { type: 'success' }); } }
  if (t === 'regen-key') { await A.regenerateCitekeys([id]); render(true); }
  if (t === 'add-pdf') pickFiles((files) => A.uploadAttachments(id, files));
  if (t === 'more') { showAllFields = !showAllFields; store('zc.showAllFields', showAllFields); render(true); }
  if (t === 'more-menu') {
    openMenu([
      { label: 'Find Available PDF', icon: 'find', run: () => A.findPdf(id) },
      { label: 'Add PDF Attachment…', icon: 'paperclip', run: () => pickFiles((files) => A.uploadAttachments(id, files)) },
      it2.doi || it2.url ? { label: 'View Online', icon: 'globe', run: () => window.open(it2.url || `https://doi.org/${it2.doi}`, '_blank') } : null,
      'sep',
      { label: 'Copy Citation Key', icon: 'key', run: () => copyKeys([it2]) },
      { label: 'Export Item…', icon: 'export', run: () => openExport([id]) },
      'sep',
      { label: 'Move to Trash', icon: 'trash', danger: true, run: A.trashSelected },
    ], target.closest<HTMLElement>('[data-tool]')!);
  }
}

export function toggleItemPane(force?: boolean): void {
  if (phone.matches) {
    document.body.classList.toggle('mobile-item-open', force ?? !document.body.classList.contains('mobile-item-open'));
    return;
  }
  const hide = force !== undefined ? !force : !root.classList.contains('collapsed');
  root.classList.toggle('collapsed', hide);
  document.getElementById('resizer-right')!.hidden = hide;
  store('zc.itemPaneHidden', hide);
}

function mobileBack(): string {
  return `<button class="ip-mobile-back" data-tool="mobile-back">${icon('arrowLeft')} Back to library</button>`;
}
