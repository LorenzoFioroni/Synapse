// Thin client for the JSON API. Every call throws an Error with a readable
// message on failure, so callers can show it in a toast. Response types are in types.ts.
import type {
  AccessToken, AccessTokensOverview, Attachment, BackupStatus, ChangeFeed, CiteEntry, DevicesOverview, FindPdfResult, Folder, Format, HistoryDiff, HistoryLog, HistoryStatus, HistoryVersion, ImportEntry, ImportPreview, Item, RenamedKey,
  ItemList, ItemNotes, ItemReferences, ItemsByIds, MetadataLookup, Milestone, NoteAttachments, NoteFile, NoteHistory, NoteKeys, NoteLinks, NoteMoved, NotePdf, NoteSaved, NotesListing, Pairing,
  ItemFieldValue, NoteLocks, NoteLockState, Passkey, PrivateStatus, PasskeysOverview, PdfImport, PluginField, PluginInfo, PluginSource, PluginsOverview, RenamePlan, Schema, Settings, SettingsResponse, SmartFolder, Stats, Tag, Task,
  TaskChanges, TaskHistoryEntry, TaskRef, TasksOverview, UpdaterState, UpdateStatus, RemoteBackupSetup, RemoteBackupConfiguration, Backup,
} from './types.js';
import { deviceSignedOut, offlineNow, pdfSaved } from './offline.js';
import { libraryOffline } from './offlineLibrary.js';
import { localPdf, notesOffline } from './offlineNotes.js';
import { toast } from './ui/toast.js';
import { openNewWindow, openPageInNewWindow } from './windows.js';

export class ApiError extends Error {
  status: number;
  data: unknown;
  constructor(message: string, status: number, data?: unknown) { super(message); this.status = status; this.data = data; }
}

// Which open page this is, so the change feed does not report a page's own edits back to it.
export const CLIENT_ID = (globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`).replace(/-/g, '');

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A JSON request; resolves to the parsed answer (typed by the caller as T). */
async function request<T = unknown>(method: Method, url: string, body?: unknown, signal?: AbortSignal, extra?: Record<string, string>): Promise<T> {
  const headers: Record<string, string> = { 'X-Synapse-Client': CLIENT_ID, ...extra };
  const opts: RequestInit = { method, headers, signal };
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(url, opts);
  } catch (e) {
    if (signal?.aborted) throw e;   // the caller cancelled it
    throw new ApiError('Cannot reach the server. Is it still running?', 0);
  }
  let data: any = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && data && data.paired === false) {
    // This device was signed out (Settings → Devices): its offline copy of the library goes, and the
    // page itself now explains how to pair again.
    deviceSignedOut();
    setTimeout(() => location.reload(), 1500);
  }
  if (!res.ok) throw new ApiError((data && data.error) || `Request failed (${res.status})`, res.status, data);
  return data as T;
}

const qs = (params: Record<string, unknown>) => new URLSearchParams(
  Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)]),
).toString();

export const api = {
  schema: () => request<Schema>('GET', '/api/schema'),
  stats: () => request<Stats>('GET', '/api/stats'),

  // lean: no abstracts or empty fields in the list (the item pane fetches the whole item)
  // the library's reads and its changes to papers go through offlineLibrary.ts: offline, they are
  // worked out from the saved library, and changes wait there to be sent
  listItems: ({ view, q, mode, tags }: { view: string; q?: string; mode?: string; tags?: string[] }) => libraryOffline.list({ view, q, mode, tags },
    () => request<ItemList>('GET', `/api/items?${qs({ view, q, mode, tags: tags && tags.join(','), lean: 1 })}`)),
  itemsByIds: (ids: string[]) => libraryOffline.byIds(ids, () => request<ItemsByIds>('GET', `/api/items?ids=${encodeURIComponent(ids.join(','))}`)),   // [] → just counts and sidebar
  getItem: (id: string) => libraryOffline.item(id, () => request<Item>('GET', `/api/items/${id}`)),
  createItem: (data: Partial<Item> = {}) => request<Item>('POST', '/api/items', data),
  updatePluginItem: (pid: string, id: string, changes: Record<string, unknown>) => request<Item>('PATCH', `/api/plugin-host/${encodeURIComponent(pid)}/items/${encodeURIComponent(id)}`, changes),
  updateItem: (id: string, data: Partial<Item>) => libraryOffline.update(id, data, () => request<Item>('PATCH', `/api/items/${id}`, data)),
  trash: (ids: string[]) => libraryOffline.trash(ids, () => request('POST', '/api/items/trash', { ids })),
  restore: (ids: string[]) => libraryOffline.restore(ids, () => request('POST', '/api/items/restore', { ids })),
  /** What offlineSync.ts sends for the changes to papers made offline (and saves papers with), past offlineLibrary.ts. */
  offlineLibraryOps: {
    update: (id: string, changes: Record<string, unknown>, base: Record<string, unknown> | null, at: number) =>
      request<Item>('PATCH', `/api/items/${id}`, base ? { ...changes, _offline_base: base } : changes, undefined,
        { 'X-Synapse-Offline': String(at), ...(base ? {} : { 'X-Synapse-Offline-Force': '1' }) }),
    tags: (ids: string[], add: string[], remove: string[], at: number) => request('POST', '/api/items/tags', { ids, add, remove }, undefined, { 'X-Synapse-Offline': String(at) }),
    folders: (ids: string[], add: number[], remove: number[], at: number) => request('POST', '/api/items/folders', { ids, add, remove }, undefined, { 'X-Synapse-Offline': String(at) }),
    trash: (ids: string[], at: number) => request('POST', '/api/items/trash', { ids }, undefined, { 'X-Synapse-Offline': String(at) }),
    restore: (ids: string[], at: number) => request('POST', '/api/items/restore', { ids }, undefined, { 'X-Synapse-Offline': String(at) }),
    /** Whole papers, as getItem gives them, to save for offline use. */
    full: (ids: string[]) => request<ItemsByIds>('GET', `/api/items?ids=${encodeURIComponent(ids.join(','))}&full=1`),
  },
  deleteForever: (ids: string[]) => request('POST', '/api/items/delete', { ids }),
  emptyTrash: () => request('POST', '/api/trash/empty'),
  regenerateCitekeys: (ids: string[]) => request<{ keys: Record<string, string> }>('POST', '/api/items/citekeys', { ids }),

  lookup: (id: string) => request<MetadataLookup>('POST', `/api/items/${id}/lookup`),
  fromIdentifier: (identifier: string, allowDuplicate = false, folderId: number | null = null, { fetchReferences }: { fetchReferences?: boolean } = {}) =>
    request<Item>('POST', '/api/items/from_identifier', { identifier, allow_duplicate: allowDuplicate, folder_id: folderId, fetch_references: fetchReferences }),
  fromPdfs: (files: Iterable<File>, folderId: number | null = null) => {
    const fd = new FormData(); [...files].forEach((f) => fd.append('file', f));
    if (folderId) fd.append('folder_id', String(folderId));
    return request<{ created: PdfImport[] }>('POST', '/api/items/from_pdf', fd);
  },
  findPdf: (id: string) => request<FindPdfResult>('POST', `/api/items/${id}/find_pdf`),
  requestPublisherPdfs: (ids: string[]) => request<{ accepted: boolean }>('POST', '/api/items/find-publisher-pdfs', { ids }, AbortSignal.timeout(8000)),

  uploadAttachments: (id: string, files: Iterable<File>) => { const fd = new FormData(); [...files].forEach((f) => fd.append('file', f)); return request('POST', `/api/items/${id}/attachments`, fd); },
  renameAttachment: (attId: number, name: string) => request<Attachment>('PATCH', `/api/attachments/${attId}`, { name }),
  deleteAttachment: (attId: number) => request('DELETE', `/api/attachments/${attId}`),

  getSettings: () => request<SettingsResponse>('GET', '/api/settings'),
  saveSettings: (changes: Partial<Settings>) => request<{ settings: Settings }>('PUT', '/api/settings', changes),
  resetSettings: () => request<{ settings: Settings }>('POST', '/api/settings/reset'),
  changes: (since?: number | null, epoch?: string | null) => request<ChangeFeed>('GET', `/api/changes?${qs({ since, epoch })}`),
  devices: () => request<DevicesOverview>('GET', '/api/devices'),
  newPairing: () => request<Pairing>('POST', '/api/devices/pairing'),
  cancelPairing: () => request('DELETE', '/api/devices/pairing'),
  renameDevice: (id: string, name: string) => request('PATCH', `/api/devices/${encodeURIComponent(id)}`, { name }),
  removeDevice: (id: string) => request('DELETE', `/api/devices/${encodeURIComponent(id)}`),

  passkeys: () => request<PasskeysOverview>('GET', '/api/passkeys'),
  passkeyOptions: (name: string) => request<Record<string, any>>('POST', '/api/passkeys/register/options', { name }),
  addPasskey: (credential: Record<string, unknown>) => request<{ passkey: Passkey }>('POST', '/api/passkeys/register', { credential }),
  removePasskey: (id: string) => request('DELETE', `/api/passkeys/${encodeURIComponent(id)}`),
  confirmOptions: () => request<Record<string, any>>('POST', '/api/passkeys/confirm/options'),
  confirm: (credential: Record<string, unknown>) => request<{ until: number }>('POST', '/api/passkeys/confirm', { credential }),

  accessTokens: () => request<AccessTokensOverview>('GET', '/api/mcp/tokens'),
  newAccessToken: (name: string, scope: 'mcp' | 'companion' = 'mcp') => request<{ token: string; entry: AccessToken }>('POST', '/api/mcp/tokens', { name, scope }),
  removeAccessToken: (id: string) => request('DELETE', `/api/mcp/tokens/${encodeURIComponent(id)}`),
  plugins: () => request<PluginsOverview>('GET', '/api/plugin-host'),
  pluginFields: () => request<{ fields: PluginField[] }>('GET', '/api/plugin-fields'),
  pluginSources: () => request<{ sources: PluginSource[] }>('GET', '/api/plugin-sources'),
  /** Add a paper from a plugin's list to the library (201; 200 with duplicate: true when it is there already). */
  addOutside: (paper: Item, folderId: number | null = null) =>
    request<{ item: Item; duplicate: boolean }>('POST', '/api/outside/add', { paper, folder_id: folderId }),
  itemFields: (id: string) => request<{ fields: ItemFieldValue[] }>('GET', `/api/items/${encodeURIComponent(id)}/fields`),
  /** A plugin's own route (/api/plugins/<id><path>), for its frontend (plugins/host.ts). */
  pluginRoute: <T = unknown>(id: string, method: Method, path: string, body?: unknown, query?: Record<string, unknown>, signal?: AbortSignal, headers?: Record<string, string>) => {
    const q = query ? qs(query) : '';
    return request<T>(method, `/api/plugins/${encodeURIComponent(id)}${path.startsWith('/') ? path : `/${path}`}${q ? `?${q}` : ''}`, body, signal, headers);
  },
  enablePlugin: (id: string) => request<{ plugin: PluginInfo }>('POST', `/api/plugin-host/${encodeURIComponent(id)}/enable`),
  disablePlugin: (id: string) => request<{ plugin: PluginInfo }>('POST', `/api/plugin-host/${encodeURIComponent(id)}/disable`),
  restartPlugin: (id: string) => request<{ plugin: PluginInfo }>('POST', `/api/plugin-host/${encodeURIComponent(id)}/restart`),
  setPluginSettings: (id: string, values: Record<string, unknown>) => request<{ values: Record<string, unknown> }>('PUT', `/api/plugin-host/${encodeURIComponent(id)}/settings`, values),
  setPluginRemoteMcp: (id: string, on: boolean) => request<{ plugin: PluginInfo }>('PUT', `/api/plugin-host/${encodeURIComponent(id)}/remote-mcp`, { on }),
  pluginLog: (id: string) => request<{ lines: string[] }>('GET', `/api/plugin-host/${encodeURIComponent(id)}/log`),
  backups: () => request<BackupStatus>('GET', '/api/backups'),
  backupNow: () => request('POST', '/api/backups'),
  restoreBackup: (name: string, source: 'local' | 'remote' = 'local') => request<BackupStatus & { restored: string; safety_backup: string }>('POST', '/api/backups/restore', { name, source }),
  remoteBackupSetup: () => request<RemoteBackupSetup>('GET', '/api/backups/remote'),
  saveRemoteBackup: (data: { provider: string; folder: string; namespace?: string; options: Record<string, string>; password_obscured?: boolean; ca_certificate?: string | null }) => request<{ configuration: RemoteBackupConfiguration }>('PUT', '/api/backups/remote', data),
  remoteBackupSets: () => request<{ sets: string[] }>('GET', '/api/backups/remote/sets'),
  testRemoteBackup: () => request('POST', '/api/backups/remote/test'),
  authorizeRemoteBackup: () => request<{ url: string }>('POST', '/api/backups/remote/authorize'),
  remoteBackups: () => request<{ backups: Backup[] }>('GET', '/api/backups/remote/archives'),
  retryRemoteBackups: () => request('POST', '/api/backups/remote/retry'),
  // updates of Synapse itself (Settings → Updates)
  updates: (refresh = false) => request<UpdateStatus>('GET', refresh ? '/api/updates?refresh=1' : '/api/updates'),
  installUpdate: () => request<UpdateStatus & { started: UpdaterState }>('POST', '/api/updates/install'),
  // autocompletion in notes (a model in LocalAI or Ollama on this computer)
  citekeyPreview: (pattern: string) => request<{ pattern: string; examples: string[] }>('GET', `/api/settings/citekey_preview?${qs({ pattern })}`),

  formats: () => request<{ formats: Format[]; exports: Format[] }>('GET', '/api/formats'),
  importPreview: (fileOrText: string | File, format?: string) => {
    if (typeof fileOrText === 'string') return request<ImportPreview>('POST', '/api/import/preview', { text: fileOrText, format });
    const fd = new FormData(); fd.append('file', fileOrText); if (format) fd.append('format', format);
    return request<ImportPreview>('POST', '/api/import/preview', fd);
  },
  importCommit: (entries: ImportEntry[], skipDuplicates: boolean, folderId: number | null = null, { keywordsAsTags }: { keywordsAsTags?: boolean } = {}) =>
    request<{ created: string[]; skipped: number; renamed_keys?: RenamedKey[] }>('POST', '/api/import/commit', { entries, skip_duplicates: skipDuplicates, folder_id: folderId, keywords_as_tags: keywordsAsTags }),
  clipboardBibtex: (ids: string[]) => request<{ text: string; count: number }>('POST', '/api/clipboard/bibtex', { ids }),
  exportText: (format: string, ids?: string[] | null) => request<{ text: string; format: string; count: number }>('GET', `/api/export?${qs({ format, ids: ids && ids.join(','), download: 0 })}`),
  exportUrl: (format: string, ids?: string[] | null) => `/api/export?${qs({ format, ids: ids && ids.join(',') })}`,

  rebuildFulltext: () => request('POST', '/api/fulltext/rebuild'),
  syncFulltext: () => request('POST', '/api/fulltext/sync'),

  /** Show the installed app's window again (macOS, on the computer running Synapse). */
  showAppWindow: () => request<{ shown: boolean }>('POST', '/api/window/front'),

  // folders · tags · smart folders
  createFolder: (name: string, parentId: number | null = null) => request<Folder>('POST', '/api/folders', { name, parent_id: parentId }),
  /** ``before``: the folder of the same parent to place it in front of; null puts it last. */
  updateFolder: (id: number, data: { name?: string; parent_id?: number | null; before?: number | null }) => request('PATCH', `/api/folders/${id}`, data),
  sortFolders: (parentId: number | null) => request('POST', '/api/folders/sort', { parent_id: parentId }),
  deleteFolder: (id: number) => request('DELETE', `/api/folders/${id}`),
  changeFolders: (ids: string[], add: number[] = [], remove: number[] = []) => libraryOffline.folders(ids, add, remove, () => request('POST', '/api/items/folders', { ids, add, remove })),
  tagItems: (ids: string[], add: string[] = [], remove: string[] = []) => libraryOffline.tags(ids, add, remove, () => request('POST', '/api/items/tags', { ids, add, remove })),
  updateTag: (id: number, data: { name?: string; color?: string | null }) => request<Tag>('PATCH', `/api/tags/${id}`, data),
  deleteTag: (id: number) => request('DELETE', `/api/tags/${id}`),
  createSmart: (name: string, query: string, mode: string) => request<SmartFolder>('POST', '/api/smart', { name, query, mode }),
  updateSmart: (id: number, data: { name?: string; query?: string; mode?: string; position?: number }) => request<SmartFolder>('PATCH', `/api/smart/${id}`, data),
  deleteSmart: (id: number) => request('DELETE', `/api/smart/${id}`),
  searchPreview: (q: string, mode: string) => request<{ count: number; sample: Pick<Item, 'id' | 'title' | 'year' | 'authors'>[] }>('GET', `/api/search/preview?${qs({ q, mode })}`),

  // notes (addressed by their path inside the notes folder)
  // the note calls go through offlineNotes.ts: a note kept for offline use opens and saves there
  // while Synapse cannot be reached
  notes: () => notesOffline.listing(() => request<NotesListing>('GET', '/api/notes')),
  getNote: (path: string) => notesOffline.get(path, () => request<NoteFile>('GET', `/api/notes/note?${qs({ path })}`)),
  /** The note, or only its hash when it still has ``hash`` (cheap enough to ask every few seconds). */
  checkNote: (path: string, hash: string) => notesOffline.check(path, hash, () =>
    request<NoteFile | ({ path: string; hash: string; unchanged: true } & NoteLockState)>('GET', `/api/notes/note?${qs({ path, unless: hash })}`)),
  // locked notes (backend/notes/locks.py): unlocked for this page only
  noteLocks: () => request<NoteLocks>('GET', '/api/notes/locks'),
  setNoteLockPassword: (password: string, current?: string) => request<{ password_set: boolean }>('PUT', '/api/notes/locks/password', { password, current }),
  lockNote: (path: string, locked: boolean) => request<NoteSaved & { locked: boolean }>('POST', '/api/notes/lock', { path, locked }),
  unlockNote: (path: string, secret: { password: string } | { credential: Record<string, unknown> }) =>
    request<{ path: string } & NoteLockState>('POST', '/api/notes/unlock', { path, ...secret }),
  unlockOptions: () => request<Record<string, any>>('POST', '/api/notes/unlock/options'),
  relockNotes: (paths?: string[]) => request('POST', '/api/notes/relock', { paths }),
  // private folders (backend/library/private.py): unlocked for this device; the rest is in privateWatch.ts
  setFolderPrivate: (id: number, makePrivate: boolean, hidden = false) =>
    request<PrivateStatus & { tree: Folder[] }>('PUT', `/api/folders/${id}/private`, { private: makePrivate, hidden }),
  setNoteFolderPrivate: (path: string, makePrivate: boolean, hidden = false) =>
    request<PrivateStatus>('PUT', '/api/notes/folder/private', { path, private: makePrivate, hidden }),
  unlockPrivate: (secret: { password: string } | { credential: Record<string, unknown> }) => request<PrivateStatus>('POST', '/api/private/unlock', secret),
  privateUnlockOptions: () => request<Record<string, any>>('POST', '/api/private/unlock/options'),
  /** Which of these PDF tabs (their file addresses) and notes this device just stopped seeing. */
  privateGone: (pdfs: string[], notes: string[]) => request<{ pdfs: string[]; notes: string[] }>('POST', '/api/private/gone', { pdfs, notes }),
  /** The unlocked notes were used (clicked, typed in, scrolled): they stay open the whole timeout from now. */
  touchNotes: (paths: string[]) => request<{ unlocked_for: Record<string, number | null> }>('POST', '/api/notes/unlock/touch', { paths }),
  createNote: (data: Record<string, unknown>) => notesOffline.create(data, () => request<Omit<NoteFile, 'info'>>('POST', '/api/notes/note', data)),
  noteHistory: (path: string, limit?: number) => request<NoteHistory>('GET', `/api/notes/history?${qs({ path, limit })}`),
  noteVersion: (id: string, path?: string, from?: string) => request<HistoryVersion>('GET', `/api/notes/history/version?${qs({ id, path, from })}`),
  historyStatus: () => request<HistoryStatus>('GET', '/api/notes/history/status'),
  historyLog: (limit = 100, skip = 0) => request<HistoryLog>('GET', `/api/notes/history/log?${qs({ limit, skip })}`),
  historyDiff: (from: string, to: string) => request<HistoryDiff>('GET', `/api/notes/history/diff?${qs({ from, to })}`),
  historyCheckpoint: (path?: string, restoredFrom?: string) =>
    request<{ commits: string[] }>('POST', '/api/notes/history/checkpoint', { path, restored_from: restoredFrom }),
  addMilestone: (label: string) => request<Milestone>('POST', '/api/notes/history/milestones', { label }),
  renameMilestone: (id: string, label: string) => request<Milestone>('PUT', `/api/notes/history/milestones/${encodeURIComponent(id)}`, { label }),
  deleteMilestone: (id: string) => request('DELETE', `/api/notes/history/milestones/${encodeURIComponent(id)}`),
  restoreMilestone: (id: string) => request<{ restored: string[]; trashed: string[]; trash_id: string | null }>('POST', `/api/notes/history/milestones/${encodeURIComponent(id)}/restore`),
  saveNote: (path: string, text: string, hash: string | null) => notesOffline.save(path, text, hash, (h) => request<NoteSaved>('PUT', '/api/notes/note', { path, text, hash: h })),
  /** Brings in a note's offline edits (offlineSync.ts; backend NotesService.apply_offline). */
  applyOfflineNote: (path: string, baseHash: string | null, baseText: string | null, versions: { text: string; at: number }[]) =>
    request<{ status: 'applied' | 'merged' | 'conflict' | 'deleted'; path: string; renamed_from?: string; hash?: string; text?: string; current?: string; base?: string; mine: string; merged?: string }>(
      'POST', '/api/notes/offline', { path, base_hash: baseHash, base_text: baseText, versions }),
  recreateNote: (path: string, text: string) => request<NoteSaved>('PUT', '/api/notes/note', { path, text, create: true }),
  // renaming, moving and deleting notes, PDFs and folders also work offline (offlineNotes.ts)
  moveNote: (path: string, to: string, hash?: string | null) => notesOffline.move(path, to, () =>
    request<NoteMoved>('POST', '/api/notes/move', { path, to, hash: hash?.startsWith('local:') ? undefined : hash })),
  newNoteFolder: (path: string) => notesOffline.newFolder(path, () => request<{ path: string }>('POST', '/api/notes/folder', { path })),
  trashNotes: (paths: string[], folders: string[] = []) => notesOffline.trash(paths, folders, () =>
    request<{ trash_id: string; paths: string[]; pdfs: string[] }>('POST', '/api/notes/trash', { paths, folders })),
  moveNoteFolder: (path: string, to: string) => notesOffline.moveFolder(path, to, () => request<NoteMoved>('POST', '/api/notes/folder/move', { path, to })),
  /** What offlineSync.ts sends for the place changes made offline, past offlineNotes.ts. */
  offlineNoteOps: {
    listing: () => request<NotesListing>('GET', '/api/notes'),
    move: (path: string, to: string) => request<NoteMoved>('POST', '/api/notes/move', { path, to }),
    moveFolder: (path: string, to: string) => request<NoteMoved>('POST', '/api/notes/folder/move', { path, to }),
    newFolder: (path: string) => request<{ path: string }>('POST', '/api/notes/folder', { path }),
    folderColor: (path: string, color: string | null) => request('PUT', '/api/notes/folder/color', { path, color }),
    addPdf: (file: Blob, path: string) => { const fd = new FormData(); fd.append('file', file, path.replace(/^.*\//, '')); fd.append('folder', path.replace(/\/?[^/]*$/, '')); return request<NotePdf>('POST', '/api/notes/pdf', fd); },
    trash: (paths: string[], folders: string[]) => request<{ trash_id: string; paths: string[]; pdfs: string[] }>('POST', '/api/notes/trash', { paths, folders }),
    /** Whether Synapse still has the note as ``hash`` (false: changed meanwhile). */
    unchanged: (path: string, hash: string) => request<{ unchanged?: boolean }>('GET', `/api/notes/note?${qs({ path, unless: hash })}`).then((r) => !!r.unchanged),
  },
  setNoteFolderColor: (path: string, color: string | null) => notesOffline.folderColor(path, color, () => request<{ folder_colors: Record<string, string> }>('PUT', '/api/notes/folder/color', { path, color })),
  restoreNoteBatch: (trashId: string) => notesOffline.restore(trashId, (id) => request<{ paths: string[]; pdfs: string[]; skipped: string[] }>('POST', '/api/notes/restore', { trash_id: id })),
  noteKeys: () => request<{ keys: NoteKeys }>('GET', '/api/notes/keys'),
  // reference lists (citation graph)
  itemReferences: (id: string) => request<ItemReferences>('GET', `/api/items/${id}/references`),
  fetchReferences: (id: string) => request<ItemReferences>('POST', `/api/items/${id}/references`),
  queueReferences: (ids: string[]) => request('POST', '/api/references/queue', { ids }),
  citationGraph: () => request('GET', '/api/graph/citations'),
  noteTrash: () => request<{ trash: { trash_id: string; path: string; trashed_at?: string; deletes_at?: string }[]; retention: Settings['notes_trash_retention'] }>('GET', '/api/notes/trash'),
  noteAttachments: () => request<NoteAttachments>('GET', '/api/notes/attachments'),
  restoreNoteAttachment: (trashId: string, name: string) => request('POST', '/api/notes/attachments/restore', { trash_id: trashId, name }),
  deleteNoteAttachment: (trashId: string, name: string) => request('POST', '/api/notes/attachments/delete', { trash_id: trashId, name }),
  citeIndex: () => request<{ items: CiteEntry[] }>('GET', '/api/notes/cite_index'),
  renamePlan: (old: string, nu: string) => request<RenamePlan>('GET', `/api/notes/rename_plan?${qs({ old, new: nu })}`),
  itemNotes: (id: string) => request<ItemNotes>('GET', `/api/items/${id}/notes`),
  restoreNote: (trashId: string, path: string) => request('POST', '/api/notes/restore', { trash_id: trashId, path }),
  noteLinks: (path: string) => request<NoteLinks>('GET', `/api/notes/links?${qs({ path })}`),
  searchNotes: (q: string) => notesOffline.search(q, () => request<{ results: { path: string; title: string | null; snippet: string; kind?: 'pdf'; id?: number }[] }>('GET', `/api/notes/search?${qs({ q })}`)) as Promise<{ results: { path: string; title: string | null; snippet: string; kind?: 'pdf'; id?: number }[] }>,
  // tasks (records in library.db; a note shows one with a {{task:id}} line)
  tasks: () => request<TasksOverview>('GET', '/api/tasks'),
  getTask: (id: string) => request<{ task: Task & { refs: TaskRef[]; subtasks: Task[] } }>('GET', `/api/tasks/${id}`),
  createTask: (data: TaskChanges) => request<{ task: Task; ref?: { path: string; line: number } }>('POST', '/api/tasks', data),
  updateTask: (id: string, data: TaskChanges) => request<{ task: Task; changed: Task[] }>('PATCH', `/api/tasks/${id}`, data),
  deleteTasks: (ids: string[]) => request<{ batch: string; ids: string[] }>('POST', '/api/tasks/delete', { ids }),
  restoreTasks: (batch: string) => request<{ ids: string[] }>('POST', '/api/tasks/restore', { batch }),
  restoreTask: (id: string) => request<{ ids: string[] }>('POST', '/api/tasks/restore', { id }),
  taskTrash: () => request<{ tasks: Task[] }>('GET', '/api/tasks/trash'),
  addTaskToNote: (id: string, path: string, afterLine: number | null = null) => request<{ ref: { path: string; line: number } }>('POST', `/api/tasks/${id}/notes`, { path, after_line: afterLine }),
  removeTaskFromNote: (id: string, path: string) => request<{ path: string; removed: number }>('POST', `/api/tasks/${id}/notes/remove`, { path }),
  convertToTasks: (text: string) => request<{ text: string; tasks: Task[] }>('POST', '/api/tasks/convert', { text }),
  taskHistory: (id: string) => request<{ history: TaskHistoryEntry[] }>('GET', `/api/tasks/${id}/history`),
  undoTaskChange: (historyId: number) => request<{ task: Task }>('POST', '/api/tasks/undo', { history_id: historyId }),
  rescanNotes: () => request<{ added: number; changed: number; removed: number }>('POST', '/api/notes/rescan'),
  uploadNotePdf: (file: File, folder: string) => notesOffline.addPdf(file, folder, () => { const fd = new FormData(); fd.append('file', file); fd.append('folder', folder); return request<NotePdf>('POST', '/api/notes/pdf', fd); }),
  uploadNoteImage: (file: File) => { const fd = new FormData(); fd.append('file', file); return request<{ path: string; markdown: string }>('POST', '/api/notes/attachments', fd); },
};

/** The "attachment" of a PDF kept in a notes folder: its file is served by number (it survives renames). */
export const notePdfAtt = (pdf: Pick<NotePdf, 'id'>): Pick<Attachment, 'id' | 'url'> => ({ id: 0, url: `/api/note-pdfs/${pdf.id}/file` });
const isNotePdf = (att: Pick<Attachment, 'url'>) => att.url.startsWith('/api/note-pdfs/');

export function fileUrl(att: Pick<Attachment, 'id' | 'url'>): string {
  if (isNotePdf(att)) return att.url;
  return /^https?:/.test(att.url) ? `/api/attachments/${att.id}/remote` : `/pdfs/${encodeURIComponent(att.url)}`;
}

/** The viewer's URL for a PDF, optionally at a page and at a spot on it: `at` is {q} (words to
 *  find on the page) or {rect: "x,y,w,h"} (a region, as fractions of the page) — see citeTarget.ts. */
export function viewerUrl(item: Pick<Item, 'id' | 'title'>, att: Pick<Attachment, 'id' | 'url'>, page?: number | null, at: ViewerSpot = {}): string {
  const p = new URLSearchParams({ file: fileUrl(att), title: item.title || 'PDF' });
  if (isNotePdf(att)) p.set('npdf', /\/api\/note-pdfs\/(\d+)\//.exec(att.url)![1]);   // annotations belong to this PDF
  else p.set('paper_id', item.id);
  if (att.id) p.set('att', String(att.id));   // annotations belong to this attachment
  if (page) p.set('page', String(page));
  if (at.q) p.set('q', at.q);
  if (at.rect) p.set('rect', at.rect);
  return `/viewer.html?${p}`;
}

/** Where to go in a PDF: words to find on the page, or a region "x,y,w,h" (fractions of the page). */
export interface ViewerSpot { q?: string; rect?: string }

/** A viewer tab; viewer.html defines zcViewerGoto so other tabs can point it somewhere else. */
type ViewerWindow = Window & { zcViewerGoto?: (to: { page?: number | null; q?: string; rect?: string }) => void };

/** A PDF to open in one of the app's own tabs (tabs/tabs.ts). */
export interface InAppPdf {
  key: string;
  url: string;
  title: string;
  spot: { page?: number | null; q?: string; rect?: string };
  newTab: boolean;
}

/** Opens PDFs in the app's own tabs; `open` answers false when PDFs open in browser tabs instead
 *  (Settings → PDF Viewer). Set by tabs/tabs.ts, so this module does not import the tabs. */
export interface PdfTabOpener { enabled(): boolean; open(pdf: InAppPdf): void }
let appTabs: PdfTabOpener | null = null;
export function setPdfTabOpener(o: PdfTabOpener | null): void { appTabs = o; }

function openInApp(item: Pick<Item, 'id' | 'title'>, att: Pick<Attachment, 'id' | 'url'>, page: number | null | undefined, at: ViewerSpot, newTab: boolean): boolean {
  if (!appTabs?.enabled()) return false;
  appTabs.open({ key: fileUrl(att), url: viewerUrl(item, att, page, at), title: item.title || 'PDF', spot: { page, q: at.q, rect: at.rect }, newTab });
  return true;
}

/** Where a PDF will be opened: a browser tab (`win`), or one of the app's own tabs (`inApp`). */
export interface PdfTab { win: Window | null; reuse: boolean; inApp?: boolean; newTab?: boolean }

/* One viewer tab per PDF: opening a PDF that already has a tab (opened from this app tab) scrolls
 * that tab to the new spot and brings it forward instead of opening another one. `newTab` (Cmd/
 * Ctrl+click on a citation) always opens a fresh tab, which then becomes the one reused. The same
 * holds for the app's own tabs, which tabs/tabs.ts keeps. */
const pdfTabs = new Map<string, Window>();   // fileUrl → window

const tabName = (att: Pick<Attachment, 'id' | 'url'>) => `zc-pdf:${fileUrl(att)}`;

/** The live viewer tab already showing this PDF, if any. */
function viewerTab(att: Pick<Attachment, 'id' | 'url'>): ViewerWindow | null {
  const w = pdfTabs.get(fileUrl(att)) as ViewerWindow | undefined;
  try {
    if (w && !w.closed && typeof w.zcViewerGoto === 'function'
        && new URLSearchParams(w.location.search).get('file') === fileUrl(att)) return w;
  } catch { /* navigated elsewhere */ }
  pdfTabs.delete(fileUrl(att));
  return null;
}

/** Point an existing viewer tab at a spot and show it. */
function reuseTab(w: ViewerWindow, page: number | null | undefined, at: ViewerSpot): void {
  w.zcViewerGoto!({ page, q: at.q, rect: at.rect });
  w.focus();
}

/**
 * A tab for this PDF, taken synchronously inside the click (popup blockers want that) for callers
 * that only know where to go after an await; finish with `pointPdfTab`.
 */
export function pdfTabFor(att: Pick<Attachment, 'id' | 'url'>, { newTab = false } = {}): PdfTab {
  if (appTabs?.enabled()) return { win: null, reuse: false, inApp: true, newTab };   // no popup to take
  const w = !newTab && viewerTab(att);
  if (w) return { win: w, reuse: true };
  return { win: window.open('about:blank', newTab ? '_blank' : tabName(att)), reuse: false };
}

export function pointPdfTab(tab: PdfTab, item: Pick<Item, 'id' | 'title'>, att: Pick<Attachment, 'id' | 'url'>, page?: number | null, at: ViewerSpot = {}): void {
  if (tab.inApp && openInApp(item, att, page, at, !!tab.newTab)) return;
  if (tab.reuse) {
    const w = viewerTab(att);
    if (w && w === tab.win) return reuseTab(w, page, at);
  }
  const url = viewerUrl(item, att, page, at);
  if (!tab.win) { window.open(url, '_blank'); return; }
  tab.win.location.href = url;
  pdfTabs.set(fileUrl(att), tab.win);
}

/** Open a PDF in a new window: in a tab of a new app window, or in a viewer window of its own
 *  when PDFs open in browser tabs. */
export function openPdfInNewWindow(item: Pick<Item, 'id' | 'title'>, att: Pick<Attachment, 'id' | 'url'>, page?: number | null): void {
  const url = viewerUrl(item, att, page);
  if (appTabs?.enabled()) openNewWindow({ pdf: url });
  else openPageInNewWindow(url);
}

/** False while offline for a PDF that was never saved (Settings → Offline Use); links open as before. */
export function attachmentOpensOffline(att: Pick<Attachment, 'id' | 'url'> & { type?: string }): boolean {
  return !offlineNow() || (att.type !== undefined && att.type !== 'pdf') || pdfSaved(fileUrl(att));
}

/** Open a PDF in the viewer, reusing its tab when it has one (see above). */
export function openAttachment(item: Pick<Item, 'id' | 'title'>, att: Pick<Attachment, 'id' | 'url'>, page?: number | null, at: ViewerSpot = {}, { newTab = false } = {}): void {
  if (!attachmentOpensOffline(att)) { toast('This PDF is not saved on this device, so it cannot be opened offline.', { type: 'error' }); return; }
  if (openInApp(item, att, page, at, newTab)) return;
  const w = !newTab && viewerTab(att);
  if (w) return reuseTab(w, page, at);
  const win = window.open(viewerUrl(item, att, page, at), newTab ? '_blank' : tabName(att));
  if (win) pdfTabs.set(fileUrl(att), win);
}

/** A PDF added offline, not yet in Synapse: the browser's own viewer shows it (Synapse's needs its number). */
export function openLocalPdf(id: number): void {
  const blob = localPdf(id);
  if (blob) window.open(URL.createObjectURL(blob), '_blank', 'noopener');
}

/** Open a PDF kept in a notes folder in the viewer (an app tab, or a browser tab: see Settings → PDF Viewer). */
export function openNotePdf(pdf: Pick<NotePdf, 'id' | 'path'>, page?: number | null, at: ViewerSpot = {}, opts: { newTab?: boolean } = {}): void {
  if (pdf.id < 0) { openLocalPdf(pdf.id); return; }
  openAttachment({ id: '', title: pdf.path.split('/').pop()!.replace(/\.pdf$/i, '') }, notePdfAtt(pdf), page, at, opts);
}
