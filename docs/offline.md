# Offline use

Synapse can keep working when the server cannot be reached: an iPad without a connection, a laptop
away from the computer that runs Synapse. Nothing is saved on a device unless its user turns this
on, so the default is the plain app, and PDFs are never downloaded in bulk: each one is chosen.

## Turning it on

**Settings → Offline Use** has one switch per browser (the choice is kept in that browser's
`localStorage`, key `zc.offline`; it is not a server setting, because the saved copy lives in that
browser). Turning it on:

1. registers the service worker (`frontend/sw.js`, started by `frontend/src/offline.ts`);
2. saves the app: every page, script, style, font and image, listed by the server at
   `GET /api/offline/shell` (`backend/frontend.py`, with a `version` that changes when any of them does);
3. saves the library: the list, the Trash and the duplicates, each paper's details (in batches of
   100, `GET /api/items?ids=…&full=1`; later saves fetch only papers new or changed since, by their
   date, title, attachments, tags, folders and plugins' fields) and what the app asks for when it starts.

No PDF is saved by this. Progress and the result show in the page (`views/settings/offline.ts`,
`offlineSync.ts`). The save is repeated quietly a few seconds after the app starts and whenever the
browser comes back online, so new papers and a new version of Synapse are saved too (files already
saved are not fetched again). It also fetches again the annotation lists of the PDFs made available
offline, saves again a PDF whose file changed in Synapse (asked with `HEAD`: ETag, date, size), and
forgets saved PDFs, papers and lists that left the library. **Save Now** repeats it by hand. When
the saved copy uses 80 % of what the browser allows Synapse, the app says so once.

## Choosing PDFs

While offline use is on, the item list's menu (one paper, or several selected) and a PDF's own menu
(its row in the list; its ⋯ menu on the phone) have **Make Available Offline**, which saves the PDF
and its annotation list, or **Remove Offline Copy** once all of them are saved, which deletes the
copies (`setPdfsOffline`, `offlineMenuEntry` in `offlineSync.ts`). A PDF opened online is not saved
by that. A small green dot on a paper's PDF mark shows that it is available offline.
A folder of the library has **Make Its PDFs Available Offline** in its menu (the sidebar; on the
phone, the folders menu while the folder is shown): the PDFs of its papers are saved, and those of
papers added to it later at the next save (`zc.offline.pdfFolders`); **Remove Offline Copies of
Its PDFs** stops it and deletes the copies not kept through another folder (`folderOfflineEntry`).
Turning the switch off cleans up after itself: it stops a save in progress, unregisters the worker
(which stops saving at once, even for pages still open), deletes the saved files, the queue of waiting
annotation changes (after asking, when some are waiting) and what the browser remembered about the
last save (`zc.offline*` in `localStorage`).

It needs a secure page: https, or Synapse open as `localhost`. Elsewhere the switch says so.
Saved files count against the browser's storage quota for Synapse's address; the page shows the use.

## Notes

While offline use is on, **Make Available Offline** in the notes list's menu (a note, several, or a
folder: its notes now and later) keeps notes on the device (`frontend/src/offlineNotes.ts`). Their
text lives in IndexedDB (`synapse-offline-notes`), not in the shared Cache Storage, and is refreshed
by every save made online and by the background save. **Locked notes are never kept**: a note that
answers as locked is forgotten. A green dot in the notes list marks a kept note; offline, notes not
kept are dimmed and opening one says so.

**Nothing private is kept** either ([private folders](features.md#private-folders)): papers in
private folders (marked `private` in the library's answers) and their PDFs, notes in private notes
folders and private papers' notes (`private` in the notes listing and in a note's answer), and the
notes folder's private PDFs are left out of every save and of Make Available Offline, and copies
saved before are forgotten at the next save, which runs when private folders lock or a folder is
made private. Every answer of the API to a device that has private folders unlocked carries
`X-Synapse-Private: 1` (files: when they are private) and `Cache-Control: no-store`; `sw.js`
keeps no copy of such an answer, so the saved library stays the one seen while locked.

The note calls of `api.ts` (`getNote`, `checkNote`, `saveNote`, `createNote`, `notes`) go through
`notesOffline`, so the editor (`NoteSession`) and the phone work unchanged:

- **A note open when the connection drops**, never made available offline, saves locally too: the
  text the editor opened it with (kept in memory only, `opened`) is its base, and it is kept until
  its versions are in Synapse.
- **Offline**, a kept note opens from IndexedDB and each save becomes a *local version* (its text
  and the time it was made; saves less than 2 minutes apart are one version). The save answers with
  a local hash (`local:…`), and the note keeps saving locally until its versions are in Synapse. An
  amber dot marks it. **New notes** can be created offline (the listing shows them). Notes (kept or
  not), **folders** (new, renamed, moved, deleted, coloured) and the **PDFs of the notes folder**
  (added, renamed, moved, deleted) can be changed offline too, Undo included: each change goes, in order, into a log
  of place changes (IndexedDB `synapse-offline-notes` / `places`, `PlaceOp`), and the listing shows
  Synapse's notes with the log applied, at once. A kept note's record follows the changes (its
  `origin` is where Synapse has it meanwhile); a PDF keeps its number, so a saved copy still opens.
  A PDF added offline waits in the log itself (the file, as a Blob) and is listed with a negative
  number; until Synapse has it, it opens in the browser's own viewer (an iPad shows it, Chrome on
  Android downloads it), and highlights wait for Synapse's viewer. Should Synapse give it another
  name (taken meanwhile), the changes after it follow (`retarget`).
  While changes wait, later ones are logged too even with Synapse answering, so they go in in order.
  Locking notes needs Synapse.
- **Back online** (the browser's `online` event, or Synapse answering again), `pushNotes`
  (`offlineSync.ts`) first makes the logged changes in Synapse, in order (`pushPlaces`): Synapse
  updates links to what moved as usual. A deletion deletes only what Synapse still has as this
  device saw it (a note's time, a PDF's size; a kept note's hash): a note changed or added in a
  folder meanwhile stays, with its folder, and this is said. A change Synapse refuses (a name taken
  meanwhile, something deleted there) is left out and said, and kept notes go back to where Synapse
  has them (`settleRecords`). Then it sends
  each note's versions with the text and hash it started from to
  `POST /api/notes/offline` (`NotesService.apply_offline`):
  - the note did not change in Synapse: each version is written and committed on its own, by this
    device, dated when it was made, with the subject "Edited … offline"
    (`NoteHistory.offline`): the history stays linear, as if the device had been online;
  - it changed: each version is first merged three-way with Synapse's text (`NoteHistory.merge`,
    `git merge-file`), then recorded the same way (`status: "merged"`);
  - a merge overlaps (`status: "conflict"`) or the note was deleted (`"deleted"`): nothing is
    written. The note's next opening (or at once, when it is open) asks
    (`views/notes/offlineConflict.ts`): **Keep the version in Synapse**, **Keep my offline version**,
    or **Fix by hand**, which puts the merge with Git's conflict markers (`<<<<<<< Saved in Synapse`,
    `>>>>>>> Your offline edit`) in the editor to edit
    and save as usual. A deleted note can be saved again or let go.
  - A locked note (423) keeps its versions until it is unlocked on this page.
  - A note created offline whose name was taken in Synapse meanwhile is created under a free name
    (`renamed_from` in the answer; the device follows it and says so), never merged into the other
    note. Sent twice (the answer was lost), the same text is not written again.
- **Search**: offline, the notes search (`searchNotes`) looks in the kept notes' text and names.
- An open note learns the result by its regular check (`checkNote`): the local hash is no longer the
  note's, so its text becomes Synapse's (the merge included). A save sent with the local hash after
  the versions went in unchanged is based on the hash they became (`synced`).

Turning offline use off asks first when notes have edits that are not in Synapse yet.

## The library

The library's calls of `api.ts` (`listItems`, `itemsByIds`, `getItem`, `updateItem`, `tagItems`,
`changeFolders`, `trash`, `restore`) go through `libraryOffline` (`frontend/src/offlineLibrary.ts`):

- **Changes** to papers made while Synapse cannot be reached (a field, tags, folders, moving to the
  Trash and back) wait in IndexedDB (`synapse-offline-library` / `queue`), in order, and answer at
  once. Every list, paper and count the app reads shows them (`applyOps`), also while Synapse
  answers and they are still on their way; while changes wait, later ones wait behind them.
- **Views and search** offline are worked out from the saved library and Trash: every folder (with
  its subfolders as the setting says), Unfiled, the Trash, smart folders, tag filters and searches
  (`librarySearch.ts` follows `backend/library/search.py`: terms, phrases, `-` and the filters `tag:`,
  `folder:`, `type:`, `year:`, `added:`, `has:`, `is:review`, `author:`… on the papers' details; not
  the text of PDFs, abstracts, notes or plugins' filters). Duplicates and plugins' lists show as last
  saved. The worker keeps only the library, Trash, Duplicates and plugins' lists, never a search.
- **Back online**, `flushLibrary` (`offlineSync.ts`) sends them in order, after the notes, with the
  time each was made (`X-Synapse-Offline`). An edit sends `_offline_base`, the values the device
  had: `PATCH /api/items/<id>` merges field by field (`offline_clashes` in `backend/api/items.py`,
  tags and folders compared as sets); a field changed in Synapse meanwhile to something else
  answers 409 with `conflict` (`backend/replay.py`, which plugins reach as `backend.plugins.replay`),
  the others go in, and the app asks: **Keep the version in Synapse** or **Keep mine** (sent again
  with `X-Synapse-Offline-Force`).
- Adding papers, deleting them for good, and changing folders, tags and smart folders themselves
  need Synapse.

## Plugins

Plugins take part through the plugin API ([offline use in plugins](plugins.md#offline-use-116)):
routes they keep are saved with the library, and writes they allow wait on the device
(`frontend/src/plugins/offlineQueue.ts`, IndexedDB `synapse-offline-plugins`) and are sent in order
when Synapse answers again, each route merging them itself. **Tasks**: ticking, editing a task's
title, details or due date, new tasks, moving tasks (dragging, indenting), deleting them (with
Undo: the trash batch is named on the device), putting a task into a note or taking it out, and
tasks made inside a note (the task popup, `{{` completion, a block's Add, checkbox lines turned
into tasks: converted on the device as the server would) work offline and survive a reload. Back
online the notes go in first, then the tasks, so a task shown in a note made offline finds it. An
edit merges field by field with changes made in Synapse, and a field changed on both sides asks
(keep Synapse's or mine); a move under a task deleted meanwhile leaves the task where it was, and
deleting tasks already deleted in Synapse is done. Restoring from the Tasks trash needs Synapse.
A write refused for good (400, 404…) is set aside for Settings → Offline Use; one that may succeed
later (no answer, 5xx, 408, 429, 401, 403) waits with the ones after it.

## Not in Synapse yet

**Settings → Offline Use** lists, one row each, what was changed on this device and is not in Synapse
yet (`views/settings/offlineWaiting.ts`): annotation changes, notes with offline versions (Open,
Discard) or waiting for a choice (Open), changes of place, changes to papers and plugins' writes
(Discard). What Synapse refused is listed first, with why, to **Retry** (sent again, last) or
**Discard**. The pill at the bottom counts every change waiting.

## Reachability, tunnels and signing out

Synapse counts as unreachable when the browser is offline, a request gets no answer within 6 s
(it is cancelled then), or a proxy in front of Synapse answers for it: 502, 503, 504 and 520–530,
which Cloudflare Tunnel answers while Synapse is stopped or too slow (`unreachableStatus` in
`offline.ts`, `proxyDown` in `sw.js`). Then pages and data come from the saved copy. A call of
the page that does not pass through the worker (a note saved, changes sent later) and gets no
answer marks Synapse unreachable too (`markUnreachable`), so the page asks again every 15 s and
sends what waits as soon as it answers. A change that
gets one of these answers, or 408/429/5xx, waits; only a definite refusal is set aside.

A **401** means this device was signed out of Synapse (Settings → Devices) or its sign-in ran out.
The worker deletes the saved copy of the library at once (`signedOutNow`), and the page forgets the
kept notes without changes waiting (`SIGNED_OUT_EVENT`). The changes made offline stay, as this
device's own work: the pill says to sign in again, and they are sent once Synapse answers (the page
asks `/sw.js` every 15 s).

The switch lives in `localStorage`, which a browser may clear on its own: when the worker is there
without the switch but changes still wait in IndexedDB, offline use is turned back on rather than
deleting them (`anythingWaiting`).

## What it does

- **Reading.** What the app needs offline (`KEEP` in `sw.js`, an allowlist: the app's files, the
  library, Trash and Duplicates lists, papers' details, annotation lists, chosen PDFs, the notes
  listing, plugins' files and kept routes, and what the app reads at start) is kept in the Cache
  Storage (`synapse-offline-v1`) when it succeeds. Pages and data come from the network first (6 s,
  then cancelled) and fall back to the saved copy; a chosen PDF comes from the saved copy first,
  also in byte ranges (the viewer reads large files in parts), and other PDFs straight from the
  network, unsaved. Never kept: everything else, among it streams, secrets (passkeys, devices,
  backups, updates, AI tokens and conversations), searches, and the text of notes
  (`/api/notes/note`, history, links, locks), so a locked note cannot outlive its lock in a cache.
  The settings are kept without keys for other services (`*_api_key`, tokens, passwords).
- **Which entries are available.** While Synapse cannot be reached (the browser is offline, or the
  server stopped answering) a paper whose PDFs are not saved is dimmed in the list and on the phone,
  its PDF mark is greyed with "Not saved for offline use", and opening such a PDF says it is not
  saved instead of failing. A paper without a PDF is just its record and is available. A small
  pill at the bottom says "Offline" or "Synapse can't be reached".
- **Annotations.** A create, change or delete that cannot reach the server gets a `202` reply at once.
  It is queued in IndexedDB (`synapse-offline` / `outbox`) and also applied to the saved annotation
  list, so a reload while offline still shows it (and again whenever the list is saved anew while
  changes wait). The queue is sent in order when Synapse answers again, after any successful
  request, and every 30 s while items wait. A create that reached Synapse the first time (its answer
  was lost) and a deletion of what is gone already count as sent. An entry Synapse refuses for good
  moves to `refused`, for Settings → Offline Use; one answered 401, 403, 408, 429 or 5xx waits.
- **Not covered:** locking notes and restoring from the notes trash offline; adding papers; the
  text of PDFs and abstracts in searches.

## Phones and tablets

Everything above works on an Android phone (Chrome) and on an iPad (Safari), and is checked on both
(`tests/e2e/offline_mobile_checklist.py`: Chromium with a phone's screen, WebKit with an iPad's).
On the phone layout, notes and folders are kept with a long press on their row or the ⋯ menu of a
note or folder, and kept notes carry the same dots; on an iPad (the desktop layout) a long press
opens the same menus a right-click does (`ui/longpress.ts`). Turning offline use on asks the browser
to keep the saved copy (`navigator.storage.persist()`): without it Safari deletes a site's data
after about a week without a visit, and other browsers when space runs low. On an iPad, adding
Synapse to the Home Screen also keeps it. Safari needs https for all of this (the switch says so).

## Where it lives

| What | Where |
|---|---|
| Worker: caching, the queue, saving lists of files in small batches, pruning | `frontend/sw.js` |
| Registering, removing, reachability, signing out, the pill, which PDFs are saved | `frontend/src/offline.ts` |
| Changes to papers, views and search offline | `frontend/src/offlineLibrary.ts`, `librarySearch.ts`; `PATCH /api/items/<id>` (`backend/api/items.py`), `backend/replay.py` |
| What is not in Synapse yet (Settings) | `frontend/src/views/settings/offlineWaiting.ts` |
| What to save, progress, the automatic repeat, choosing PDFs | `frontend/src/offlineSync.ts` |
| The settings section | `frontend/src/views/settings/offline.ts` |
| The menu entries and the marks in the list and on the phone | `views/itemlist/menus.ts`, `views/itemlist/rows.ts`, `phone/library.ts`, `phone/reader.ts` |
| The list of the app's files | `backend/frontend.py` (`shell_files`) |
| Kept notes, local versions, the note calls offline; the log of place changes (notes, folders, PDFs) | `frontend/src/offlineNotes.ts` |
| Notes on the phone: long press, ⋯ menus, dots | `frontend/src/phone/notes.ts` |
| Bringing offline edits in: apply, merge, record | `NotesService.apply_offline` (`backend/notes/service.py`), `NoteHistory.offline`/`merge` (`recorder.py`), `POST /api/notes/offline` |
| The choice on a conflict | `frontend/src/views/notes/offlineConflict.ts` |
| Plugins' writes waiting, sent and merged | `frontend/src/plugins/offlineQueue.ts`, `host.ts` (`write`, `p.offline`), `backend/plugins/replay.py`; Tasks: `taskData.ts`, `routes.py`, `TaskStore.offline_clashes` |

Checklists: `python tests/e2e/run.py offline offline_notes offline_tasks offline_places offline_folders
offline_mobile offline_library` (`offline_library` puts a stand-in for Cloudflare Tunnel in front of
Synapse). Tests: `tests/notes/test_offline_notes.py`, `tests/test_offline_replay.py`,
`tests/test_offline_library.py`, `tests/js/librarySearch.test.mjs`.
