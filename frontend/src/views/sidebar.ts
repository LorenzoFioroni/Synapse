// Left sidebar: one plain list of what the app shows (Library, Notes, and what plugins add: Tasks,
// Graph, lists of papers, pages), then what belongs to the library alone (duplicates, Trash,
// folders, smart folders, tags), shown only while the library is.
//
// Drag & drop: drop items on a folder to add them to it (an item can be in several
// folders; hold Shift while dropping to move them out of the folder being viewed),
// on a tag to tag them, on Trash to delete them. Drag a folder onto another to nest it, onto the
// upper or lower edge of a folder to place it before or after that one (folders keep the order
// they are arranged in), or onto the "Folders" heading to move it to the top level. PDFs dropped
// on a folder are added as new items in that folder.
import { sourceBadges, todaySourceBadges } from '../ui/sourceBadges.js';
import * as A from '../actions.js';
import { badges, navigation, pages } from '../extend.js';
import { icon } from '../icons.js';
import { currentFolderId, emit, folderById, folderTotal, folderTree, on, saveOpenFolders, state } from '../store.js';
import { promptDialog } from '../ui/dialog.js';
import { PALETTE, colorName } from '../ui/colors.js';
import { folderOfflineEntry } from '../offlineSync.js';
import { openMenu } from '../ui/menu.js';
import { toastError } from '../ui/toast.js';
import type { Counts, Folder, Tag } from '../types.js';
import { escapeHtml, modLabel, plural, storage, store } from '../util.js';
import { openNewWindow } from '../windows.js';
import { openExport } from './exportDialog.js';
import { smartFolderDialog } from './organizeDialogs.js';
import { inPrivate, lockPrivate, makePrivateDialog, openLockedFolder, setPrivate } from './privateFolders.js';
import { privateStatus } from '../privateWatch.js';
import { currentPageId, openPage, pageOpen } from './pages.js';

export const ITEMS_MIME = 'application/x-zc-items';
const FOLDER_MIME = 'application/x-zc-folder';
const TAG_COLORS = PALETTE;

let root: HTMLElement, tree: HTMLElement, smartList: HTMLElement, tagCloud: HTMLElement, tagFilterInput: HTMLInputElement;

/** A drop target can remember the timer that opens it while hovered. */
type DropTarget = HTMLElement & { _openTimer?: ReturnType<typeof setTimeout> };
let showAllTags = storage('zc.showAllTags', false);
let renaming: number | null = null;

export function initSidebar(): void {
  root = document.getElementById('sidebar')!;
  root.innerHTML = `
    <div class="side-scroll">
      <div class="tool-list" role="list">
        <button class="side-item tool" data-view="library" title="Your papers (shows all of them when the library is open)">${icon('library')}<span class="nm">Library</span><span class="count" data-count="library"></span></button>
        <button class="side-item tool" data-act="open-notes" data-notes-only title="Markdown notes for papers and ideas (${modLabel}⇧L)">${icon('edit')}<span class="nm">Notes</span><span class="count" data-count="notes"></span></button>
        <div class="page-list" data-navigation></div>
        <div class="page-list" data-sources></div>
        <div class="page-list" data-pages></div>
      </div>

      <div class="library-only" data-library-only>
      <div class="side-divider"></div>
      <button class="side-item" data-view="duplicates" title="Items with the same DOI, or the same title and year">${icon('copy')}<span class="nm">Duplicate Items</span><span class="count" data-count="duplicates"></span></button>
      <button class="side-item" data-view="trash" data-drop="trash">${icon('trash')}<span class="nm">Trash</span><span class="count" data-count="trash"></span></button>

      <div class="side-section with-action" data-drop="folder-root"><span>Folders</span>
        <span class="side-actions"><button class="icon-btn side-add" data-act="lock-private" title="Lock private folders" hidden>${icon('lock', 'icon-sm')}</button>
        <button class="icon-btn side-add" data-act="new-folder" title="New folder">${icon('plus', 'icon-sm')}</button></span></div>
      <div class="folder-tree" role="tree"></div>

      <div class="side-section with-action">Smart Folders
        <button class="icon-btn side-add" data-act="new-smart" title="New smart folder (saved search)">${icon('plus', 'icon-sm')}</button></div>
      <div class="smart-list"></div>
      </div>
    </div>
    <div class="tag-pane" data-library-only>
      <div class="tag-head"><span>Tags</span>
        <input class="tag-filter" placeholder="Filter tags" spellcheck="false">
        <button class="icon-btn" data-act="tag-menu" title="Tag options">${icon('drag', 'icon-sm')}</button></div>
      <div class="tag-cloud"></div>
    </div>
    <div class="side-footer" data-library-only><div class="row" data-index-status></div></div>`;
  tree = root.querySelector<HTMLElement>('.folder-tree')!;
  smartList = root.querySelector<HTMLElement>('.smart-list')!;
  tagCloud = root.querySelector<HTMLElement>('.tag-cloud')!;
  tagFilterInput = root.querySelector<HTMLInputElement>('.tag-filter')!;

  root.addEventListener('click', onClick);
  root.addEventListener('dblclick', onDblClick);
  root.addEventListener('contextmenu', onContextMenu);
  tagFilterInput.addEventListener('input', paintTags);
  bindDnD();

  on('items', paint);
  on('sidebar', paint);
  on('view', paint);
  on('tag-filter', paintTags);
  on('indexer', paintIndexer);
  on('workspace', paint);
  on('settings', paint);
  on('notes-count', (n) => { notesCount = n; paintNotes(); });
  pages.subscribe(paintPages);
  navigation.subscribe(() => { paintNotes(); paintPages(); });
  on('sources', paintPages);
  window.setInterval(paintPages, 60_000);
  document.addEventListener('visibilitychange', paintPages);
  paint();
}

let notesCount: number | null = null;
const inNotes = () => document.body.dataset.workspace === 'notes';
const inLibrary = () => !document.body.dataset.workspace;
/** The library itself is shown, not one of the plugins' lists of papers (shown in the same place). */
const libraryTool = () => inLibrary() && !state.view.startsWith('source:');

function paintNotes() {
  const enabled = state.settings.notes_enabled !== false;
  root.querySelectorAll<HTMLElement>('[data-notes-only]').forEach((el) => { el.hidden = !enabled; });
  root.querySelector('[data-act="open-notes"]')!.classList.toggle('active', inNotes() && !navigation.all().some((entry) => entry.active()));
  root.querySelector('[data-count="notes"]')!.textContent = notesCount ? String(notesCount) : '';

}

/** What plugins added to the list (Tasks, Graph, lists of papers, pages), with their badges. */
function paintPages() {
  const list = pages.all().filter((page) => page.mount);   // pages for phones only are not listed here
  const links = navigation.all().filter((entry) => !entry.when || entry.when());
  root.querySelector<HTMLElement>('[data-navigation]')!.innerHTML = links.map((entry) => {
    const badge = entry.badge?.();
    return `<button class="side-item ${entry.active() ? 'active' : ''}" data-navigation="${escapeHtml(entry.id)}">${icon(entry.icon)}<span class="nm">${escapeHtml(entry.title)}</span><span class="count">${badge?.warning ? `<b class="overdue" title="${escapeHtml(badge.warningTitle || '')}">${escapeHtml(badge.warning)}</b> ` : ''}${escapeHtml(badge?.text || '')}</span></button>`;
  }).join('');
  root.querySelector<HTMLElement>('[data-sources]')!.innerHTML = state.sources.map((s) => `
    <button class="side-item ${inLibrary() && (state.view === `source:${s.id}` || state.view.startsWith(`source:${s.id}~`)) ? 'active' : ''}" data-view="source:${escapeHtml(s.id)}" title="${escapeHtml(`${s.description ? `${s.description}\n` : ''}(${s.plugin_name})`)}">${icon(s.icon || 'list')}<span class="nm">${escapeHtml(s.title)}</span>${sourceBadges(todaySourceBadges(s.variants), true)}<span class="count">${escapeHtml(s.badge || '')}</span></button>`).join('');
  const shown = pageOpen() ? currentPageId() : null;
  root.querySelector<HTMLElement>('[data-pages]')!.innerHTML = list.map((p) => `
    <button class="side-item ${shown === p.id ? 'active' : ''}" data-page="${escapeHtml(p.id)}" title="${escapeHtml(p.source ? `${p.title} (${p.source})` : p.title)}">${icon(p.icon || 'plugin')}<span class="nm">${escapeHtml(p.title)}</span><span class="count">${escapeHtml(badges.get(p.id) || '')}</span></button>`).join('');
}

/* ================================================================= paint */
function paint() {
  root.querySelectorAll<HTMLElement>('[data-view]').forEach((b) => b.classList.toggle('active', inLibrary() && b.dataset.view === state.view));
  // Library stays marked while one of its folders or other views is shown
  root.querySelector('.tool[data-view="library"]')!.classList.toggle('current', libraryTool() && state.view !== 'library');
  root.querySelectorAll<HTMLElement>('[data-library-only]').forEach((el) => { el.hidden = !libraryTool(); });
  paintNotes();
  paintPages();
  for (const k of ['library', 'trash', 'duplicates'] as (keyof Counts)[]) {
    root.querySelector(`[data-count="${k}"]`)!.textContent = state.counts[k] ? String(state.counts[k]) : '';
  }
  paintFolders();
  paintSmart();
  paintTags();
}

function paintFolders() {
  if (renaming) return;   // don't destroy an inline rename in progress
  const rows = folderTree();
  // hide children of collapsed folders
  const hidden = new Set<number>();
  const visible = rows.filter((f) => {
    if (f.parent_id && (hidden.has(f.parent_id) || !state.openFolders.has(f.parent_id))) { hidden.add(f.id); return false; }
    return true;
  });
  tree.innerHTML = visible.map((f) => `
    <div class="side-item folder ${inLibrary() && state.view === `folder:${f.id}` ? 'active' : ''} ${f.private ? 'private' : ''} ${f.locked ? 'locked' : ''}" role="treeitem" tabindex="-1"
         data-view="folder:${f.id}" data-folder="${f.id}" data-drop="folder" draggable="${f.locked ? 'false' : 'true'}" style="padding-left:${f.depth * 12}px"
         ${f.private ? `title="${f.locked ? 'Private folder, locked: click to unlock' : `Private folder${f.hidden ? ', hidden while locked' : ''}`}"` : ''}>
      <span class="twisty ${f.hasChildren ? '' : 'none'} ${state.openFolders.has(f.id) ? 'open' : ''}" data-act="toggle">${icon('chevron', 'icon-sm')}</span>
      ${icon('folder')}<span class="nm">${escapeHtml(f.name)}</span>${f.private ? `<span class="private-mark" aria-label="${f.locked ? 'Locked' : 'Private'}">${icon(f.locked ? 'lock' : 'unlock', 'icon-sm')}</span>` : ''}<span class="count">${f.locked ? '' : folderTotal(f.id) || ''}</span>
    </div>`).join('') || '<div class="side-empty">Drag items here after creating a folder with <b>+</b>.</div>';
  const lockButton = root.querySelector<HTMLElement>('[data-act="lock-private"]')!;
  lockButton.hidden = !privateStatus()?.unlocked || !rows.some((f) => f.private);
}

function paintSmart() {
  smartList.innerHTML = state.sidebar.smart.map((s) => `
    <div class="side-item ${inLibrary() && state.view === `smart:${s.id}` ? 'active' : ''}" data-view="smart:${s.id}" data-smart="${s.id}" title="${escapeHtml(s.query)}">
      ${icon('smartFolder')}<span class="nm">${escapeHtml(s.name)}</span></div>`).join('')
    || '<div class="side-empty">Save a search as a smart folder with <b>+</b>.</div>';
}

function paintTags() {
  const q = tagFilterInput.value.trim().toLowerCase();
  // counts within the items currently shown (Zotero-style drill-down)
  const inView: Record<string, number> = {};
  for (const it of state.items) for (const t of it.tags || []) inView[t] = (inView[t] || 0) + 1;
  const tags = state.sidebar.tags.filter((t) => {
    if (q && !t.name.toLowerCase().includes(q)) return false;
    return showAllTags || inView[t.name] || t.color || state.tagFilter.has(t.name);
  });
  const coloured = tags.filter((t) => t.color);
  const plain = tags.filter((t) => !t.color);
  const chip = (t: Tag) => `<button class="tag-pill ${state.tagFilter.has(t.name) ? 'on' : ''} ${inView[t.name] ? '' : 'dim'}" data-tag="${t.id}" data-drop="tag"
      title="${escapeHtml(t.name)} · ${plural(inView[t.name] || 0, 'item')} here, ${t.count} in library">
      ${t.color ? `<span class="tag-dot" style="background:${t.color}"></span>` : ''}${escapeHtml(t.name)}<span class="n">${inView[t.name] || ''}</span></button>`;
  tagCloud.innerHTML = (state.tagFilter.size ? `<button class="tag-clear" data-act="clear-tags">${icon('close', 'icon-sm')} Clear tag filter (${state.tagFilter.size})</button>` : '')
    + (coloured.length ? `<div class="tag-group">${coloured.map(chip).join('')}</div>` : '')
    + `<div class="tag-group">${plain.map(chip).join('')}</div>`
    + (!tags.length ? `<div class="side-empty">${state.sidebar.tags.length ? 'No tags here.' : 'No tags yet. Add tags in the item pane, or drag items onto a tag.'}</div>` : '');
}

function paintIndexer() {
  const ix = state.indexer;
  const el = root.querySelector<HTMLElement>('[data-index-status]')!;
  if (!ix) { el.innerHTML = ''; return; }
  if (ix.indexer.running) {
    el.innerHTML = `<span class="spinner"></span> Indexing PDFs ${ix.indexer.done}/${ix.indexer.total}`;
  } else {
    el.innerHTML = `${icon('text', 'icon-sm')} ${ix.fulltext.documents}/${ix.attachments} PDFs searchable`;
    el.title = 'Full-text index status (Settings → Search & Full Text)';
  }
}

/* ============================================================ interaction */
const tagById = (id: string | undefined) => state.sidebar.tags.find((t) => t.id === Number(id));

function onClick(e: MouseEvent): void {
  const target = e.target as Element;
  const act = target.closest<HTMLElement>('[data-act]')?.dataset.act;
  if (act === 'toggle') {
    const id = Number(target.closest<HTMLElement>('[data-folder]')!.dataset.folder);
    if (state.openFolders.has(id)) state.openFolders.delete(id); else state.openFolders.add(id);
    saveOpenFolders();
    paintFolders();
    return;
  }
  if (act === 'open-notes') { emit('open-notes'); return; }
  const link = target.closest<HTMLElement>('[data-navigation]')?.dataset.navigation;
  if (link) {
    try { const result = navigation.get(link)?.open(); if (result instanceof Promise) result.catch(toastError); }
    catch (e) { toastError(e); }
    return;
  }
  const page = target.closest<HTMLElement>('[data-page]')?.dataset.page;
  if (page) { openPage(page); return; }
  if (act === 'new-folder') { newFolder(null); return; }
  if (act === 'lock-private') { void lockPrivate(); return; }
  if (act === 'new-smart') { smartFolderDialog(null, state.query ? { query: state.query, mode: state.mode } : {}); return; }
  if (act === 'clear-tags') { A.clearTagFilter(); return; }
  if (act === 'tag-menu') {
    openMenu([
      { label: 'Show tags of all items', checked: showAllTags, run: () => { showAllTags = !showAllTags; store('zc.showAllTags', showAllTags); paintTags(); } },
      { label: 'Clear tag filter', icon: 'close', disabled: !state.tagFilter.size, run: A.clearTagFilter },
    ], target.closest('[data-act]')!);
    return;
  }
  const pill = target.closest<HTMLElement>('[data-tag]');
  if (pill) {
    const t = tagById(pill.dataset.tag);
    if (t) A.toggleTagFilter(t.name);
    return;
  }
  const locked = target.closest<HTMLElement>('.folder.locked');
  if (locked && !target.closest('input')) {
    if (!inLibrary()) emit('close-notes');
    void openLockedFolder(Number(locked.dataset.folder));
    return;
  }
  const v = target.closest<HTMLElement>('[data-view]');
  if (v && !target.closest('input')) {
    // Library from Notes, Tasks or a page: back to the library as it was (the folder it showed);
    // a plugin's list has its own entry, so from one Library shows all items
    if (v.dataset.view === 'library' && !inLibrary() && !state.view.startsWith('source:')) { emit('close-notes'); return; }
    if (!inLibrary()) emit('close-notes');
    A.setView(v.dataset.view!);
  }
}

function onDblClick(e: MouseEvent): void {
  const target = e.target as Element;
  const f = target.closest<HTMLElement>('[data-folder]');
  if (f && !target.closest('[data-act]') && !f.classList.contains('locked')) startRename(Number(f.dataset.folder));
  const s = target.closest<HTMLElement>('[data-smart]');
  if (s) smartFolderDialog(state.sidebar.smart.find((x) => x.id === Number(s.dataset.smart)));
}

function onContextMenu(e: MouseEvent): void {
  const target = e.target as Element;
  const at = { x: e.clientX, y: e.clientY };
  const f = target.closest<HTMLElement>('[data-folder]');
  const s = target.closest<HTMLElement>('[data-smart]');
  const t = target.closest<HTMLElement>('[data-tag]');
  const trash = target.closest('[data-view="trash"]');
  if (!f && !s && !t && !trash) return;
  e.preventDefault();
  if (f) {
    const folder = folderById(f.dataset.folder)!;
    if (folder.locked) {
      openMenu([{ label: 'Unlock…', icon: 'unlock', run: () => openLockedFolder(folder.id) }], at);
      return;
    }
    const own = !!folder.private;
    const inside = !own && inPrivate(folder.id);   // a subfolder of a private folder is private with it
    const siblings = siblingsOf(folder);
    const index = siblings.findIndex((x) => x.id === folder.id);
    openMenu([
      { label: 'Open in New Window', icon: 'newWindow', run: () => openNewWindow({ view: `folder:${folder.id}` }) },
      'sep',
      { label: 'New Subfolder', icon: 'folderPlus', run: () => newFolder(folder.id) },
      { label: 'Rename…', icon: 'edit', run: () => startRename(folder.id) },
      folder.parent_id ? { label: 'Move to Top Level', icon: 'arrowLeft', run: () => A.moveFolder(folder.id, null) } : null,
      { label: 'Move Up', icon: 'chevronUp', disabled: index <= 0, run: () => A.moveFolder(folder.id, folder.parent_id, siblings[index - 1].id) },
      { label: 'Move Down', icon: 'chevronDown', disabled: index >= siblings.length - 1, run: () => A.moveFolder(folder.id, folder.parent_id, siblings[index + 2]?.id ?? null) },
      { label: 'Sort Folders Here A–Z', icon: 'sort', disabled: siblings.length < 2, run: () => A.sortFolders(folder.parent_id) },
      'sep',
      { label: 'Save Folder as Smart Folder…', icon: 'smartFolder', run: () => smartFolderDialog(null, { name: folder.name, query: `folder:"${folderPathString(folder.id)}"` }) },
      { label: 'Export Folder…', icon: 'export', run: async () => { A.setView(`folder:${folder.id}`); await A.loadItems(); openExport(state.items.map((i) => i.id)); } },
      folderOfflineEntry(folder.id),
      'sep',
      !own && !inside ? { label: 'Make Private…', icon: 'lock', run: () => makePrivateDialog(folder) } : null,
      own ? { label: 'Hide While Locked', checked: !!folder.hidden, run: () => setPrivate(folder, true, !folder.hidden) } : null,
      own ? { label: 'Make Not Private', icon: 'unlock', run: () => setPrivate(folder, false) } : null,
      own || inside ? { label: 'Lock Private Folders', icon: 'lock', run: lockPrivate } : null,
      'sep',
      { label: 'Delete Folder…', icon: 'trash', danger: true, run: () => A.deleteFolder(folder.id) },
    ], at);
  } else if (s) {
    const sf = state.sidebar.smart.find((x) => x.id === Number(s.dataset.smart))!;
    openMenu([
      { label: 'Open in New Window', icon: 'newWindow', run: () => openNewWindow({ view: `smart:${sf.id}` }) },
      'sep',
      { label: 'Edit Smart Folder…', icon: 'edit', run: () => smartFolderDialog(sf) },
      'sep',
      { label: 'Delete Smart Folder…', icon: 'trash', danger: true, run: () => A.deleteSmart(sf) },
    ], at);
  } else if (t) {
    const tag = tagById(t.dataset.tag)!;
    openMenu([
      { label: state.tagFilter.has(tag.name) ? 'Remove from Filter' : 'Filter by This Tag', icon: 'search', run: () => A.toggleTagFilter(tag.name) },
      { label: 'Show Only This Tag', icon: 'tag', run: () => A.toggleTagFilter(tag.name, true) },
      'sep',
      { label: 'Rename Tag…', icon: 'edit', run: async () => {
        const name = await promptDialog('New name', { title: 'Rename Tag', value: tag.name, confirm: 'Rename', hint: 'Renaming onto an existing tag merges the two.' });
        if (name && name !== tag.name) A.updateTag(tag, { name });
      } },
      { section: 'Colour' },
      ...TAG_COLORS.map((c) => ({ label: colorName(c), swatch: c, checked: tag.color === c, run: () => A.updateTag(tag, { color: c }) })),
      { label: 'No Colour', swatch: '', checked: !tag.color, run: () => A.updateTag(tag, { color: null }) },
      'sep',
      { label: 'Delete Tag…', icon: 'trash', danger: true, run: () => A.deleteTag(tag) },
    ], at);
  } else if (trash) {
    openMenu([{ label: 'Empty Trash…', icon: 'trash', danger: true, disabled: !state.counts.trash, run: A.emptyTrash }], at);
  }
}

/** The folders beside ``f`` (the same parent, ``f`` included), in their order. */
function siblingsOf(f: Folder): Folder[] {
  return folderTree().filter((x) => (x.parent_id ?? null) === (f.parent_id ?? null));
}

/** Where a folder dragged over the folder row ``row`` would go: before or after it near its upper
 *  or lower edge, otherwise into it. An open folder with subfolders takes the lower edge as "into",
 *  since what follows it there are its subfolders. */
function folderDropPlace(row: HTMLElement, e: DragEvent): 'before' | 'after' | 'into' {
  const r = row.getBoundingClientRect();
  const y = (e.clientY - r.top) / (r.height || 1);
  if (y < 0.3) return 'before';
  const f = folderById(row.dataset.folder);
  const showsChildren = !!f && state.openFolders.has(f.id) && state.sidebar.folders.some((x) => x.parent_id === f.id);
  return y > 0.7 && !showsChildren ? 'after' : 'into';
}

const clearDropMarks = () => root.querySelectorAll('.dragging, .drop-target, .drop-before, .drop-after')
  .forEach((x) => x.classList.remove('dragging', 'drop-target', 'drop-before', 'drop-after'));

function folderPathString(id: number): string {
  const names: string[] = [];
  let f = folderById(id);
  while (f) { names.unshift(f.name); f = folderById(f.parent_id); }
  return names.join('/');
}

export async function newFolder(parentId: number | null): Promise<void> {
  // unique default name among siblings, then rename inline
  const siblings = new Set(state.sidebar.folders.filter((f) => (f.parent_id ?? null) === parentId).map((f) => f.name.toLowerCase()));
  let name = 'New Folder', n = 2;
  while (siblings.has(name.toLowerCase())) name = `New Folder ${n++}`;
  const f = await A.createFolder(name, parentId, { open: true });
  if (f) setTimeout(() => startRename(f.id), 60);
}

function startRename(id: number): void {
  const row = tree.querySelector<HTMLElement>(`[data-folder="${id}"]`);
  const f = folderById(id);
  if (!row || !f) return;
  renaming = id;
  const nm = row.querySelector('.nm')!;
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.value = f.name;
  nm.replaceWith(input);
  row.draggable = false;
  input.focus();
  input.select();
  let done = false;
  const finish = async (save: boolean) => {
    if (done) return;
    done = true;
    renaming = null;
    const v = input.value.trim();
    if (save && v && v !== f.name) { if (!(await A.renameFolder(id, v))) paintFolders(); } else paintFolders();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

/* ============================================================ drag & drop */
function dragKind(e: DragEvent): 'items' | 'folder' | 'files' | null {
  const types = [...(e.dataTransfer?.types || [])];
  if (types.includes(ITEMS_MIME)) return 'items';
  if (types.includes(FOLDER_MIME)) return 'folder';
  if (types.includes('Files')) return 'files';
  return null;
}

function accepts(target: HTMLElement, kind: string): boolean {
  const d = target.dataset.drop ?? '';
  if (kind === 'items') return ['folder', 'tag', 'trash'].includes(d);
  if (kind === 'folder') return ['folder', 'folder-root'].includes(d);
  if (kind === 'files') return d === 'folder';
  return false;
}

function bindDnD(): void {
  const dropAt = (e: Event) => (e.target as Element).closest<DropTarget>('[data-drop]');
  root.addEventListener('dragstart', (e) => {
    const f = (e.target as Element).closest<HTMLElement>('[data-folder]');
    if (!f || renaming || !e.dataTransfer) return;
    e.dataTransfer.setData(FOLDER_MIME, f.dataset.folder!);
    e.dataTransfer.effectAllowed = 'move';
    f.classList.add('dragging');
  });
  root.addEventListener('dragend', clearDropMarks);
  root.addEventListener('dragover', (e) => {
    const kind = dragKind(e);
    const target = dropAt(e);
    root.querySelectorAll('.drop-target, .drop-before, .drop-after').forEach((x) => { if (x !== target) x.classList.remove('drop-target', 'drop-before', 'drop-after'); });
    if (!kind || !target || !accepts(target, kind) || !e.dataTransfer) return;
    e.preventDefault();
    e.stopPropagation();
    const moving = kind === 'items' && target.dataset.drop === 'folder' && e.shiftKey && currentFolderId();
    e.dataTransfer.dropEffect = kind === 'items' && ['tag', 'folder'].includes(target.dataset.drop ?? '') && !moving ? 'copy' : 'move';
    const place = kind === 'folder' && target.dataset.drop === 'folder' ? folderDropPlace(target, e) : 'into';
    target.classList.toggle('drop-target', place === 'into');
    target.classList.toggle('drop-before', place === 'before');
    target.classList.toggle('drop-after', place === 'after');
    if (place !== 'into') { clearTimeout(target._openTimer); return; }
    // hovering a collapsed folder for a moment opens it
    if (target.dataset.folder && !state.openFolders.has(Number(target.dataset.folder))) {
      clearTimeout(target._openTimer);
      target._openTimer = setTimeout(() => { state.openFolders.add(Number(target.dataset.folder)); saveOpenFolders(); paintFolders(); }, 800);
    }
  });
  root.addEventListener('dragleave', (e) => {
    const target = dropAt(e);
    if (target && !target.contains(e.relatedTarget as Node | null)) { target.classList.remove('drop-target', 'drop-before', 'drop-after'); clearTimeout(target._openTimer); }
  });
  root.addEventListener('drop', (e) => {
    const kind = dragKind(e);
    const target = dropAt(e);
    if (!kind || !target || !accepts(target, kind) || !e.dataTransfer) return;
    e.preventDefault();
    e.stopPropagation();
    const place = kind === 'folder' && target.dataset.drop === 'folder' ? folderDropPlace(target, e) : 'into';
    clearDropMarks();
    const d = target.dataset.drop;
    if (kind === 'items') {
      const ids: string[] = JSON.parse(e.dataTransfer.getData(ITEMS_MIME) || '[]');
      if (d === 'folder') {
        const to = Number(target.dataset.folder);
        const from = currentFolderId();
        if (e.shiftKey && from && from !== to) A.moveBetweenFolders(ids, from, to);
        else A.addToFolder(ids, to);
      }
      if (d === 'tag') { const t = tagById(target.dataset.tag); if (t) A.addTags(ids, [t.name]); }
      if (d === 'trash') { A.select(ids); A.trashSelected(); }
    } else if (kind === 'folder') {
      const id = Number(e.dataTransfer.getData(FOLDER_MIME));
      const over = folderById(target.dataset.folder);
      if (place !== 'into' && over) {
        if (id === over.id) return;
        const siblings = siblingsOf(over).filter((x) => x.id !== id);
        const before = place === 'before' ? over.id : siblings[siblings.findIndex((x) => x.id === over.id) + 1]?.id ?? null;
        A.moveFolder(id, over.parent_id, before);
        return;
      }
      const parent = d === 'folder-root' ? null : Number(target.dataset.folder);
      if (id && id !== parent) A.moveFolder(id, parent);
    } else if (kind === 'files') {
      A.setView(`folder:${target.dataset.folder}`);
      A.addPdfsAsItems(e.dataTransfer.files);
    }
  });
}
