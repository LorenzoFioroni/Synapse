# Frontend

The web app is TypeScript in `frontend/src/`, compiled to plain ES modules in `frontend/js/`. It
has no framework: each view builds its own DOM, reads the shared state in `store.ts` and repaints
when an event tells it something changed. [Architecture](architecture.md#frontend) has the short
version of this page; this one goes into the build, the state contract, every module and the
recipes for adding to it.

## The build

| File | Role |
|---|---|
| `frontend/package.json` | The build tools (esbuild, TypeScript) and the type-only packages, pinned in `package-lock.json`. Scripts: `build`, `watch`, `check`. |
| `frontend/build.mjs` | Compiles `src/**/*.ts` to `js/` with esbuild: `format: 'esm'`, `target: 'es2022'`, `sourcemap: true`. |
| `frontend/tsconfig.json` | Type checking only (`noEmit`). esbuild does not type-check. |
| `backend/frontend.py` | Serves the pages and static files, and rebuilds `js/` when it is out of date. |

**One output file per source file.** esbuild runs without bundling, with `outbase: 'src'`, so
`src/views/notes/editor.ts` becomes `js/views/notes/editor.js`. The browser loads the same module
graph as the sources. Lazy `import()`s stay lazy, and relative paths into `vendor/` stay valid:
`editor.ts` loads `../../../vendor/cm6/cm6.js`, which resolves from `js/views/notes/` exactly as
it does from `src/views/notes/`. Imports in the sources therefore name `.js` files;
`moduleResolution: "bundler"` lets TypeScript map them to the `.ts` sources.

**Clean builds.** `build.mjs` deletes `js/` before each build, so a deleted source leaves no stale
output behind. After a build without errors it writes `js/.build-stamp` (the time of the build).

**Source maps.** Every `.js` file has a `.js.map` next to it, so the browser's debugger shows and
steps through the TypeScript.

**Lazy loading.** Large or rarely used code is loaded on first use with `import()`:

- CodeMirror (`vendor/cm6/cm6.js`) and markdown-it with KaTeX (`vendor/md/md.js`) in
  `views/notes/editor.ts`, only when Notes is opened;
- `views/metadataReview.ts` from `afterAdd.ts`, `views/exportDialog.ts` from `settingsView.ts`;
- the classic scripts Mermaid (`views/notes/richRender.ts`; an IIFE built by `tools/md`) and force-graph (UMD)
  (`plugins/graph/frontend/forceGraph.ts`, using `p.assets.vendor`) by adding a `<script>` tag; they put `window.mermaid` and
  `window.ForceGraph` on the page.

### Why `js/` is not committed

`frontend/js/` and `frontend/node_modules/` are in `.gitignore`. `js/` is generated from `src/`,
so only the sources are kept in git and a commit can never hold the two out of step. The server
builds it instead: `server.py` calls `ensure_built(config.frontend_dir)` before it creates the
app.

- `needs_build(frontend)` is true when `js/.build-stamp` is missing, or when any file in
  `BUILD_INPUTS` (`src/`, `build.mjs`, `package.json`, `tsconfig.json`) is newer than it.
- `ensure_built` then runs `node build.mjs` if Node.js is on the `PATH` and
  `node_modules/esbuild` exists. A failed build raises `BuildError` with the compiler output.
- Without Node.js or without `npm ci`, an existing old build is served with a warning in the log
  (so `git pull` never stops a working install), and a missing build raises `BuildError` with the
  commands to run. `server.py` turns it into `SystemExit`.

`tests/test_frontend_build.py` covers these cases. Pages, scripts and styles are sent with
`Cache-Control: no-store` (`NO_CACHE`), so a rebuilt frontend is picked up on the next reload.

### Type checking

`npm run check` runs `tsc --noEmit` for `frontend/` and then for `../browser_extension` (see
[browser extension](browser-extension.md)). CI and the pre-commit hook run it. Bundled TypeScript
plugin frontends listed in
`tsconfig.json`, including `plugins/arxiv-today/frontend/main.ts`, are checked with the app.
The hook also runs for TypeScript changes under plugin frontend folders. ArXiv Today imports
only public Plugin API types and declares its `/news` response shape; its manifest points to
`main.ts`, which the plugin host bundles with esbuild when enabled. The settings that
matter:

- `strict` and `noUnusedLocals`: no implicit `any`, null checks, no unused variables or imports.
- `isolatedModules` and `verbatimModuleSyntax`: each file must compile on its own, because
  esbuild compiles files one at a time. Type-only imports are written `import type` (or with an
  inline `type`), so esbuild can drop them.
- `types: []`: no global `@types` package leaks into the app (`@types/chrome` is for the
  extension only).

Two files hold the types that are not in the code itself:

- `src/types.ts` describes what the JSON API answers (`Item`, `Attachment`, `Settings`,
  `ItemList`, `NotesListing` and so on). It names its backend sources: item fields from
  `backend/library/fields.py`, folders, tags and smart folders from `backend/library/organize.py`,
  settings from `DEFAULTS` in `backend/settings.py`. Keep it in step when an endpoint changes.
- `src/globals.d.ts` types what the pages put on `window` (`zcViewer`, `zcViewerGoto`, `zcLinks`,
  `pdfjsLib`, `mermaid`, `ForceGraph`, and the read-only hooks `zcNotes`, `zcGraph`, `zcChanges`,
  `zcAnnotations` used by the browser checklists) and the custom DOM events: `zc:pagecreated` and
  `zc:pagerendered` and `zc:textlayerrendered` on `document`, and `zc:longpress` on elements.

### Typing the vendored libraries

The app loads third-party code from `frontend/vendor/` (see
[`frontend/vendor/README.md`](../frontend/vendor/README.md) for versions, licences and how to
update). The types come from npm packages that `frontend/package.json` installs as
devDependencies at the same versions as the vendored builds. They are never bundled into the app.

| Vendored | Types from |
|---|---|
| `vendor/cm6/cm6.js` | `vendor/cm6/cm6.d.ts`, which repeats the re-exports of `tools/cm6/entry.js`; the types resolve to the `@codemirror/*` and `@lezer/*` packages. |
| `vendor/md/md.js` | `vendor/md/md.d.ts` (`MarkdownIt`, `katex`, `footnote`), resolving to `katex` and `@types/markdown-it`. |
| `vendor/pdfjs/pdf.min.mjs` | `vendor/pdfjs/pdf.min.d.mts`, resolving to `pdfjs-dist` 6.4.299; the viewer's modules reach it through `window.pdfjsLib` (`globals.d.ts`), set by `viewer/pdfjs.ts`. |
| `vendor/force-graph/` | `force-graph` 1.51.4, through `window.ForceGraph`. |
| `vendor/mermaid/` | No package: `globals.d.ts` declares the two calls the app makes (`Mermaid`). |

`tools/cm6/build.sh` and `tools/md/build.sh` write the `.d.ts` files when they rebuild a bundle.
When a library is updated, change its version in the `tools/*/package.json` and in
`frontend/package.json` together, or the types and the running code disagree.

## The pages

| Page | Loads | Notes |
|---|---|---|
| `index.html` | the CSS files, `vendor/md/katex/katex.min.css`, then `js/main.js` as a module | The blocking local `js/themeHint.js` applies the cached theme (`zc.themeHint` in `localStorage`) before first paint. |
| `viewer.html` | `css/tokens.css`, `vendor/pdfjs/pdf_viewer.css`, then the modules `js/viewer/pdfjs.js` (loads pdf.js, an ES module), `viewer.js`, `notesBridge.js`, `links.js`, `annotations.js`, `selection.js`; also `css/menu.css`, `css/ai.css`, `css/pdf-search.css`, `css/viewer-toolbar.css` and KaTeX's CSS for the Ask AI panel | The PDF viewer, one tab per PDF: a frame in one of the app's tabs (`tabs/tabs.ts`), or a browser tab of its own (Settings → PDF Viewer). Page/annotation styles and toolbar markup are inline; the toolbar's own styles live in `viewer-toolbar.css`. |
| `pair.html` | `js/access/pair.js` | Pairing from the QR link. The standalone module is built from `src/access/pair.ts`; its exact path is public before pairing. Styles stay inline. |
| `signin.html` | `js/access/signin.js` | Sent by the guard with status 401 instead of a protected page: pairing help and passkey sign-in. Its standalone module, built from `src/access/signin.ts`, is public before sign-in; it imports no protected modules. |

Both the app and viewer load `js/themeHint.js` as a blocking classic script before their body,
so the cached theme applies before first paint. The source is `src/themeHint.ts`. The other
page entry points are local modules; inline scripts and event attributes are forbidden by the
[Content Security Policy](sync-and-devices.md#the-guard).

In `viewer.html` module order matters: the pdf.js bridge runs first, then `viewer.ts`
publishes `window.zcViewer` before the add-ons run.
The add-ons import nothing from `viewer.ts` at run time (only its types). They hook in through
`window.zcViewer` and the `zc:pagecreated` / `zc:pagerendered` events, so each can change
without touching the others. `viewer.ts` owns the toolbar and shows the colour and size inputs a
tool has; it fires `zc:toolchange`, and `annotations/prefs.ts` then sets their values. `notesBridge.ts` also defines `window.zcViewerGoto`, which other app
tabs call to point an open viewer tab at a new spot (`api.ts`, `openAttachment`; `tabs.ts` for a viewer in
one of the app's tabs). Inside the app's tabs, `links.ts` keeps the viewer's Back/Forward in memory
(`jumpHistory.ts`) instead of the browser history the page around shares, and `inTab.ts` passes
the tab keys to the page around (`window.zcTabs`); see [the app window](desktop.md).

The viewer modules do not use `api.ts`: `viewer/annotations/model.ts` has a small `api()` of its
own (with its own `X-Synapse-Client` id), and `notesBridge.ts` calls `fetch` directly.

## Workspace shell

`views/toolbar.ts` owns toolbar actions, library search and the phone More menu;
`views/statusbar.ts` owns the footer. `main.ts` wires navigation and global shortcuts.

| Workspace | Toolbar | Footer |
| --- | --- | --- |
| Library (including folders, Trash and plugin paper lists) | Item creation, identifier lookup, import/export, library search and list/detail controls | Existing item/filter and selection counts |
| Notes | New note/folder, note export, note search and note panel controls | Active note body word count and its live save state; “No note open” for an empty tab |
| Tasks | Task panel controls; the Tasks page keeps its own search and creation UI | Total open tasks and overdue count from `tasks-count` |
| Plugin page | Shared navigation, notifications and Settings | No library counts |

The Notes search uses the existing name/content filter, moved out of the notes list into the
shared toolbar. Focusing it reveals the notes list and keeps a hidden list open while searching.
Its query and the applied library query survive workspace switches independently.
Pending debounced library input is cancelled on leaving Library, so it cannot switch the user
back while typing in Notes or Tasks. Phone menus expose actions for the active workspace too.
Note word counts use whitespace-separated Markdown body tokens containing a letter or number,
excluding frontmatter; they update while editing, on remote refresh and when switching tabs.
`note-status` announces active note text, save-state and tab changes to the shell. Background
indexing continues to report through notifications in every workspace.

## Settings organization and search

`settings/page.ts` renders the grouped navigation (`NAV_GROUPS`) and one section per entry;
`settingsView.ts` shows one at a time (`.current`; the entry is `.active`). Plugins is shown as its
list beside the chosen plugin's section (`.settings-inner.plugins-mode`, `plugin-<id>` ids
highlight Plugins). Each built-in page with settings ends with **Reset this page**, which saves
`state.settingsMeta.defaults` for the keys that have a control on it (`[data-key]`, `[data-seg]`,
plus the citation-key pattern and backup destination/folder); Settings → Library keeps Reset All.
Below 700px wide Settings opens on the navigation (`#settings-view.at-root`), drawn as grouped
lists with tiles and the values from `settings/navValues.ts`; a page replaces it, with a Back
button (from a plugin's page, back to Plugins).

General keeps appearance and item behaviour; the Notes section owns `notes_enabled`, `notes_trash_retention`, `notes_width`, `notes_equation_numbers`,
`notes_math_physics`, `notes_math_macros`, `notes_export_author` and `notes_lock_minutes`, and the
password for [locked notes](notes.md#locked-notes) (kept in `auth.db`, not a setting). Keys, values, defaults and immediate saving stay
unchanged; there is no settings migration. Notes preferences remain reachable when Notes is off.
Settings → Library has `private_lock_minutes` and `private_lock_on_hide` for
[private folders](features.md#private-folders): `views/privateFolders.ts` (making a folder
private, the unlock dialog, what the page does when they lock) and `privateWatch.ts` (shared with
the PDF viewer: reporting use, the unlock running out, locking when out of sight, and telling the
other windows through the `synapse-private` BroadcastChannel). The unlock form is
`renderUnlockForm` in `views/notes/lockScreen.ts`, shared with locked notes.

`settings/search.ts` owns filtering and its observer lifecycle. Search settings matches all query
words against section labels and help text, ignoring case and accents. Built-in sections and
plugin-owned or contributed sections participate. Fields' saved values and macro-validation
output are excluded. While searching, every matching section is shown (`.search-hit`) under its
title with an **Open page →** link (`[data-open-section]`); within it, rows (`.setting`,
`.plugin-row`) that match on their own are shown alone and the others get `.search-miss`, while a
section that matches only as a whole is shown entire. Controls keep the same DOM, values and
listeners. Navigation entries show their count of matches (a plugin's section counts for
Plugins) and entries without one are dimmed (`.nav-miss`). The summary ("N settings on M pages")
and empty state announce the outcome. Clearing search returns to the page shown before it.
Cmd/Ctrl+F or `/` focuses Settings search; Escape in the search field clears a query. Going to a
page (navigation, Open page) clears the filter.

A scoped MutationObserver rechecks results when plugins mount, redraw or remove controls and
sections. It disconnects before Settings closes. Removing a matching plugin keeps the query;
the remaining matches or the empty state replace it. On phones the search stays above the
navigation list and its results replace the list.

## State and actions

### `store.ts`: the state

`state` is one plain object of type `AppState`. Views read it freely.

| Field | What it holds |
|---|---|
| `schema` | `GET /api/schema`: item types and fields. |
| `settings`, `settingsMeta` | The user's settings and the rest of the `GET /api/settings` answer. |
| `view` | `'library'`, `'trash'`, `'duplicates'`, `'unfiled'`, `'folder:<id>'`, `'smart:<id>'`, `'source:<plugin>.<list>'` (a plugin's list of papers). |
| `query`, `mode` | The search text and scope (`SearchMode`). |
| `items`, `hits`, `counts`, `sidebar` | The current list (already filtered by the server), full-text snippets by id, the counts per view, and folders, tags and smart folders. |
| `tagFilter` | Tag names; items must have all of them. |
| `selection`, `anchor`, `cursor` | Selected ids, the anchor for Shift+click ranges, the keyboard row. |
| `sort`, `columns`, `openFolders` | Saved in `localStorage` (`zc.sort`, `zc.columns`, `zc.openFolders`). |
| `sourceSort` | The sort of a plugin's list; `null` (the start) is the plugin's own order (`_rank`). Not saved. `viewSort()` gives the one the view uses, `sortBy(col)` is a click on a column. |
| `fieldDefs`, `sources` | The per-item fields and the lists of papers running plugins offer (`plugins/host.ts` loads both). |
| `expanded` | Items whose attachment rows are shown. |
| `loading`, `indexer` | A list request is running; the last `/api/stats` answer. |
| `noteKeys` | Citation key → its paper note and how many notes cite it. |
| `order` | The list's display order, set by `views/itemlist/rows.ts` (only the rows on screen are in the DOM). |

`store.ts` also has the helpers that derive from the state: `byId`, `selectedItems`,
`currentSource`, `isOutside`, `sortedItems`, `folderTree`, `folderPath`, `folderTotal`, `folderDescendants`, `tagColor` and the
column definitions `COLUMNS`.

The list, the view, the search and the selection change through `actions.ts`. A few slices
belong to one view, which writes them itself: `settings` (`settingsView.ts`), `sort`
(`itemlist/columns.ts`), `noteKeys` (`itemlist.ts`), `order` (`itemlist/rows.ts`) and `indexer`
(`main.ts`).

### Events

`on(event, fn)` subscribes and `emit(event, payload)` calls every listener in order. There is no
unsubscribe: views subscribe once, in their `init…` function, for the life of the page.

The events are typed: `AppEvents` in `store.ts` lists every event name with its payload type
(`void` for none). `tsc` rejects an unknown name, a missing or wrong payload, and a listener that
expects something else. To add an event, add it to `AppEvents` and to the table below.

| Event | Payload | Emitted by | Heard by |
|---|---|---|---|
| `items` | none | `actions.ts` (load, refresh, remove, find PDF), `referencesSection.ts` | item list rows, item pane, sidebar, status bar, `main.ts` (stats), `itemlist.ts` (BibTeX cache), `notesView.ts` |
| `selection` | none | `actions.ts` | item list rows, item pane, status bar, `itemlist.ts`, `main.ts` (history entry) |
| `item-updated` | item id | `actions.patchLocal` | item list rows (that row), item pane (its header) |
| `sidebar` | none | `actions.ts` | sidebar |
| `view` | none | `actions.setView`, `actions.loadItems` | sidebar, `main.ts` (history entry) |
| `search` | none | `actions.setSearch` | `notesView.ts` (a search closes Notes) |
| `loading` | boolean | `actions.loadItems` | status bar |
| `tag-filter` | none | `actions.ts` | sidebar (tag pane) |
| `focus-field` | `{ id, field }` | `actions.newItem`, `itemlist.ts` | item pane |
| `columns` | none | `itemlist/columns.ts` | `itemlist.ts` (head and body) |
| `settings` | none | `settingsView.ts` | sidebar, rows (density), `notesView.ts`, `main.ts` |
| `indexer` | none | `main.ts` | sidebar, status bar |
| `workspace` | none | Notes, Tasks or plugin page navigation | sidebar, item list, note panels, toolbar, status bar, `main.ts` |
| `note-status` | none | `notesView.ts`, `notes/sidePanel.ts` | toolbar (export availability), status bar (active note body and save state) |
| `notes-count` | number or null | `notesView.ts`, `notes/tree.ts` | sidebar, `itemlist.ts` |
| `focus-list` | none | `notesView.ts`, `settingsView.ts` | `itemlist.ts` |
| `open-note` | `{ path, line? }` | item pane, `itemlist/menus.ts` | `main.ts` |
| `open-notes`, `close-notes` | none | sidebar | `main.ts` |
| `open-settings` | a section's navigation id, or none | `plugins/host.ts` ("Settings: <plugin>" commands) | `main.ts` |
| `show-item` | item id | `plugins/host.ts` (public `library.show`), `citeCard.ts`, `notesView.ts`, `referencesSection.ts` | `main.ts` |
| `open-import` | optional `File` | `itemlist/empty.ts`, `itemlist.ts`, `settingsView.ts` | `main.ts` |
| `open-identifier`, `clear-search` | none | `itemlist/empty.ts` | `main.ts` |
| `set-search-mode` | `SearchMode` | `itemlist/empty.ts`, `settingsView.ts` | `main.ts` |
| `sources` | none | `plugins/host.ts` (`syncSources`) | sidebar (its list), source variants pane |
| `open-view` | a view (`source:<id>`, `folder:<id>` …) | `plugins/host.ts` (`p.sources.open`) | `main.ts` (leaves Notes, Tasks, Settings or a page) |

The events `main.ts` hears are how a view reaches code it must not import (opening Notes from the
item pane, for example), which keeps the views free of import cycles.

### `actions.ts`: user-level operations

Views call these for anything that changes the item list. Each one calls `api`, updates `state`
and emits the events above; failures become a toast (`toastError`). The groups:

- **The list.** `loadItems` (a sequence number drops answers that a newer request superseded; a
  404 for a deleted folder falls back to the library; when every selected item left the list, the
  one after them is selected, as trashing does), `setView`, `setSearch`, `select`.
- **Small updates without a reload.** `patchLocal` replaces one item; `refreshItems(ids)` fetches
  only those items, and reloads the list instead when the view is filtered, because then items
  may leave or join it.
- **Items.** `updateField`, `newItem`, `trashSelected` (with Undo), `keepOnly`,
  `restoreSelected`, `deleteForever`, `emptyTrash`, `regenerateCitekeys`.
- **PDFs.** `openPdf`, `findPdf`, `findPdfs` (one at a time, cancellable), `uploadAttachments`,
  `addPdfsAsItems`.
- **Papers from a plugin's list.** `addOutside(items, folderId)` adds those not in the library
  (one request each, with a toast to undo), reloads the list (they come back as library items) and
  runs what Settings → Adding Items says. Items with `_outside` (id `x:…`) are not in the
  library: trashing, tags, dragging and copying BibTeX leave them out, and the item pane and the
  item menu have their own versions for them (`views/itempane/outside.ts`, `outsideMenu` in
  `itemlist/menus.ts`).
- **Folders and tags.** `createFolder`, `renameFolder`, `moveFolder`, `deleteFolder`,
  `addToFolder`, `removeFromFolder`, `moveBetweenFolders`, `removeFolderMembership`, `addTags`,
  `removeTags`, `toggleTagFilter`, `clearTagFilter`, `updateTag`, `deleteTag`, `deleteSmart`.

Views also call `api` directly for data that only they show or that is not in `state`: the
full item in the item pane, Notes, Settings, the references section and most dialogs. When such
a call changes items in the list, the view still goes through `refreshItems` or `loadItems` so
the store stays right.

### `api.ts`: the client

`api` is an object of one-line typed calls, one per endpoint, built on `request<T>(method, url,
body)`. It sends JSON (or `FormData` for uploads) and throws `ApiError` (with `status` and `data`)
whose message is the server's `error` or a readable fallback, so callers can show it as it is. A
network failure is `ApiError` with status 0. A 401 with `paired: false` reloads the page, which
then shows the pairing message.

Every request carries `X-Synapse-Client: CLIENT_ID`, a random id per page load. The change feed
uses it to leave a page's own edits out of what it reports back to that page.

`api.ts` also opens PDFs: `fileUrl`, `viewerUrl` and `openAttachment` keep one viewer tab per PDF
and reuse it through its `zcViewerGoto`; `pdfTabFor` and `pointPdfTab` take the tab inside the
click (popup blockers require that) for callers that know the page only after an `await`. When
PDFs open in the app's own tabs (the default), all three hand the PDF to `tabs/tabs.ts`, which
registers itself with `setPdfTabOpener` so that `api.ts` does not import it.

### `nav.ts` and `changes.ts`

`nav.ts` turns moves between the library and Notes into browser history entries, kept in
`history.state.zc` as a `NavEntry`: `{ ws: 'notes', path }`, `{ ws: 'notes', path, graph: true,
focus }` or `{ ws: 'library', view, sel }`. `navPush` adds an entry (or updates the current one if
it is the same place), `navUpdate` keeps the library entry's view and selection current,
`navSnapshot` refreshes the entry being left, and `initNav` calls back on `popstate`. While going
Back or Forward nothing is pushed.

`changes.ts` polls `/api/changes` every 4 s while the page is visible, and reloads the library
(`actions.loadItems`) or the notes (`notesChanged`) when another page, device or process changed
them. It waits while a field, a dialog or the editor is in use. See
[sync and devices](sync-and-devices.md).

## Module map

| Module | Role |
|---|---|
| `main.ts` | Entry point: loads schema/settings/library, initializes views, and wires navigation, shortcuts, resizer and drawer. On a phone (`phone/layout.ts`) it hands over to `phone/main.ts` instead. |
| `phone/layout.ts` | Which layout the page gets: the phone layout on a small touch screen, unless the device chose otherwise (`zc.layout`, `?layout=`); `switchLayout` reloads into the other one. |
| `phone/main.ts` | The phone layout's entry: settings, plugins, the change feed, the shell, what other parts ask for (an item, a note, a plugin's list), the settings button's menu and the **+** sheet. |
| `phone/shell.ts` | The tab bar (Library, Notes, +, the pinned plugin destination, Plugins), a stack of screens per tab, back (button, browser Back, edge swipe), choosing the pinned tab. |
| `phone/library.ts`, `phone/reader.ts` | The Library tab, a paper's page (with what plugins add), its details and references; a PDF over the screen. |
| `phone/notes.ts` | The Notes tab; a note for reading, its editor with the bar above the keyboard, a citation's sheet. |
| `phone/plugins.ts` | The Plugins tab; a plugin's list of papers (cards, rows, groups, swipes); a plugin's page drawn by its `phone` layout. |
| `phone/ui.ts`, `phone/model.ts` | Headers, sheets, cards, rows and swiping; the decisions without a DOM (unit-tested). |
| `views/toolbar.ts` | Workspace actions, independent library/notes search inputs and the phone More menu. |
| `views/statusbar.ts` | Workspace counts and note save state; background indexing job notifications. |
| `afterAdd.ts` | What runs after items are added (metadata, PDF, references, tags), per the never / always / ask settings. |
| `tabs/model.ts`, `tabs/tabs.ts` | The app's own tabs: the first tab (Library or Tasks), note tabs and PDF tabs. `model.ts` has the tabs without a DOM (opening, the preview tab, closing and where it goes, reopening, renamed and deleted notes, order, saving); `tabs.ts` draws the bar (`#tabbar`), holds a viewer frame per PDF tab (`#tab-views`), has the notes workspace show a note tab's note (`TabsHost`, from `main.ts`), the tab keys (`tabShortcut`), the menus and dragging tabs between windows. See [the app window](desktop.md). |
| `presence.ts` | Says hello to the server while the page is open, for a server that stops with its last window. |
| `windowColor.ts` | The window's title bar colour (`theme-color`): neutral, or the shown note's folder colour (see [the app window](desktop.md#folder-colours)). |
| `windows.ts` | Opening a place of the app in a new window (`openNewWindow`) and the address that names it (`placeHash`, `readPlace`); `main.ts` opens it (`openFromHash`). See [the app window](desktop.md#windows). |
| `extend.ts` | The extension points: registries of core workspace navigation, commands, pages (with an optional phone layout), item-pane sections, item actions (an optional `role`), the phone's capture entries and editor buttons that the views read and plugins (and `main.ts`, for Synapse's own commands) register into; keys (`parseKey`, `keyMatches`, `keyLabel`, `keyProblem`) and the palette's ranking. No DOM, unit-tested. |
| `plugins/host.ts` | Plugins' frontends: loads each running plugin's module and styles, gives it its `PluginContext`, takes everything back when it stops (see [plugins](plugins.md#the-frontend)). |
| `plugins/api.ts` | The `PluginContext` and the other types promised to plugins (types only; plugin authors copy it). |
| `icons.ts` | Inline SVG icons: `icon(name, cls)` and `typeIcon(itemType)`. |
| `util.ts` | Small helpers: `escapeHtml`, `h`, `debounce`, dates and sizes, `storage` / `store` (`localStorage` that never throws), `modKey`, `copyText`, `diffWords`, `hitBadge` (the "full text" or "note" badge of a search match). |

**`views/`: the library screens and dialogs.**

| Module | Role |
|---|---|
| `itemlist.ts` | The items table: selection, keyboard, dragging items out, file drops, copying BibTeX. |
| `itemlist/columns.ts` | The header: visible columns, order, widths, sorting. Plugins' per-item fields are columns `f:<plugin>.<name>` (`colDef`, `syncFieldColumns` and `fieldText` in `store.ts`), kept in the saved columns while their plugin is off. |
| `itemlist/rows.ts` | The virtualised rows: only rows near the viewport are in the DOM, between two spacers. |
| `itemlist/empty.ts` | What an empty list says, with buttons for what to do. |
| `itemlist/menus.ts` | Context menus for items and attachments, shared with the item pane. |
| `itemlist/commands.ts` | The library's commands for the palette: what the item menu does to the selected items (open or add a PDF attachment, find a PDF, metadata, references, folders, tags, citation keys, paper note, trash), restoring from the Trash, adding papers from a plugin's list, and the library's own actions (add PDFs as items, new folder or smart folder, show duplicates or the Trash). A command on the selection is offered only while the library is on screen and it fits what is selected; one on the library brings it on screen first. |
| `sourceVariants.ts` | A plugin source's variants in a second left pane beside the item list. The main sidebar keeps one source entry; choosing a row opens `source:<id>~<variant>`. |
| `itempane.ts` | The right-hand pane: editable fields, authors, abstract, attachments; *From Plugins* (values plugins attach, from `/api/items/<id>/fields`) and the sections plugins add. |
| `referencesSection.ts` | The item pane's References section (see [references](references.md)). |
| `settings/pluginSections.ts` | Mounts and disposes what plugins' frontends draw in Settings (`p.settingsPage`) inside each plugin's own section as their registry changes, preserving unrelated controls; asks for the plugins again when a frontend comes or goes. |
| `sidebar.ts` | One plain list of what the app shows — Library, Notes, then what plugins add (Tasks, Graph, lists of papers, pages) — with no headings; then what belongs to the library alone (Duplicate Items, Trash, folder tree, smart folders, tag pane, the indexing line), shown only while the library itself is (not Notes, Tasks, a page or a plugin's list). Library stays marked while one of its folders is shown, and from elsewhere it goes back to the library as it was. Drag and drop onto folders, tags and Trash. |
| `pages.ts` | A plugin's page in place of the library (`openPage`, `closePage`; `body[data-workspace="page"]`). |
| `palette.ts` | The command palette (⌘⇧P / Ctrl+Shift+P, F1): every command in `extend.ts`, best match first. |
| `organizeDialogs.ts` | Folder picker, tag editor and input, smart folder dialog. |
| `importDialog.ts`, `exportDialog.ts` | Import with preview and duplicate flags; export to the formats. |
| `identifierDialog.ts` | Add items by DOI, arXiv id or ISBN. |
| `metadataReview.ts` | Retrieve Metadata: the `LookupJob` (parallel, cancellable, can run in the background) and the shared review dialog, also used by Metadata Check. Each diff row wraps its text and inline word highlights together beside its +/− marker, including after editing a suggestion. |
| `settingsView.ts` | The Settings page: binds the controls and saves each change, shows one section at a time, Reset this page; `applyAppearance`. |
| `settings/page.ts` | The Settings markup (`settingsHtml`), the grouped navigation (`NAV_GROUPS`, `navItemHtml`, `setNavBadge`). |
| `settings/navValues.ts` | The current value beside some navigation entries (General · System…), shown on phones. |
| `settings/backups.ts`, `settings/devices.ts` | Settings → Backups and Settings → Devices (pairing). |
| `settings/updates.ts`, `updates.ts` | Settings → Updates (the version, newer commits, Check for Updates, Update Now and waiting for the restart) and the bell's "update available" ([updates](updates.md)). |
| `settings/passkeys.ts` | Settings → Devices → Passkeys: adding one with `navigator.credentials.create`, removing one. |
| `settings/aiAccess.ts` | Settings → AI Access: access tokens for `/mcp`, shown once with what to run for Claude Code or Codex, or the URL and header for another app; and companion tokens, shown once with the server address, a download button for `synapse_companion.pyz` (`/api/ai/companion-script`) and the command that starts it; the token is entered in the companion's window, so it is in no command line. Old browser tokens are listed for removal; new ones are no longer made. |
| `ai/client.ts`, `ai/status.ts` | Ask AI's calls (`/api/ai/status`, `ask`, the long-polled job, `cancel`) with plain `fetch` (the viewer shares this code and not `api.ts`), and the cached "is a companion token set up" that decides whether the entry points show. |
| `ai/*.ts`, `css/ai.css` | The Ask AI panel (placement, history, composer, messages), see [Ask AI](#ask-ai). |
| `settings/plugins.ts` | Settings → Plugins: the list of plugins found (filter chips; a row opens the plugin's page; its switch turns it on, after a confirmation listing its access, or off) and the Plugins badge ("N on"). Each plugin that can be read has a section (`#set-plugin-<id>`) shown beside the list: its name, switch, what it may do and any problem, then, while it is on, its settings drawn from the manifest (less those its frontend draws, `shows`), tools for other computers, what it offers, Restart and the log. `pluginsChanged()` redraws them when the change feed names `plugins`. See [plugins](plugins.md). |

**`views/notes/`: the notes workspace.** [Notes](notes.md) covers it in depth. In short:
`notesView.ts` sets the workspace up and opens and closes notes; `workspace.ts` is the shared
state; `noteSession.ts` saves (hash-checked, with drafts and retries); `editor.ts`,
`livePreview.ts`, `previewWidgets.ts`, `completion.ts` and `mathClick.ts` are the CodeMirror editor; `render.ts`,
`richRender.ts`, `embed.ts`, `linkData.ts`, `mdscan.ts`, `equations.ts`, `macros.ts` and `mathFit.ts` render Markdown and
math; `tree.ts`, `treeInput.ts` and `fileOps.ts` are the notes list; `readView.ts`,
`sidePanel.ts` and `panels.ts` the views around a note; `citeCard.ts`, `citeTarget.ts` and
`library.ts` connect citations to the library; `aiBar.ts` and `aiEdits.ts` show Claude's edits;
`historyView.ts` and `historyGroups.ts` the [notes history](notes-history.md#the-app);
`conflict.ts`, `diff.ts`, `rekeyDialog.ts` and `attachmentsDialog.ts` are dialogs; note diffs pair
adjacent removed and added lines and use `util.diffWords` for the darker changed spans; `exportNote.ts`
and `portable.ts` export a note as PDF, HTML or Markdown.

**`plugins/tasks/frontend/`: tasks.** [Tasks](tasks.md#frontend-pluginstasksfrontend) covers it. In short:
`taskData.ts` holds the tasks and makes the changes; `taskQuery.ts` and `dates.ts` are the logic
without a DOM (views, search, sorting, groups; reading dates); `taskRender.ts` draws a task;
`taskForm.ts` is the form of the detail pane and the popup; `tasksView.ts`, `taskList.ts` and
`tasksState.ts` the Tasks page; `noteTasks.ts` tasks inside notes; `notePicker.ts` chooses a note.

**`plugins/graph/frontend/`: the graph in Notes** (the Graph contributed plugin). `index.ts`
registers through public `p.notes.visualizations`; the host's `plugins/notes.ts` bridges that API to
layout, sidebar and history. It receives a main-view host and lifecycle/navigation callbacks,
without importing app store/editor objects. The host puts its section beside a note and shows
its header button while registered. The plugin adds the
command (Cmd/Ctrl+Shift+G) and Show in Graph for items. `model.ts` turns the plugin's `/data` into
what is shown (no DOM, unit-tested); `forceGraph.ts` draws it with force-graph; `notesGraph.ts` is the local graph
beside a note and the global graph in place of the editor. Both show a neighbourhood through
`buildView`'s `focus` and `depth`: the local graph around the open note (depth 1 or 2), the global
graph around the node it was opened for (`globalFocus`, depth 1, 2, 3 or 0 for everything, kept
with the other options in `localStorage` under `zc.graph.global`). Opening Graph while a note is
shown uses that note as the focus; while Graph remains open, choosing another note in the notes
list recentres it instead of replacing it with the editor. Unload disconnects observers, clears
timers, destroys both canvases, and ignores late data or canvas creation.

force-graph redraws its whole canvas on every animation frame while its loop runs, so an idle
graph left running keeps the page, the GPU process and the window server busy. `forceGraph.ts`
therefore runs the loop only while something can change on screen: the layout moving (new data,
for example a link added to the note, restarts it until `onEngineStop`), a zoom or pan animation
(`fit`, `focus`), a button or finger down, or a mouse over the canvas (hover highlights); then it
pauses it (`wake(ms)` / `sleep()`). force-graph calls `onEngineStop` from inside its frame, where a
pause would only cancel the frame already running, so the canvas settles in a timeout after it.
`zcGraph.local().awake()` and `.frames()` let the graph checklist check that an idle graph draws
nothing.

**`plugins/extended-markdown/frontend/figures/`: galleries and figures** (an extension of the Extended
Markdown contributed plugin, `plugins/extended-markdown`, with its own switch there). Its `index.ts`
installs the carousels' listeners (`galleryView.ts`) and sets the `figures` hook
(`hook.ts`) in `views/notes/hooks.ts`, which the notes code asks when it needs it: the renderer
adds `markdown.ts`'s rules (it rebuilds itself when a hook changes, `hooksVersion`), the live
preview asks `figuresOf` for numbers and labels, and the exports call `portable.ts` (Markdown)
and `exportStatic.ts` (HTML, PDF). `gallery.ts` reads a block and `figures.ts` finds and numbers
figures (no DOM, unit-tested). See [notes](notes.md#galleries).

**`ui/`: generic widgets.** `dialog.ts` (`openDialog`, `confirmDialog`, `promptDialog`),
`menu.ts` (`openMenu`, `closeMenu`, with keyboard navigation; an entry may show a colour `swatch`),
`colors.ts` (the palette of tags and notes folders), `toast.ts` (`toast`,
`toastError`, `progressToast`), `longpress.ts` (`installLongPress`: a long press sends
`zc:longpress` and then `contextmenu`, since a tablet has neither right-click nor hover).

**`viewer/`: the PDF viewer.** `viewer.ts` lays out the pages, draws those near the viewport and
zooms. `links.ts` makes links clickable with hover previews and Back/Forward, using the pure
helpers in `linkNav.ts`; it also saves the reading position with `lastRead.ts` (per PDF, by attachment
or notes-PDF number, in `localStorage` under `zc.viewer.lastRead`, the last 300 PDFs) and opens a PDF
without `?page=` there, unless the reader scrolls first. `notesBridge.ts` is Quote to note and Snapshot to note, and finds a
quote on the page with `locate.ts`. `selection.ts` paints the text selection itself, one even
band per line (the browser's own colour overlaps and gaps word by word over pdf.js's text spans),
and adds pdf.js's `endOfContent` block to each text layer. `annotations.ts` adds a layer per page, loads the records (of the attachment, or with `?npdf=` of a PDF kept in the notes folders: `ownerBase` in `model.ts`) and
picks up changes made elsewhere; `annotations/model.ts` holds the records, draws them, saves each
change and keeps undo and redo; `annotations/input.ts` is the drawing tools (boxes, ink, text
boxes, the eraser) and the controls of a selected annotation (its colours, Delete);
`annotations/colorMenu.ts` is choosing a colour (swatches, None, any other colour), in the toolbar
and for a selected annotation; `annotations/textMarks.ts` highlights and underlines selected text (also text selected with the Select tool, when Highlight or Underline is clicked, without changing the tool; highlights and underlines let the pointer through to the words, so a click finds them by their rects);
`annotations/pointer.ts` tells mouse, Pencil and finger apart; `annotations/prefs.ts` keeps each
tool's colours and size. `inTab.ts` and `jumpHistory.ts` are for a viewer inside one of the app's
tabs (see [the app window](desktop.md)).

`fileActions.ts` owns **Download** and **Print**: the toolbar buttons and Cmd/Ctrl+P (also
forwarded by the app shell when a PDF tab is active, so the app's page is never printed). Both use
the bytes pdf.js has loaded, so they work offline. Print loads the PDF into a hidden frame and prints
that frame; Safari and iOS cannot print a framed PDF, so there the PDF opens in a tab of its own.
The original file is printed, without the app's annotations. The item pane's attachment rows have
their own Download button (`downloadAttachment` in `views/itemlist/menus.ts`).

`search.ts` owns **Find in PDF**: the toolbar button, Cmd/Ctrl+F (also forwarded by the app shell
when a PDF tab is active), Enter/Shift+Enter, Cmd/Ctrl+G/Shift+G, previous/next with wrap, Escape,
match case and whole words. `searchModel.ts` extracts pages one at a time through pdf.js and caches
only their searchable text/offset index. Search reaches every page without rendering extra canvases
or searching the AI panel; changing the query or closing cancels outdated work. Results start near
the page being read. Counts show extraction progress and partial failures; pages without embedded
text contribute no results (there is no OCR).

The find controls float inside `.pdf-workspace`, leaving the PDF viewport's size and scroll
position unchanged on opening. The card stays in the PDF column beside thumbnails/docked AI;
container queries compact its controls in a narrow column. Match counts, scanning progress and
partial failures have separate places so the input and navigation do not move while indexing.
Case/word options use native, keyboard-accessible checkboxes styled as toggle chips. Themes,
touch targets and reduced-motion preferences use the existing design tokens and media rules.
If a match at the start of the first page cannot scroll below the card, the card moves to the
bottom of the PDF column to keep that match visible.

Matching preserves punctuation, collapses whitespace, ignores accents and expands Unicode ligatures;
phrases can cross text items and line breaks, and printed line-end/soft hyphens are ignored. UTF-16
offsets map back to pdf.js's `TextLayer.textDivs`. `viewer.ts` keeps the current `zcTextLayer` on its
page wrapper and emits `zc:textlayerrendered` only after that layer finishes and is still live.
Pointer-transparent overlays in `css/pdf-search.css` highlight live text without altering it;
they scale with the page, disappear on eviction/close and return on redraw. A page paints at most
1,000 background results plus its active result, while navigation/counts retain every match.

How the annotation tools behave:

The toolbar groups history, drawing tools and style controls into compact sections. Tool icons
share one stroke style and expose their selected state with `aria-pressed`. Colour and fill are
native buttons with current-colour chips (a slash means None); their hidden colour inputs retain
the existing value IDs. The swatch chooser takes keyboard focus and returns it on Escape/choice.
The size field is labelled in PDF points, with native arrow-key editing. `css/viewer-toolbar.css`
owns this presentation, including both themes, reduced motion and 40px-high tablet targets.
Style controls reserve their space on every device so choosing a tool does not move the buttons.
Equal side columns keep page navigation centred; at widths up to 1280 px, tools use a separate,
horizontally scrollable row. Reader buttons also scroll within their left column on phones.

- **Colours.** Each tool starts with the colour and size it was last used with on this device
  (`localStorage`, key `zc.toolStyle`), or else with its colour from Settings → PDF Viewer
  (`annotation_color_…`, read from `GET /api/settings` when the viewer opens and when its tab
  gets the focus again). A remembered colour is stored with the default it was chosen over, so
  a new default in Settings replaces it on every device. The toolbar's colours open
  `openColorMenu`; the inputs `#tool-color` and `#tool-fill` only hold the values.
- **Whole words.** A highlight or underline of text is widened to whole words
  (`snapToWords`, with `wordStart` / `wordEnd` from `annotations/lines.ts`) unless
  `annotation_snap_words` is off or Alt is held when the mouse button or the Pencil is lifted.
  Only the text of the runs where the selection starts and ends is looked at. On a touch screen
  the preview drawn while selecting is snapped the same way.
- **Pencil and finger.** The Pencil selects text by dragging over it; so does one finger until a
  Pencil has been used on that device (`annotations/pointer.ts`; the text's runs then take
  `touch-action: none`, so a drag started off the text, or with two fingers, still scrolls and
  zooms). Once a Pencil has been seen, fingers scroll and a long press plus the Highlight button
  marks a finger selection. The selection follows the nearest run of text (`textAt`), so a pen
  between lines, past the end of a line or in a margin keeps the line it is on rather than
  jumping through the text layer. The touch listeners that cancel Safari's scrolling under the
  Pencil are non-passive, so they are attached only while a tool other than Select is chosen:
  otherwise Safari would wait for the busy page script before every scroll.
- **One rect per line.** The text layer gives a box per run of text, and inline math, sub- and
  superscripts sit higher or lower than the words around them. `mergeLines`
  (`annotations/lines.ts`, unit-tested in `tests/js/annotationLines.test.mjs`) merges the boxes
  into one per line at the height most of the line's text has, so an underline does not break at
  every formula. Boxes level with each other but more than a line height apart (two columns)
  stay apart.
- **Boxes.** A box has a border colour (`color`, with `size` its width) and a fill colour
  (`fill`), and either may be left out, not both: no border is `size: 0`, no fill is
  `fill: null`. The fill is drawn like a highlight (`boxRect` in `annotations/model.ts`), so a
  filled box without a border highlights an area of the page. In the toolbar a part left out is
  marked with `data-none` on its colour (`#color-wrapper`, `#fill-wrapper`), which `border()` and
  `fill()` in `model.ts` read; `prefs.ts` remembers both, with the colour of each. A box's `text`
  is the words of the text layer inside it (`textIn`).
- **Changing an annotation.** Selecting an annotation (Select tool) shows a pill with colour
  swatches, a custom colour and Delete; a box has a row for its border and one for its fill,
  each with None. A new colour is one `change` (one undo step); the custom picker shows the
  colour while it is open and saves when it closes.

### Patterns for splitting a module

When a module grows a second responsibility it is split, and the parts need a way to share
state and call each other without import cycles. Three patterns are used:

- **A shared state object and `hooks`.** `views/notes/workspace.ts` exports `ws` (the open note,
  editor, listing, link data) and `hooks` (`openNote`, `doOpen`, `closeCurrent`, `setMode`,
  `openNotesGraph`) with do-nothing defaults. `notesView.ts` fills them with
  `Object.assign(hooks, …)`. The other parts import `workspace.ts`, never `notesView.ts`.
  `taskHooks` in the same file works the other way round: the tasks code
  (`plugins/tasks/frontend/noteTasks.ts`) fills it in, and the notes code calls it to draw and add tasks
  without importing the tasks code.
  `viewer/annotations/model.ts` does the same with `hooks.onSelect`, which
  `annotations/input.ts` sets to show its selection controls.
- **Dependency objects.** A module that needs a few things from its caller takes them as an
  argument: `attachCiteCards(container, deps: CiteCardDeps)` in `citeCard.ts`,
  `livePreview(cm, deps: PreviewDeps)` in `livePreview.ts`, `GraphHook.attach(ctx:
  NotesGraphContext)` (`views/notes/hooks.ts`). The module then does not import the notes view at all.
  `livePreview` also takes the CodeMirror library `cm` as an argument, because it is loaded
  lazily.
- **ES module live bindings.** `annotations/model.ts` exports `let` variables (`attId`,
  `selectedId`, `redoStack`) that only it reassigns; importers always see the current value. Code
  outside the module must not assign to them; it calls a function of the module instead.

## Ask AI

[The companion](companion.md) lets a model on the user's own computer answer questions with
Synapse's tools. The browser side is `frontend/src/ai/`, split by responsibility:

| Module | Role |
|---|---|
| `client.ts`, `status.ts` | The calls (`/api/ai/status`, `ask`, the long-polled job, `cancel`, the conversations) with plain `fetch` (the viewer shares this code and not `api.ts`); the cached "is a companion token set up" that decides whether the entry points show. |
| `panel.ts` | The orchestrator: header, the conversation or the history, asking, following a job, stopping, opening an earlier conversation (a running one is re-attached), the 409 help; closing hides it (below), and its resize grip and docked edge. |
| `layout.ts` | The arithmetic and the per-device memory of the layout, without the DOM (`tests/js/askLayout.test.mjs`): nearest corner, arrow-key moves, popup size clamping and resizing, dock width limits. |
| `messages.ts` | The thread: question bubble, answer, tool chips, the library changes the server recorded for the answer (`changesText`, under it), the phase text ("Sending…", "Waiting for <computer>…", "Thinking…"), usage line, copy button, the empty state; how untrusted text is drawn (below). |
| `composer.ts` | The text box, the context chips (added ones removable, offered ones dashed), the "@" button, the agent / model / effort pickers (icon buttons that open the app's menu; only what the companions advertise, "Default" first, the last choice remembered), Send / Stop as icon buttons. |
| `mentions.ts` | Citing in a question: `MentionData` (the library items and the notes, fetched on first use) and the keyboard-driven list over the text box. |
| `history.ts` | Earlier conversations: search, continue, inline rename, delete with an in-row confirmation, "not connected" and "answering…" marks. |
| `placement.ts`, `appHost.ts`, `launcher.ts` | Popup or docked, and the page's dock; `appHost.ts` is the app's host (one panel per window, its dock column, what is on screen, `window.zcAskAi`); `launcher.ts` the floating button, which can be moved. |
| `context.ts`, `prefs.ts` | Context as chips (`Attached`: the context, its label and icon), the suggestions per context; guarded `localStorage`. |

**Two placements, one element.** The panel starts as a small card that opens from the corner the floating button is in (a full
width bottom sheet on a narrow screen) and a header button moves it into the page's own column;
the same element is re-parented, so a conversation in progress is untouched. The choice is
remembered per device (`zc.ai.placement`). Where docking has no room (a window narrower than 1101
px in the app, 760 px in the viewer, the phone) the panel stays a popup and the header dock button
is hidden; the floating button is hidden only on the phone. The docked edge is a keyboard-operable
separator (arrows, Shift for bigger steps, Home and End). A
host supplies its `Dock` (`placement.ts`):

- **The app** (`appHost.ts`): one panel for the whole window, in the main document, so it stays
  open across the library, notes, Tasks, pages and PDF tabs. Docked, it is a full-height column on
  the right (`body > .ai-panel[data-placement=dock]`, `--ai-dock-w`, 360 px): `body.ai-docked`
  gets that much right padding and `#tab-views` that much right offset, so every view and PDF tab
  makes room for it (no overlay). The notes' details panel is untouched.
- **The viewer in a browser tab of its own** (`viewer/notesBridge.ts`): the panel is a flex child of
  `#main-content` next to `#pdf-container`. A viewer in an app tab has no panel of its own: it adds
  to the app's through `window.parent.zcAskAi`.

`css/ai.css` is loaded by both pages and styles its own controls from the tokens, because the viewer
has no `components.css`.

**Layout the user can change** (each remembered per device in `localStorage`, guarded, `layout.ts`):

- **Closing hides.** The close button and Esc hide the panel (`hide()` in `panel.ts`); nothing is
  torn down, so the text being typed and its caret, the chips, the conversation, the scroll position
  (kept by hand, a hidden element forgets it) and an answer on its way are all still there when the
  button is pressed again, and the answer keeps streaming. The draft, caret, chips and the open
  conversation are also kept across a reload (`zc.ai.session`, written a moment after each change
  and on `pagehide`); the first open after a load puts them back and re-opens that conversation
  from the server if it still exists. A new conversation is always an explicit act.
- **The button moves** (`launcher.ts`). Pointer events cover mouse, pen and touch; a press that
  moves less than 6 px is still a click. On release it slides (`prefers-reduced-motion`: jumps) into
  the nearest of the four corners (`nearestCorner`), whose place comes from CSS (`.ai-fab[data-corner]`:
  an 18 px gap, the toolbar and status bar, the phone's safe-area insets), so it stays there when the window
  is resized. The arrow keys move it between corners while it has the focus (announced in a
  live region). The corner is `zc.ai.fab`.
- **The popup opens from that corner** (`data-corner` on the panel, `css/ai.css`) and grows toward the
  middle; a grip at the corner that faces the middle resizes it (touch too), with a minimum of 300 × 320
  and the window as the maximum, remembered as `zc.ai.popupSize` and re-clamped when the window
  changes. On a narrow screen the popup is a bottom sheet and has no grip.
- **The docked column's width** is dragged from its inner edge (`.ai-edge`, a focusable separator:
  the arrow keys change it by 16 px, 48 with Shift; a double-click resets it to 360 px), between
  280 px and the smaller of 640 px and 60 % of the window, as `--ai-dock-w` on the document (which
  `body.ai-docked`, `#tab-views` and the viewer's `#main-content` already use); `zc.ai.dockWidth`.
  A `Dock` may say `side: 'left'` and the edge follows.

**Entry points** appear only when `GET /api/ai/status` says `configured` (`ai/status.ts`, cached
60 s, refreshed when the button mounts and after a companion token is made or removed): the floating
round button in the lower right corner (`launcher.ts`, `.ai-fab`; hidden while the panel is open),
the palette commands "Ask AI" and "Ask AI About This Note or the Selection" (`views/notes/aiAsk.ts`),
and "Ask AI" in the PDF's text-selection toolbar (`viewer/notesBridge.ts`; adds the quote, cleaned by
`cleanQuote`, with its page and attachment). The viewer in a browser tab of its own has its own
floating button. Phone entry points are not built yet.

**Context.** A question goes with a list of contexts (at most 8, `MAX_ATTACHED`): notes, papers and
passages, shown as chips above the text box and removable there. They go with the next question,
the first or a follow-up, and then show above that question in the thread (stored with it, so an
earlier conversation shows them too); adding one never starts a new conversation. After the added
chips come dashed *offered* chips for what is on screen, which add it with one click without taking
the focus or the selection from where it is: in a note the note and the words selected (editor or
read view, `noteHere`); in a PDF tab the paper at the page in view and the words selected
(`window.zcViewerHere` of the tab's frame, `activePdfWindow`); in the library up to three selected
papers. The host asks its sources in that order (`addHereSource` in `main.ts`) and the panel asks
again when `zc-ai-here` fires (a tab shown, a note, workspace or library selection change, a PDF
page or selection change, which the viewer sends to the app window), on `selectionchange` and when
the pointer enters the panel.

**The question box.** One row of controls that never wraps: the "@" button, the pickers, and Send
(an arrow icon; Stop is a square icon in its place) at the right with a fixed width. A picker is a
compact button: the agent shows an icon and the provider's name, the model an icon and its label,
the effort a small level glyph (bars lit up to the level; dim for "Default"). Each opens `openMenu`
(`ui/menu.ts`) under it with the allowed values, "Default" first, the current one checked and
focused so the arrows work at once; Escape closes the menu and not the panel. When the labels are
long the pickers shrink and truncate (the model's first, the agent's name last); the tooltip and
`aria-label` carry the full value. The agent picker shows when more than one agent is connected and
is `aria-disabled` inside a conversation (the tooltip says why: the provider of a conversation
cannot change). `css/menu.css` (split from `components.css`) is linked by `viewer.html` too, so the
same menus work there.

**Citing papers and notes.** Typing `[@` lists library items and `[[` lists notes, ranked, labelled
and inserted as in the note editor (`completionContext`, `searchItems`, `noteChoices`,
`searchNotes` of `views/notes/library.ts`; a bare `@` is not offered, it is an address or a
handle). The text box is a plain textarea, so `mentions.ts` draws a small list over the box (arrows
move, Enter or Tab inserts `[@key]` / `[[note]]` and does not send, Escape closes only the list,
mouse and touch pick a row; `role="listbox"` with `aria-activedescendant`). The "@" button inserts
`[@` at the caret and opens it. The data is the editor's: `GET /api/notes/cite_index` (loaded when
the panel opens, it also draws citations in answers) and `GET /api/notes` (loaded when a `[[` list,
a `[[link]]` in a message or a click on one first needs it), through plain `fetch`, so the PDF viewer,
standalone or in an app tab, has the same lists without the app's stores. The question goes to
`POST /api/ai/ask` as typed; the server resolves the mentions for the model.

**Working state.** The question and "Sending…" appear the moment Send is pressed; the phase then
follows the job (`queued` → "Waiting for <computer>…", `started` / `running` → "Thinking…", tool
chips, streamed text). A conversation's total usage is behind the header's chart button.

**The answer is untrusted.** Deltas are appended to the turn's text and drawn at most every 120 ms.
Drawing uses `createRenderer` of the notes (markdown-it with `html: false`, so tags are escaped
text; KaTeX with `trust: false`), which gives `[@key, p. N]` citations, `[[note]]` links and math. The sent question goes through the
same path (`renderInline`, then the same filter), so `[@key, p. 2]` is a citation chip and
`[[note]]` a link there too. A `[[link]]` opens the note through the host (`openNote`: the app sets
`#note=<path>`, which `main.ts` reads; the viewer sets it on the page around an app tab, or opens a
new window when it is standalone). The HTML is built
in an inert `<template>` (images there are not fetched), and images whose resolved address
(`new URL`, so `../` is applied) is not the app's own `/api/notes/` are replaced by their alt text
(a remote image would send the conversation to another host); links get `rel="noopener noreferrer"`
and `target="_blank"` (markdown-it already refuses `javascript:` addresses); Mermaid blocks stay
source text. Until markdown-it has loaded the text is set with `textContent`. Strings from the
companion or server (computer names, labels, model ids, titles, tool names) are only set as text.
A citation click uses the panel's own copy of the cite index (`/api/notes/cite_index`).
`tests/e2e/companion_checklist.py` covers all of this, including a hostile answer and the network
requests it would cause.

## Styling

`frontend/css/` is plain CSS, loaded by `index.html` in this order:

| File | Holds |
|---|---|
| `tokens.css` | The design tokens as CSS variables: colours, spacing, radii, shadows, fonts and sizes. |
| `base.css` | Reset and base elements. |
| `components.css` | Buttons, inputs, dialogs, toasts, empty states, chips. |
| `menu.css` | The menus (`ui/menu.ts`); also linked by `viewer.html`. |
| `layout.css` | The shell: the tab bar, toolbar, sidebar, panes, resizers, status bar, narrow screens. |
| `items.css`, `itempane.css` | The items table; the item pane and the metadata review. |
| `ai.css` | The Ask AI panel; also linked by `viewer.html`. |
| `settings.css`, `notes.css`, `tasks.css`, `graph.css` | Settings, the notes workspace, tasks (the Tasks page, the task form and popups, task lines in notes), the graph. |
| `export.css` | Not loaded by the app: the page and print rules of an exported note, added after `tokens.css`, `notes.css` and `tasks.css` (`views/notes/exportNote.ts`). |

**Themes.** Every colour is a variable in `tokens.css`. Light is the default; dark applies under
`@media (prefers-color-scheme: dark)` unless `<html data-theme="light">`, and always with
`data-theme="dark"`. `applyAppearance` in `settingsView.ts` sets `data-theme` from the setting,
caches it as `zc.themeHint` for the next first paint, sets `data-density` and the base font size
`--fs`. Use the variables (`var(--text)`, `var(--bg-elev)`, `var(--border)` …) rather than
fixed colours, and both themes work. The notes editor takes its colours from them too.

**Density.** `:root[data-density="compact"]` lowers `--row-h`, the item list's row height.

**Touch.** `@media (pointer: coarse)` rules give bigger targets and turn off the long-press
callout on the app's own controls (`layout.css`, `notes.css`). `@media (hover: none)` rules show
tools that otherwise appear on hover (`itempane.css`, `notes.css`). On tablets and desktop,
the item-pane divider uses pointer capture for finger, Pencil and mouse drags; its saved width
is restored on startup. Phone item details occupy the full view and have no resize divider.

**Icons.** `icons.ts` keeps each icon as SVG path data on a 16 px grid, drawn with
`currentColor`, so it takes the colour of the text around it. `icon('search')` returns the
markup; an unknown name falls back to `doc`. To add one, add its paths to `P`.

## Recipes

[Adding a feature](adding-a-feature.md) walks through a whole feature, backend included.

### Adding an API call

1. Describe the answer in `src/types.ts`.
2. Add a typed call to `api` in `src/api.ts`, built on `request<T>`. Use `qs()` for query
   strings and `FormData` for files.
3. If the call changes the item list, wrap it in an action in `actions.ts`: call `api`, update
   `state`, `emit('item-updated', id)` for one item or `emit('items')` for the list, and catch
   errors with `toastError`.
4. Run `npm run check`.

`ui/pending.ts` owns short-lived, persistent status notices for browser prompts and server work.
`withPendingStatus(message, action)` clears its spinner notice in `finally`, including rejection or
cancellation. Longer jobs use `pendingStatus` and update its text as the server restarts; each
caller must close its own notice. These reuse toast/spinner styles without adding notification history.

### Adding a view or dialog

1. A dialog gets its own module in `src/views/` that exports one `open…` function built on
   `openDialog` from `ui/dialog.ts`; menus use `openMenu` from `ui/menu.ts`.
2. A view that stays on screen exports an `init…` function, called once from `boot()` in
   `main.ts`. It subscribes with `on(...)` to the events it needs and repaints from `state`.
3. If something elsewhere must open it and cannot import it without a cycle, add an event that
   `main.ts` handles, and add it to the table above.
4. Put its styles in the CSS file of its area, using the variables in `tokens.css`, and add
   icons to `icons.ts`.
5. If it is large, split it with one of the patterns above, and add it to the module map here and
   in [architecture](architecture.md#modules).
6. Cover what you can with a JavaScript unit test (keep the logic in a DOM-free module) and the
   rest with a browser checklist. See [testing](testing.md).

The Tasks contributed plugin (`plugins/tasks/frontend/index.ts`) registers through public `p.tasks.register`; `plugins/taskHost.ts` bridges its page to
`tasksPage.ts` and its note integration to internal hooks. On unload it removes its DOM, listeners, popups and
renderers and invalidates pending loads. Plugin startup completes before task deep links open;
plugin changes are applied before the change feed dispatches task or note refreshes.

Plugin settings use `ui/stringList.ts` for free-form `multi` settings: editable rows, Add/Remove
controls, Enter to add a row, and array saves preserving commas inside entries. Option-backed
`multi` settings retain checkboxes. Saves are serialized per plugin to preserve edit order.
`ui/sourceBadges.ts` renders shared paper badges and compact sidebar/day indicators with
multiple badges per entry.
