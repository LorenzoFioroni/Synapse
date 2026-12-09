// Private folders (backend/library/private.py) in the library: making a folder private, unlocking
// and locking them on this device, and what the page does when they lock or unlock (privateWatch.ts
// notices it): the library list, the notes and the tabs show again only what may be seen.
import * as A from '../actions.js';
import { api } from '../api.js';
import { commands } from '../extend.js';
import { emit, folderById, state } from '../store.js';
import { closeGone, shownKeys } from '../tabs/tabs.js';
import { tasksPage } from '../tasksPage.js';
import type { Folder, PrivateStatus } from '../types.js';
import { openDialog } from '../ui/dialog.js';
import { toast, toastError } from '../ui/toast.js';
import { escapeHtml } from '../util.js';
import { lockPrivateNow, onPrivateChange, privateStatus, setPrivateStatus, watchPrivate } from '../privateWatch.js';
import { lockStatus, renderUnlockForm, setPasswordDialog } from './notes/lockScreen.js';
import { notesChanged } from './notes/notesView.js';

/** Whether folder ``id`` is private or inside a private folder (as the sidebar knows it now). */
export function inPrivate(id: number | null | undefined): boolean {
  let f: Folder | undefined = folderById(id ?? undefined);
  for (let guard = 0; f && guard < 100; guard++) {
    if (f.private) return true;
    f = folderById(f.parent_id ?? undefined);
  }
  return false;
}

const viewFolder = (): number | null => (state.view.startsWith('folder:') ? Number(state.view.slice(7)) : null);

/** Private folders locked or unlocked on this device: show what may be seen now. */
async function changed(now: PrivateStatus, before: PrivateStatus | null): Promise<void> {
  // the page's first answer: it may have loaded the library while they were still unlocked
  const shown = before ? before.unlocked : state.sidebar.folders.some((f) => f.private && !f.locked);
  if (shown === now.unlocked) { emit('sidebar'); return; }
  if (!now.unlocked) {
    if (inPrivate(viewFolder())) { state.view = 'library'; state.selection.clear(); }
    try {
      const keys = shownKeys();
      const gone = await api.privateGone(keys.pdfs, keys.notes);
      closeGone(new Set(gone.pdfs), new Set(gone.notes));
    } catch { /* the server cannot be reached: the tabs' own requests fail */ }
  }
  await A.loadItems();
  notesChanged();
  tasksPage.changed();
}

/** Ask for a passkey or the password, and unlock private folders on this device. False when cancelled. */
export function unlockPrivateDialog(): Promise<boolean> {
  if (privateStatus()?.unlocked) return Promise.resolve(true);
  return openDialog({
    title: 'Unlock private folders',
    render: (body, close) => renderUnlockForm(body, {
      title: 'Private folders', label: 'Private folders',
      text: 'Their papers show on this device until you stop using Synapse for a while.',
      unlock: async (secret) => setPrivateStatus(await api.unlockPrivate(secret)),
      options: api.privateUnlockOptions,
      onUnlocked: () => close(true),
    }),
  }).then((v) => v === true);
}

/** Open a folder that is locked: unlock first. */
export async function openLockedFolder(id: number): Promise<void> {
  if (await unlockPrivateDialog()) A.setView(`folder:${id}`);
}

/** Lock private folders on this device now. */
export async function lockPrivate(): Promise<void> {
  await lockPrivateNow();
  toast('Private folders are locked.', { type: 'success' });
}

/** Make a folder private, after explaining what that does. */
export async function makePrivateDialog(folder: Folder): Promise<void> {
  try {
    if (!(await lockStatus()).password_set && !await setPasswordDialog()) return;
  } catch (e) { toastError(e); return; }
  const hide = await openDialog({
    title: 'Make folder private',
    render: (body) => {
      body.innerHTML = `<div class="private-dialog">
        <p>The papers in “${escapeHtml(folder.name)}” and its subfolders, with their PDFs and notes, will show only on a device that unlocked private folders with a passkey or the password for locked notes. They lock again when Synapse is not used for a while. AI apps and plugins never see them.</p>
        <label class="check"><input type="checkbox" data-hide> Hide the folder too while locked</label>
        <p class="muted">Then even its name is not listed: unlock with Unlock Private Folders… in the command palette. The files on the computer running Synapse are not encrypted.</p>
      </div>`;
    },
    buttons: [{ label: 'Cancel', value: null }, {
      label: 'Make Private', kind: 'primary', value: true,
      onClick: (close, button) => { close(button.closest('.dialog')!.querySelector<HTMLInputElement>('[data-hide]')!.checked); return false; },
    }],
  });
  if (hide === null || hide === undefined) return;
  await setPrivate(folder, true, !!hide);
}

/** Make a folder private (``hidden`` while locked) or not private. */
export async function setPrivate(folder: Folder, makePrivate: boolean, hidden = false): Promise<void> {
  try {
    if (folder.private && !privateStatus()?.unlocked && !await unlockPrivateDialog()) return;
    const res = await api.setFolderPrivate(folder.id, makePrivate, hidden);
    setPrivateStatus(res);
    if (makePrivate && !res.unlocked && inPrivateAfter(res.tree, viewFolder())) state.view = 'library';
    await A.loadItems();
    toast(!makePrivate ? `“${folder.name}” is no longer private.`
      : res.unlocked ? `“${folder.name}” is private.` : `“${folder.name}” is private and locked.`, { type: 'success' });
  } catch (e) { toastError(e); }
}

/** Whether folder ``id`` is still listed in ``tree`` (the folders as the server shows them now). */
function inPrivateAfter(tree: Folder[], id: number | null): boolean {
  if (id === null) return false;
  const f = tree.find((x) => x.id === id);
  return !f || !!f.locked;
}

/** Follow this device's private folders on this page, and add their commands to the palette. */
export function initPrivateFolders(): void {
  watchPrivate();
  onPrivateChange((now, before) => { void changed(now, before); });
  commands.register({
    id: 'core.private.unlock', title: 'Unlock Private Folders…',
    when: () => !privateStatus()?.unlocked,
    run: async () => { if (await unlockPrivateDialog()) toast('Private folders are unlocked.', { type: 'success' }); },
  });
  commands.register({ id: 'core.private.lock', title: 'Lock Private Folders', when: () => !!privateStatus()?.unlocked, run: lockPrivate });
}
