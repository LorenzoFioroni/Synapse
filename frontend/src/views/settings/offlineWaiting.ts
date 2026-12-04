// Settings → Offline Use: what was changed on this device and is not in Synapse yet, one row each:
// changes waiting to be sent, notes that need a choice, and changes Synapse refused, with Retry or
// Discard (docs/offline.md). The queues themselves are in offline.ts (annotations, sw.js),
// offlineNotes.ts, offlineLibrary.ts and plugins/offlineQueue.ts.
import { type AnnotationChange, annotationChanges, offlineEnabled, retryAnnotationChange, saveFiles } from '../../offline.js';
import { type LibOp, discardLibraryOp, libraryOps, loadLibraryQueue, refusedLibraryOps, retryLibraryOp, savedTitles } from '../../offlineLibrary.js';
import { type LocalNote, type PlaceOp, dropNote, loadNotes, localNotes, noteChosen, notePending, placeOps, putNote } from '../../offlineNotes.js';
import { flushLibrary, flushPlugins, pushNotes } from '../../offlineSync.js';
import { type QueuedWrite, discardQueued, loadQueue, queuedWrites, refusedWrites, retryRefused } from '../../plugins/offlineQueue.js';
import { emit } from '../../store.js';
import { confirmDialog } from '../../ui/dialog.js';
import { toastError } from '../../ui/toast.js';
import { escapeHtml, formatDate, plural } from '../../util.js';

interface Row { key: string; what: string; detail: string; when: number; actions: [string, string][]; refused?: boolean }

const nameOf = (p: string) => p.replace(/^.*\//, '').replace(/\.md$/i, '');
const when = (at: number) => formatDate(new Date(at).toISOString(), true);

function annotationRow(a: AnnotationChange, titles: Map<number, string>, refused: boolean): Row {
  const m = /\/api\/(attachments|note-pdfs)\/(\d+)\/annotations$/.exec(new URL(a.url, location.href).pathname);
  const on = m ? (m[1] === 'attachments' ? titles.get(Number(m[2])) : 'a PDF in the notes') : null;
  const verb = a.method === 'POST' ? 'added' : a.method === 'DELETE' ? 'deleted' : 'changed';
  return {
    key: `anno:${a.seq}`, when: a.at, refused,
    what: `Annotation ${verb}${on ? ` on “${on}”` : ''}`,
    detail: refused ? `Refused: ${a.why || `status ${a.status}`}` : 'Waiting to be sent',
    actions: refused ? [['retry', 'Retry'], ['discard', 'Discard']] : [],
  };
}

function libraryWhat(o: LibOp, papers: Map<string, string>): string {
  const names = (ids: string[]) => (ids.length === 1 ? `“${papers.get(ids[0]) || 'a paper'}”` : plural(ids.length, 'paper'));
  if (o.kind === 'update') return `${names([o.id])}: ${Object.keys(o.changes).map((k) => k.replace(/_ids?$/, 's').replace(/_/g, ' ')).join(', ')} changed`;
  if (o.kind === 'tags') return `${names(o.ids)}: tags ${[...o.add.map((t) => `+${t}`), ...o.remove.map((t) => `−${t}`)].join(' ')}`;
  if (o.kind === 'folders') return `${names(o.ids)}: ${o.add.length ? 'added to' : ''}${o.add.length && o.remove.length ? ' and ' : ''}${o.remove.length ? 'taken out of' : ''} a folder`;
  return `${names(o.ids)} ${o.kind === 'trash' ? 'moved to the Trash' : 'restored from the Trash'}`;
}

function placeWhat(op: PlaceOp): string {
  if (op.kind === 'mkdir') return `New folder “${op.path}”`;
  if (op.kind === 'color') return `Folder “${op.path}” coloured`;
  if (op.kind === 'pdf') return `PDF “${nameOf(op.path)}” added`;
  if (op.kind === 'move') return `“${nameOf(op.from)}” renamed or moved to “${op.to}”`;
  return `${plural(op.paths.length + op.folders.length, 'note, PDF or folder', 'notes, PDFs or folders')} deleted`;
}

function noteRow(n: LocalNote): Row {
  const created = n.baseHash === null;
  if (n.conflict) {
    return { key: `note:${n.path}`, when: n.versions[n.versions.length - 1]?.at ?? Date.now(), refused: true,
      what: `Note “${nameOf(n.path)}”`, detail: n.conflict.status === 'deleted' ? 'Deleted in Synapse meanwhile: open it to choose' : 'Also changed in Synapse: open it to choose',
      actions: [['open', 'Open']] };
  }
  return { key: `note:${n.path}`, when: n.versions[n.versions.length - 1]?.at ?? Date.now(),
    what: `Note “${nameOf(n.path)}”${created ? ' (new)' : ''}`, detail: `${plural(n.versions.length, 'offline version')} waiting`,
    actions: [['open', 'Open'], ['discard', 'Discard']] };
}

function pluginRow(w: QueuedWrite, refused: boolean, why = ''): Row {
  return { key: `plugin:${w.seq}`, when: w.at, refused,
    what: `${w.plugin === 'tasks' ? 'Tasks' : w.plugin}: ${w.method === 'DELETE' ? 'deleted' : w.method === 'POST' ? 'added or changed' : 'changed'} (${w.path})`,
    detail: refused ? `Refused: ${why}` : 'Waiting to be sent', actions: refused ? [['retry', 'Retry'], ['discard', 'Discard']] : [['discard', 'Discard']] };
}

async function rows(): Promise<Row[]> {
  await Promise.all([loadNotes(), loadQueue(), loadLibraryQueue()]);
  const [anno, titles] = await Promise.all([annotationChanges(), savedTitles()]);
  const out: Row[] = [
    ...anno.refused.map((a) => annotationRow(a, titles.attachments, true)),
    ...anno.waiting.map((a) => annotationRow(a, titles.attachments, false)),
    ...localNotes().filter((n) => n.versions.length || n.conflict).map(noteRow),
    ...placeOps().map((op) => ({ key: `place:${op.seq}`, when: op.at, what: placeWhat(op), detail: 'Waiting to be made in Synapse', actions: [] as [string, string][] })),
    ...refusedLibraryOps().map((o) => ({ key: `lib:${o.seq}`, when: o.at, refused: true, what: libraryWhat(o, titles.papers), detail: `Refused: ${o.why}`, actions: [['retry', 'Retry'], ['discard', 'Discard']] as [string, string][] })),
    ...libraryOps().map((o) => ({ key: `lib:${o.seq}`, when: o.at, what: libraryWhat(o, titles.papers), detail: 'Waiting to be sent', actions: [['discard', 'Discard']] as [string, string][] })),
    ...refusedWrites().map((w) => pluginRow(w, true, w.why)),
    ...queuedWrites().map((w) => pluginRow(w, false)),
  ];
  return out.sort((a, b) => Number(!!b.refused) - Number(!!a.refused));
}

/** Fills ``list`` with the changes not in Synapse yet. */
export async function paintWaiting(list: HTMLElement): Promise<void> {
  if (!offlineEnabled()) { list.innerHTML = ''; return; }
  const all = await rows();
  list.innerHTML = all.map((r) => `<div class="backup-row${r.refused ? ' offline-refused' : ''}" data-offline-row="${escapeHtml(r.key)}">
      <div class="b-main"><div class="b-when">${escapeHtml(r.what)}</div>
        <div class="b-what">${escapeHtml(r.detail)} · made ${escapeHtml(when(r.when))}</div></div>
      ${r.actions.map(([act, label]) => `<button class="btn btn-sm" data-offline-act="${act}">${label}</button>`).join('')}</div>`).join('');
}

/** The buttons of the rows. */
export function bindWaiting(list: HTMLElement, repaint: () => void): void {
  list.addEventListener('click', async (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-offline-act]');
    const row = btn?.closest<HTMLElement>('[data-offline-row]');
    if (!btn || !row) return;
    const act = btn.dataset.offlineAct!;
    const key = row.dataset.offlineRow!;
    const [kind, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    try {
      if (kind === 'anno') {
        const { refused } = await annotationChanges();
        const a = refused.find((x) => x.seq === Number(id));
        await retryAnnotationChange(Number(id), act === 'retry');
        if (act === 'discard' && a?.method === 'POST') await saveFiles([new URL(a.url, location.href).pathname], true);   // its list as Synapse has it
      } else if (kind === 'note') {
        if (act === 'open') { emit('open-note', { path: id }); return; }
        const n = localNotes().find((x) => x.path === id);
        if (!n || !(await confirmDialog(`Discard your offline edits to “${nameOf(id)}”?`, { confirm: 'Discard', danger: true,
          detail: n.baseHash === null ? 'This note was made offline: it is deleted.' : 'The note goes back to the version in Synapse.' }))) return;
        if (n.baseHash === null) await dropNote(id);
        else await putNote({ ...n, versions: [], text: n.baseText ?? n.text, localHash: undefined, synced: undefined, conflict: null });
        if (!notePending(id) && !noteChosen(id)) await dropNote(id);
      } else if (kind === 'lib') {
        if (act === 'retry') { await retryLibraryOp(Number(id), true); void flushLibrary(); }
        else if (refusedLibraryOps().some((o) => o.seq === Number(id))) await retryLibraryOp(Number(id), false);
        else await discardLibraryOp(Number(id));
      } else if (kind === 'plugin') {
        if (act === 'retry') { await retryRefused(Number(id), true); void flushPlugins(); }
        else if (refusedWrites().some((w) => w.seq === Number(id))) await retryRefused(Number(id), false);
        else await discardQueued(Number(id));
      }
    } catch (err) { toastError(err); }
    void pushNotes();
    repaint();
  });
}
