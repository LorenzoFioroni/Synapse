# Testing

Synapse has three kinds of tests:

| Kind | Where | Runs |
|---|---|---|
| Python unit and API tests | `tests/`, `tests/notes/` | `python -m pytest -q`, in CI |
| JavaScript unit tests | `tests/js/*.test.mjs` | by pytest with Node.js, in CI |
| Browser checklists | `tests/e2e/*_checklist.py` | by hand, with Playwright |

The first two are fast and need no network and no browser. The checklists drive the real app in
Chromium and cover what only a page can show: drawing, dragging, touch, several tabs.

For one-time setup, targeted development checks and final verification, see the
[development workflow](development.md). `python tools/check.py` runs the installed local checks
without reinstalling dependencies; this page describes individual tests and tools.

## pytest

`pyproject.toml` sets `testpaths = ["tests"]` and keeps pytest out of `tests/e2e`, `frontend`,
`tools` and `.venv` (`norecursedirs`). The checklists are scripts, not pytest tests.

| Folder | Holds |
|---|---|
| `tests/` | One module per area, `test_<area>.py`. |
| `tests/notes/` | The notes tests. `tests/notes/fixtures/` has Markdown notes with a hand-written `.json` of what the parser must find in each. |
| `tests/fixtures/` | `equations.pdf` (built from `equations.tex` beside it) and `legacy_annotations.json` (annotations saved by the old viewer). |
| `tests/js/` | The JavaScript tests, and `scan_dump.mjs`, a helper for the scanner parity test. |
| `tests/e2e/` | The browser checklists, `_guard.py`, `run.py`, and `fixtures/` (`article.html`, `twocolumn.pdf` and its `.tex`, `tall.png`, `wide.png`). Some unit tests use these fixtures too. |

### Fixtures and helpers (`tests/conftest.py`)

- `_local_network` (autouse) supplies a fixed Bonjour name and no LAN addresses. Device and
  access-control tests must not resolve the runner's real hostname; tests of a particular LAN
  address override this fixture's stand-ins with `monkeypatch`.
- `_stop_plugin_hosts` (autouse) stops every plugin host constructed during a test, including
  hosts made by module-specific fixtures. This closes log handlers and stops workers/providers
  before the next test, rather than accumulating open files and threads across the suite. It
  also closes persistent authentication-table connections created during the test.
- `app` builds a fresh app on a throw-away data folder:
  `create_app(Config.from_env(tmp_path / "data"), start_indexer=False)`. It turns off background
  reference fetching and automatic PDF finding (`references_auto`, `add_fetch_references`,
  `add_find_pdf`), because that work would outlive the test. A test that needs it turns the
  setting on itself.
- `client` is `app.test_client()`; `svc` is the `Services` object (`app.extensions["synapse"]`),
  for reaching components directly.
- `_no_arxiv_spacing` (autouse) sets `backend.online.http.ARXIV_SPACING` to 0, so tests do not
  wait between faked arXiv requests.
- `make_pdf(path, text)` writes a tiny one-page PDF containing `text`, with no dependencies. It is
  a plain function: `from tests.conftest import make_pdf`.
- `built_frontend` (session scope) makes sure `frontend/js` is built, by calling `ensure_built`
  from `backend/frontend.py`, and returns its path. It skips the test when Node.js is missing or
  the frontend cannot be built.

`conftest.py` puts the repository root on `sys.path`, so tests import `backend` and `tests` as
packages. Tests never use the network: they replace `requests.get` in the module under test with
`monkeypatch` (`test_pdf_finder.py`, `test_metadata.py`, `test_references.py`), or fake DNS as
well (`test_remote_pdf.py`).

### Test modules by area

| Area | Modules |
|---|---|
| Library | `test_api.py` (create, edit, trash, settings, import and export, attachments, schema), `test_list_payload.py` (lean lists, items by id), `test_organize.py` (folders, tags, smart folders, their migrations), `test_citekeys.py`, `test_search.py` (query syntax, accents, filters, notes in search), `test_identifiers.py` (DOI and arXiv ids), `test_annotations.py` (annotation records, conversion of old ones) |
| Formats | `test_formats.py`: BibTeX, RIS, EndNote and CSL-JSON round trips |
| Online and references | `test_metadata.py` (lookups), `test_pdf_finder.py` (Find Available PDF through the plugins' PDF sources, the Publisher PDFs and Open-Access PDFs plugins, article pages followed to their PDF), `test_remote_pdf.py` (PDFs behind a web link: public addresses only, PDFs only, size cap), `test_references.py` (reference lists), `test_graph.py` (the Graph plugin's data) |
| Notes | `tests/notes/`: `test_vault.py` (safe paths, save conflicts, trash, move), `test_index.py`, `test_parser.py` (golden tests on the fixtures, linear-time heading and citation patterns), `test_frontmatter.py`, `test_gallery.py` (gallery blocks for the MCP tools), `test_rewrite.py`, `test_rekey.py`, `test_relink.py`, `test_attachments.py`, `test_api_notes.py`, `test_scanner_parity.py` |
| Access and sync | `test_guard.py` (other websites and extensions refused), `test_devices.py` (pairing, who manages devices, `--debug` refused on the network), `test_passkeys.py` (passkey sign-in and confirmations), `test_public_url.py` (behind a tunnel: `--public-url`, proxy headers, `--pairing-link`), `test_container.py` (`--container` in Docker, the tunnel's container, local services), `test_updates.py` and `test_updater.py` (Settings → Updates and the updater container), `test_changes.py` (change feed), `test_connector.py` (browser extension API), `test_backup.py`, `test_remote_backup.py` (masked configuration, authorization state, durable uploads, retention and recovery; a real rclone transfer test also runs when rclone is on PATH) |
| MCP | `test_mcp.py`: the protocol and every tool, in-process and over stdio |
| Companion | `test_companion_hub.py` (hand-out, events, cancellation, expiry, bounds, instance isolation, with a fake clock), `test_companion_store.py` (the conversation store: both sides of a conversation, bounds, restart, search, rename and delete), `test_companion_api.py` (the endpoints, conversations and their endpoints, model and effort validation, backups of `ai.db`,, the token scopes and origins in the guard for `/api/companion`, `/mcp` and the connector, the question built from a note or paper, the extension zip), `test_companion_cli.py` (the `synapse_companion` package against a live test server and fake `claude` / `codex` executables: the restricted command line, the per-question token in place of the companion's, nothing secret in argv, resuming, aborting on an unexpected tool, cancelling, the extension folder and zip safety, redirects), `test_companion_app.py` (settings, the native messaging host, browser registration, the window's API and tickets, the tray icon's process (with a stand-in for Qt), start at login, the `.pyz` and its update). Tests never run the real AI tools. |
| Plugins | `tests/plugins/`: `test_manifest.py` (manifests and settings values), `test_host.py` (turning on and off, routes, events, settings, tools for Claude and `/mcp`, the MCP server following `plugins.json`, failures, safe mode, reloading code), `test_storage.py` (JSON and SQLite stores, migrations, plugin data in backups and restores). `test_fields.py` (per-item fields: keys, types, filters, the list, the item pane, the refresher, outside papers, Claude, the change feed, backups), `test_http.py` (`plugin.http` against a local server), `test_jobs.py` (cron rules, schedules, the job queue and runner), `test_tooling.py` (background work in the app and the MCP server, Python packages with a stand-in for pip, TypeScript builds, the scaffold, dev plugins), `test_outside.py` (papers outside the library: records, plugins' lists in the item list, adding, `plugin.services` and `plugin.actions`, how papers connect to the library, arXiv's HTML references, the Suggested Reading example), `test_citation_counts.py` (the bundled Citation Counts plugin against faked OpenAlex and Semantic Scholar answers, the services' keys in `plugin.http`, a refresher's `LATER`), `test_arxiv_today.py` (the bundled arXiv Today plugin with a faked RSS feed and reference lists: the listing, scoring, its lists, dismissing, the news, Claude's tool, forgetting old days, the RSS parser). `conftest.py` leaves the plugins in `plugins/` out of every other test, so each sees only what it installs; the `bundled` fixture brings them back. The `example` fixture installs `docs/examples/recently-added`; `make_plugin` writes small ones. |
| Frontend | `test_frontend_build.py` (`needs_build` and `ensure_built`), `test_frontend_js.py` (runs the JavaScript tests) |
| Architecture | `test_layers.py`, `test_offline.py`, `test_branding.py` (below) |

`tests/notes/test_scanner_parity.py` deserves a note. `frontend/src/views/notes/mdscan.ts` is a
port of the backend's note parser, used only for display. The test runs `tests/js/scan_dump.mjs`
(the built `mdscan.js`) and the Python parser on every fixture and on random documents, and
requires the same results, so the two cannot drift apart. It needs Node.js.

### Architectural tests

These check rules of the code base rather than behaviour:

- **`test_layers.py`** parses every module in `backend/` and fails on an import against the
  layers in [architecture](architecture.md#layers). `ALLOWED` lists what each package may import;
  `test_every_unit_is_listed` fails when a new package is missing from it. Change `ALLOWED` and
  the diagram in `architecture.md` together. `test_plugins_use_only_the_plugin_api` checks that the
  plugins in `plugins/` and `docs/examples/` import from Synapse only `backend.plugins`.
- **`test_offline.py`** scans the frontend's own `.html`, `.css`, `.ts` and `.js` files (and the
  vendored `.html` and `.css`) for anything that *loads* from the web: a remote `src` or `href`,
  `url(https://…)`, `@import`, a remote `import`, `importScripts` or worker. Links the user clicks
  are fine. `test_the_check_catches_remote_loads` makes sure the patterns still match. A library
  must be vendored under `frontend/vendor/` instead.
- **`test_branding.py`** keeps one name and one icon: no old name in user-facing files, the page
  title, the extension's name and ping, the data folder variable (`SYNAPSE_DATA_DIR`, with the old
  name still accepted), and valid icon files at the right sizes.

`tests/plugins/test_connection_lifetimes.py` retains SQLite connection objects while exercising
field storage and job queues, and verifies that successful operations close them and failed
transactions both roll back and close. Holding the objects prevents garbage collection from
masking a leaked handle.

### CI limits and diagnostics

CI limits lock verification to five minutes and each test job to twenty minutes, and cancels
obsolete runs of the same workflow/ref. Pytest reports its twenty slowest tests and dumps thread
stacks when a test takes more than sixty seconds, so a stall is visible before the job times out.
Coverage runs on every OS/Python matrix entry, including macOS with Python 3.13.
The desktop CLI test replaces window launching in-process; `BROWSER=true` alone does not stop
Chromium's native app-window launcher on macOS.

## JavaScript unit tests

`tests/js/*.test.mjs` test the frontend logic that needs no page: they use Node's built-in runner
(`node:test`) and `node:assert/strict`, and import the *built* modules from `frontend/js/`.

| Test | Covers |
|---|---|
| `citeTarget.test.mjs` | `views/notes/citeTarget.js` and `viewer/locate.js`: where a citation points in a PDF, finding a quote |
| `diff.test.mjs` | `views/notes/diff.js` |
| `embed.test.mjs` | `views/notes/embed.js` and `linkData.js`: what an embedded note shows, with its own link data |
| `equations.test.mjs` | `equations.js`, `mathClick.js`, `mathFit.js` (padding-aware fitting, minimum-scale scrolling, unnumbered formulas that fit, batches), `macros.js` and math in `render.js` |
| `figures.test.mjs` | `plugins/extended-markdown/frontend/figures/figures.js`: which images are figures, numbering, labels; figures in `render.js` and the Markdown export |
| `crossref.test.mjs` | `views/notes/crossref.js`: `\ref`, `\eqref`, `\cref`, `\Cref`: kinds, plurals, ranges, unknown names |
| `gallery.test.mjs` | `plugins/extended-markdown/frontend/figures/gallery.js`: reading gallery blocks, the figure caption, Markdown export; galleries in `render.js`, with the `figures` hook set and without it |
| `extract.test.mjs` | `extractCitation` in `browser_extension/extract.js`, with a faked `document` and `location` |
| `graph.test.mjs` | `plugins/graph/frontend/model.ts` (compiled by the test harness) |
| `library.test.mjs` | `views/notes/library.js`: autocomplete ranking |
| `linkNav.test.mjs` | `viewer/linkNav.js`: link targets and previews in the PDF viewer |
| `lookupJob.test.mjs` | `LookupJob` in `views/metadataReview.js` |
| `noteSession.test.mjs` | `views/notes/noteSession.js`: saving, conflicts, drafts |
| `render.test.mjs` | `views/notes/render.js` |
| `writing.test.mjs` | Formatting/Undo, generated dollar/backtick pairs, literal math/code, multiple selections and safe underline rendering |
| `store.test.mjs` | `sortedItems` in `store.js`, `hitBadge` in `util.js` |
| `extend.test.mjs` | `extend.js`: the registries of the extension points, parsing, matching and showing keys, which keys a plugin may take, the command palette's ranking |
| `tabs.test.mjs` | `tabs/model.js`: the app's tabs (opening, reuse, closing and where it goes, reopening, order, saving and restoring; note tabs: the preview tab, keeping, renamed and deleted notes, what a dragged tab may be); `viewer/jumpHistory.js`; `windows.js`: the address of a new window |

`embed.test.mjs`, `equations.test.mjs`, `figures.test.mjs`, `gallery.test.mjs` and `render.test.mjs` load the real markdown-it and KaTeX from
`frontend/vendor/md/md.js`.

**How pytest runs them.** `tests/test_frontend_js.py` has one test, `test_js_units`. It takes the
`built_frontend` fixture (which builds `frontend/js` from `frontend/src` when it is out of date),
then runs `node --test` on all the files at once and fails with the end of Node's output. Without
Node.js the test is skipped. To run them alone:

```bash
(cd frontend && npm run build)
node --test tests/js/*.test.mjs
```

## Browser checklists

Each `tests/e2e/<name>_checklist.py` is a script that starts its own server on a fixed port with a
throw-away data folder (`tempfile.mkdtemp`), so your library is never touched. It drives Chromium
or the supported WebKit subset with Playwright and prints `PASS` or `FAIL` for each check, then `n/m checks passed`. It exits
with status 1 when a check failed.

**Requirements.** `pip install -r tools/requirements-e2e.txt` and, once, `python -m playwright install chromium webkit`. The
checklists also use `requests` (in `requirements.txt`). They run the built frontend; a checklist
that starts the app through `server.py` builds it, but some start `create_app` in a small script
of their own (to fake online services, for example), so build first
(`cd frontend && npm run build`).

**Running.**

```bash
python tests/e2e/notes_checklist.py                 # one checklist
SHOTS=/tmp/shots python tests/e2e/graph_checklist.py   # and save screenshots
python tests/e2e/run.py                             # all, one after another, with a summary
python tests/e2e/run.py notes render --retries 1    # some, retrying a failed one once
```

`SHOTS` names a folder for screenshots; the checklists that take them say so in their docstring.
`run.py` runs the checklists one at a time (`--list` prints their names), shows the last lines of
a failed one, and exits with status 1 if any failed. Each checklist must print a final
`n/m passed` (or `n/m checks passed`) summary and exit with status 0 only when every check
passes. The runner rejects a missing summary, unequal counts or any nonzero exit status.
`task_indexes` reports four checks: the existing note index, notes created by another client,
notes created in this window, and page errors. Run it with `python tests/e2e/run.py task_indexes`;
a healthy run reports `4/4` and `1/1 checklists passed`. Fatal setup or browser errors still
exit nonzero even if they prevent the summary from being printed.

**`_guard.py`.** Every checklist calls `guard(PORT)` before it starts its server. It refuses to
run when the port is already in use, since a server already listening there would be someone
else's data folder. From then on it tracks every process started through `subprocess.Popen` and
kills those still running when the script exits, so a checklist that stops on an error leaves no
server behind.

**The extension checklist** loads `browser_extension/` unpacked with
`launch_persistent_context(..., channel="chromium")`. Extensions need the full Chromium in its new
headless mode; the default headless shell cannot load them.

**Browser CI.** `.github/workflows/browser-checks.yml` runs at 02:23 UTC nightly, by manual
workflow dispatch (both engines or one), and for PRs that change browser infrastructure.
Chromium discovers every checklist. WebKit runs `notes`, `notes_pdfs`, `portable_touch`, `passkey_ui` and
`offline_mobile`, which checks its Android phone on Chromium and its iPad on WebKit (both when run on its own).
The portable touch checklist uses real taps on iPad/iPhone profiles, PDF display, note editing
and Settings. `passkey_ui` uses explicit credential/service stubs for feature detection,
cancellation and service errors; it does not claim a native OS passkey ceremony. Full raw
multi-finger/pen gestures and registration/sign-in/administrative confirmation remain in
Chromium's CDP-backed `touch`, `touch_app` and `passkeys` checklists. Native Safari/iPad hardware
and OS authenticator integration remain manual checks.

```bash
python tests/e2e/run.py --browser webkit
python tests/e2e/run.py --browser chromium --output-dir browser-results
```

An unsupported WebKit checklist is rejected before execution, rather than silently running
Chromium. CI runs without retries and with independent engine jobs. Each job has a 60-minute
limit, installs the pinned Playwright package and matching browser/system dependencies, and
uploads every attempt's full log and available screenshots for seven days even after failure.
The runner writes `summary.md` for the GitHub job summary. The remote-PDF fixture fakes the
HTTP send boundary while retaining shared DNS/public-address validation, and reports server
startup errors instead of hiding them behind a connection timeout. A timed-out checklist is terminated
with its test-server process group on POSIX so subsequent checklists cannot hit stale data.

**Performance budgets.** Local `list_perf` limits remain 1 s to show 10,000 items and 16 ms per
arrow-key step. CI uses explicit budgets of 3 s and 50 ms through
`SYNAPSE_E2E_LIST_READY_SECONDS` and `SYNAPSE_E2E_LIST_STEP_MS`. The fixture size, virtualization,
payload-size and no-reload assertions remain unchanged. Both budgets must be positive. An
exceeded budget fails the checklist; CI does not hide it with a retry.

Browser setup follows [Playwright’s CI instructions](https://playwright.dev/python/docs/ci-intro).
Its [touchscreen API](https://playwright.dev/python/docs/api/class-touchscreen) supports taps;
CDP-specific gesture/authenticator scenarios stay on Chromium.

| Checklist | Port | Covers |
|---|---|---|
| `adding` | 8771 | Retrieve Metadata in bulk (side by side, review, background) and Settings → Adding Items, with slow fake lookups |
| `annotations` | 8777 | Each annotation kind saved on its own, redrawn after reload and zoom; eraser, Delete, undo and redo; two PDFs and two tabs; old annotations converted; toolbar tool states, a tool (or H) applied to a Select selection, words under a highlight selectable, each tool selecting its own kind, visible colour chips and keyboard colour chooser/focus return |
| `assist` | 8793 | Autocompletion: nothing asked without Ollama or the model, Settings lifecycle, ghost text keys and exclusions; bounded Live/Source insertions and long-note definition context through the provider bridge, with acceptance and undo (a stand-in for Ollama, `tests/fake_ollama.py`; LocalAI's API is covered by `tests/plugins/test_autocompletion_localai.py` with `tests/fake_localai.py`) |
| `attachments` | 8772 | Note attachments: the attachment trash, the Attachments dialog, retention, deletion dates |
| `backups` | 8775 | Settings → Backups: backup at start, Back Up Now, changing the folder, Restore |
| `remote_backups` | 8814 | Remote connection setup, secret masking, existing-set recovery, cloud authorization popup, draft preservation, FTP/FTPS security with imported obscured passwords, and trusted certificate upload/replacement/removal (provider calls explicitly stubbed) |
| `branding` | 8776 | The toolbar icon in light and dark theme, the tab title, the favicons |
| `changes` | 8784 | Computer and iPad each see the other's changes (items, notes, annotations) without a reload; typing is not interrupted |
| `citation_spot` | 8791 | A quote's or snapshot's citation opens the PDF at the exact spot and flashes it |
| `claude_edits` | 8785 | An edit by the real MCP server appears in the open note; Undo, Show changes, the note's history listing each AI edit and restoring a version (recorded as a restore) |
| `devices` | 8781 | Pairing under `--lan`: the unpaired page, the QR code, pairing, renaming and removing a device |
| `equations` | 8786 | Editing notes with equations |
| `csp` | 8817 | Real browser enforcement of script/worker/object/base restrictions, local theme/modules/math/Mermaid and WebAssembly support; probes run as page scripts rather than DevTools eval |
| `editor_stability` | 8797 | Plain-text typing and autosave in a rich note: frame-by-frame scroll/cursor stability, retained gallery DOM, citation refreshes and callout emphasis |
| `writing` | 8841 | Live/Source formatting keys and delimiter pairing; native mouse-drag reflow across wrapped math/code at three widths; nested callouts with tables, source editing and underline rendering |
| `export` | 8792 | Exporting a note: a self-contained HTML page that works offline, portable Markdown, PDF through the print dialog, LaTeX ZIP projects with optional linked notes and a remembered gallery layout |
| `extension` | 8789, 8790 | The browser extension: options page connects, the popup reads an article's citation tags and saves it with a tag |
| `find_pdfs` | 8851, 8852 | The extension's Find Missing PDFs against a fake publisher: browser checks, redirects, readers, PDF links, login pages and wrong papers; new-item and manual single/batch handoffs, mixed arXiv batches, existing-PDF skips, server fallback, and phone-to-desktop live requests without offline replay; the APS and science.org link rules |
| `gallery` | 8794 | Figure numbers and `\cref` (read mode, live preview, exports); galleries: the carousel in read mode and the live preview, editing its source, autocomplete in captions, exported as one figure with panels (HTML, PDF, Markdown); galleries switched off and on in Extended Markdown's settings, then the whole plugin off and on, in the open note |
| `graph` | 8787 | Local and global graph in Notes, Show in Graph, Cmd/Ctrl+Shift+G, Back/Forward |
| `lazy_viewer` | 8778 | A 300-page PDF: pages drawn only near the viewport, fast jumps and zoom, annotations on far pages |
| `offline` | 8872 | Offline use is off by default; Settings → Offline Use saves the app and library but no PDF; Make Available Offline / Remove Offline Copy for one PDF, which opening it online does not do; offline the app opens after every window was closed, unsaved papers are marked and explain themselves, an annotation made offline reaches the server later, and turning it off deletes the saved copy |
| `offline_library` | 8878, 8879 | Offline behind a stand-in for Cloudflare Tunnel (a proxy answering 502/530/401): the app opens from its saved copy while the tunnel answers 502; API keys, AI conversations and searches are not saved; papers edited, tagged and trashed offline show in every view, folder, smart folder and search, and go in once Synapse answers (a field changed on both sides asks); a note open when the connection dropped saves locally and the notes search finds it; a refused annotation change waits in Settings with Retry/Discard; a saved PDF answers byte ranges offline; a folder's PDFs kept from its menu; waiting changes survive the switch leaving localStorage; a signed-out device loses its saved library but keeps and later sends its changes |
| `offline_notes` | 8873 | Kept notes open and save offline, a note created offline, offline versions merged into Synapse's and recorded in the note's history, an overlapping change asks and Fix by hand writes Git's conflict markers |
| `offline_places` | 8875 | Offline on the desktop: a kept note renamed, moved to a folder and deleted, edited after the rename; a task made from inside the note; tasks moved (Tab) and deleted; all kept across a reload, then made in Synapse in order (a note changed in Synapse meanwhile is not deleted) |
| `offline_folders` | 8877 | Offline changes of place: a folder created and coloured, a kept folder renamed (its note edited after), a folder moved into another and two deleted, a PDF added to the notes (opened, renamed), others renamed, moved and deleted; all kept across a reload, then made in Synapse in order (a note changed in Synapse meanwhile stays, with its folder) |
| `offline_mobile` | 8876 | Offline use on an Android phone (Chromium, phone layout) and an iPad (WebKit, desktop layout by touch): turned on in Settings, notes kept by a long press and the ⋯ menu, a kept note opened, edited, renamed and deleted offline, notes not kept dimmed, tasks added, ticked, deleted, made from a note and from checkboxes, everything in Synapse once back online. `android` or `ipad` runs one |
| `offline_tasks` | 8874 | A plugin's offline writes through Tasks: ticking and adding a task offline, kept across a reload, then merged field by field with a change made in Synapse, and the page refreshed |
| `pdf_search` | 8863 | Full-document text search over 300 pages without rendering them all, next/previous wrap and keyboard shortcuts, case/whole-word options, line breaks and hyphens, query replacement, zoom/revisit highlights, the app's AI panel and iframe focus, themes, touch controls and a PDF without searchable text |
| `library` | 8768 | Citation key rename with preview, notes in search, trashed items, Quote and Snapshot to note |
| `links` | 8767 | Note links: autocomplete, citation cards, side panels, the item pane |
| `list_perf` | 8779 | 10,000 items: fast list, few rows in the DOM, quick selection, small changes without a full reload |
| `multipdf` | 8788 | Items with several PDFs: citations, cards and menus |
| `phone` | 8824 | The phone layout in a Pixel 5 profile: the tab bar (Library, Notes, +, a pinned plugin list, Plugins), a narrow mouse window keeping the desktop layout, library rows and a paper's page, menus as sheets, the PDF over the screen and Back, a note read then edited with the bar above the keyboard (plugin buttons too), a citation's sheet, a plugin's grouped list as cards and rows (Add, Not for me, a swipe), the Plugins tab with a phone page and a desktop-only one, choosing the pinned tab, Tasks on a phone, the + sheet with plugin entries, a plugin turned off, switching to the desktop layout and back |
| `portable_touch` | 8809 | Portable iPad/iPhone touch taps, PDF viewport, note editing/save and Settings search in Chromium/WebKit |
| `passkey_ui` | 8810 | Passkey feature detection, cancellation and service errors with explicit credential/service stubs in Chromium/WebKit |
| `notes` | 8765 | The notes editor |
| `notes_pdfs` | 8862 | PDFs in the notes folders: dropping files on a folder, a refused text file and fake PDF, Add PDF… in a folder's menu, opening one in the viewer by its number, a highlight made in the viewer saved on the PDF and drawn again after a reload, renaming, dragging to a folder, Move to Trash with Undo, listed after a reload |
| `note_commands` | 8809 | The command palette while a note is open: images, figures and galleries (several images chosen or pasted at once, with and without Extended Markdown), citations, links, tasks, tables, modes, the note's own commands, none in the library |
| `notes_history` | 8811 | The notes history: a note's versions (the user's close together as one row, an AI change from another process apart), what a version changed and how it differs from now, putting one back (recorded as a restore), leaving a note records its edits, a change made outside Synapse, the history of all notes, marking a milestone, what changed since and restoring it, Settings → Backups, a phone-width screen |
| `metadata_check` | 8810 | Metadata Check: Run Now from Settings and the palette, the interval setting, ignoring a suggestion from the item menu (with Undo) and stopping from the menu and from Settings, Run Now still running when values change during the click, a different suggestion showing through an old ignore, the selected row following a changed plugin value, reviewing and rejecting stored suggestions, ignoring papers, and applying changes without saving an ignored paper |
| `arxiv_match` | 8823 | arXiv Today's match: the feed ordered by match, the item pane's arXiv Match section (tier, one bar per kind of evidence), the reason for a paper citing only widely cited library papers, a paper counting as opened only after being shown for a while and the ones above it as passed over, the learned weights in Settings and Learn Now |
| `figurines` | 8881 | Author Figurines' page, offline with seeded figurines: shelves by rarity and the review banner, a locked figurine as its silhouette keyed out of a green screen (or a question mark without one) with its quest, the card with the author's papers and the notes citing them (Escape closes it, a note opens in Notes), the milestones, the dark theme, and the page and card on a Pixel 5 |
| `outside` | 8799 | A plugin's list of papers: its sidebar entry and badge, the list in the plugin's order and sorted (a third click goes back), "+" on papers not in the library, the item pane's reasons and their links, the menu (with a plugin's action for outside papers, not its others), adding with "+" and Undo, several into a folder, a changed list shown again, a plugin's action changing it at once, opening it from Notes through the palette, the entry gone when the plugin is turned off |
| `plugins` | 8798 | Settings → Plugins: the example plugin listed off (and the plugins that come with Synapse), turning it on asks first and lists its access, settings from its manifest saved (a bad value refused), its route answers, its log, a plugin that cannot start says why; its frontend: a page with a sidebar entry and a count, opening an item from it, its item-pane section, its field's value in the item pane, as a column and as a search filter, its item action, its command in the command palette and its key, Synapse's own commands in the palette; turning it off shows in another window and takes its page away; with `--dev-plugins`, a TypeScript plugin's page shows and saving its file reloads it in the open window |
| `passkeys` | 8794 | Over HTTPS: adding a passkey, signing an unpaired iPad in with it (Chromium's virtual authenticator), removing it; the signed-in iPad makes and removes an access token after confirming with its passkey; Settings → AI Access makes a token that reaches `/mcp` from another computer, and removing it locks the app out |
| `pdf_tabs` | 8773 | One viewer tab per PDF; Cmd/Ctrl+click or middle click opens a new one |
| `remote_pdf` | 8774 | Attachments stored as web links open through `/api/attachments/<id>/remote`; local-network links refused |
| `render` | 8766 | Note rendering (uses `tests/e2e/kitchen-sink.md`) |
| `tabs` | 8796, 8797 | The app's own tabs: a PDF opens in a tab, one per PDF, pointed at a cited page; Ctrl+Tab and Alt+W/1–9/⇧T from inside a PDF; closing goes back to where it was opened; middle click, dragging, the tab menu; Back/Forward inside a PDF tab stay inside it; tabs come back after a reload; the first tab (Library or Tasks) and the switch; note tabs (preview, kept by double-click on the tab or in the list or by editing, undo kept across tabs, each tab's own mode, switching back without waiting for the server, renamed and deleted notes, reload); folder colours on a note's tab and the title bar (neutral by default, and in the dark theme); each window with its own tabs; a tab dropped on another window or outside every window; Move to New Window, New Window, Open in New Window from the menus; Settings → Open PDFs in → Browser Tabs. Then a `--quit-when-closed` server stops once its page closes |
| `tasks` | 8795 | Tasks: task lines in a note (ticking, the task popup, the New task popup with a new or existing task, the `{{task` autocomplete, a wrapped task on an indented line, ticking a parent, Backspace), read mode, the side panel, the Tasks page (views, search, quick add, keyboard, delete and Undo, changes from elsewhere) |
| `settings_organization` | 8808 | Notes preference grouping/saving, one page at a time, Settings search (matching rows, per-page counts) and keyboard navigation, plugin results and async lifecycle, preserved inputs, Reset this page, and the phone list of pages |
| `workspace_shell` | 8807 | Workspace toolbar and independent searches, note word/save status and tab switching, task counts, phone menus and pending library search cancellation |
| `touch_app` | 8783 | The library on iPad and phone profiles: responsive panes, configured list columns, details closing across workspaces, Settings, PDF coverage and viewport-locked fit-to-width layout, full-width Graph replacing the notes panes, drawer, long press for menus and cards, hover tools shown, resizing, and the installable Home Screen manifest and icons |
| `touch` | 8782 | The PDF viewer on an iPad profile: pen tools, finger scrolling, pinch zoom, snapshots |
| `usability` | 8769 | Several notes selected, delete with Undo, folder operations, Back/Forward, switching between Library and Notes, note markers |
| `viewer_links` | 8770 | Links in the PDF viewer: jumps, external links, hover previews, Back/Forward |
| `zoom` | 8780 | Zoom keeps the spot under the pointer in place; +/- keep the middle |

`citation_spot`, `links`, `multipdf` and `pdf_tabs` check PDFs opening in browser tabs, so they
write `{"pdf_open_in": "browser"}` into their data folder's `settings.json` before starting;
`tabs` covers the app's own tabs.

`touch_app` waits for `#startup-screen` to disappear before its raw CDP landscape touch
input. Library rows may already exist underneath the overlay; unlike Playwright locator
clicks, CDP gestures do not wait for the target to receive events. The checklist keeps its
finger enlargement assertion and also checks shrinking, width restoration after reload and
desktop mouse resizing, alongside the existing phone navigation checks.

Each checklist has a port of its own, so a new one needs an unused port. The touch checklists
simulate Pencil, palm and pinch input; the real behaviour still needs a try on an iPad.

## CI

`.github/workflows/ci.yml` runs on every push to `main` and every pull request, on Ubuntu and macOS with
Python 3.10 and 3.13 and Node.js 22. A separate job checks the generated Python locks with the
uv version pinned in `tools/requirements-uv.txt`:

1. `npm ci`, `npm run check` (type check) and `npm run build` in `frontend/`;
2. Install `requirements.txt` in a fresh runtime virtual environment, check it with `pip check`
   and `server.py --help`, then install the hashed `requirements-dev.txt` in the test environment
   and run `pip check`;
3. `ruff check .`, `ruff format --check .`, `mypy` and `python tools/typecheck_plugins.py`;
4. `python -m pytest -q --cov --durations=20 -o faulthandler_timeout=60`, which includes the
   JavaScript tests and prints the coverage report in the log (nothing is uploaded).

Browser checklists run in the separate Browser checks workflow, with Chromium and a portable
WebKit subset. PRs automatically select affected areas with `tools/browser_scope.py`; documentation
alone starts no browser job. Settings, notes, viewer, extension, backup, access and autocompletion
changes select their related checklists; unknown/shared application changes and runner/dependency
changes fall back to all checklists. Renamed/deleted files are considered. WebKit receives only its
supported subset. Nightly/manual runs retain full coverage. Artifacts retain per-checklist logs,
screenshots and summaries; there are no automatic retries.

`tests/test_browser_scope.py` checks targeted selection, fallback and portable coverage.
`tests/test_agent_config.py` checks that shared roles and generated Codex/Claude adapters stay in
sync, detects drift without writing and preserves unrelated Claude settings. CI also runs the
generator's `--check` mode. [Security checks](security-checks.md) run in a separate workflow.

## Coverage

`pytest-cov` is in `requirements-dev.txt`, and `pyproject.toml` configures it
(`[tool.coverage.run]`, `[tool.coverage.report]`): `python -m pytest --cov` measures branch
coverage of `backend/` and lists the missing lines of each file that is not fully covered, least
covered first. `--cov-report=html` also writes `htmlcov/`. Only the pytest suite counts; the
browser checklists and the frontend are not measured.

## Lint and format

Ruff is configured in `pyproject.toml`: line length 120, target Python 3.10, and
`frontend/vendor` and `tools/*/node_modules` excluded. The lint rules are `F` (pyflakes), `E9`
(syntax errors), `W` (whitespace), `B` (bugbear), `UP` (pyupgrade) and `I` (import order, with
`backend` as first-party). `B023` and `B905` are ignored, and `tests/test_formats.py` may have
trailing spaces (`W291`) because RIS records end with `"ER  - "`. `ruff check --fix .` fixes most
findings and `ruff format .` formats.

## Type checking

The frontend and the browser extension are type-checked with `tsc` (`npm run check`; see
[frontend](frontend.md)). The Python code is type-checked with **mypy**, configured in
`pyproject.toml` (`[tool.mypy]`): it checks `backend/`, `server.py` and `mcp_server.py`. Code
inside functions without annotations is checked too, through `check_untyped_defs = true`.
Annotations can still be added one module at a time; unannotated parameters remain dynamically
typed, so this is not strict mode and does not require every function to have a signature.
Two things it asks for that are easy to forget: an
empty container that will be filled needs its type (`out: list[str] = []`), and a value that may
be `None` (a regex match, `dict.get`) must be checked before use. A class with a method named
`list` must write the built-in type as `builtins.list[...]` in its annotations.

Bundled Python plugins have a separate check, also run in each CI Python job:

```bash
python tools/typecheck_plugins.py                 # all bundled Python plugins
python tools/typecheck_plugins.py arxiv-today     # selected plugin folder names
```

The command discovers every plugin folder containing Python files, without importing its code.
Each plugin's Python sources are copied to a temporary `synapse_bundled.<folder>` package and
checked in a separate mypy process, with the repository on `MYPYPATH` for the real public
`backend.plugins` API. Relative imports retain their layout; packages named `backend` or
`server` cannot shadow the host or other plugins. Runtime paths and manifests do not change.
The `synapse_bundled.*` mypy override checks unannotated bodies too. Source diagnostics point
back to the original plugin files. All selected plugins are checked; any failure makes the
command exit nonzero, and unknown names are rejected. It works offline after development
requirements are installed. Plain `mypy` also checks the runner itself. The runner's tests
cover package isolation, public API types and errors in unannotated, unimported modules.

`.pre-commit-config.yaml` runs `ruff check --fix`, `ruff format`, mypy and the frontend type
check on each commit, once installed with `pre-commit install`. It uses the tools already
installed, so committing needs no network.

## Final verification

Follow [Development](development.md#final-verification): run `python tools/check.py` after the
final code change, then browser checklists covering the UI touched, for example
`python tests/e2e/run.py notes render`. Setup is separate and need not be repeated for each run.

## Writing tests

**A Python test.** Put it in the module for its area, or a new `tests/test_<area>.py`. Test a
component directly when you can: build it on `tmp_path`, or reach it through the `svc` fixture.
Test an endpoint through `client`. Fake every network call with `monkeypatch` as the existing
tests for `online/` and `references/` do; a test must pass offline. Use `make_pdf` when you need a
PDF with known text.

For concurrent work, use events/barriers and bounded waits, release blocked workers in `finally`,
and collect their results so exceptions fail the test. The autocompletion supersession test holds
the first model response until both later requests have registered; it does not assume thread
ordering from short sleeps.

**An architectural rule.** A new backend package goes into `ALLOWED` in `tests/test_layers.py`
and into the layers diagram in `architecture.md`. New frontend code needs nothing: `test_offline.py`
scans it already.

**A JavaScript test.** Keep the logic in a module that does not touch the DOM when it is imported
(the tested modules say so at the top, for example "No DOM here"). Add
`tests/js/<name>.test.mjs`:

```js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedSpan } from '../../frontend/js/views/notes/diff.js';

test('changedSpan replaces only what differs', () => {
  assert.equal(changedSpan('same', 'same'), null);
  assert.deepEqual(changedSpan('abc', ''), { from: 0, to: 3, insert: '' });
});
```

(from `diff.test.mjs`). The import names the built `.js` file, so build before running the test
on its own.

pytest picks it up through the `*.test.mjs` glob in `test_frontend_js.py`.

**A browser checklist.** Copy a short one, such as `branding_checklist.py`, and keep its shape:

- a docstring saying what it covers, how to run it and which port it uses;
- an unused `PORT`, and `guard(PORT)` before the server starts;
- a data folder from `tempfile.mkdtemp`, and `server.py --port … --no-browser --data-dir …`
  (or `create_app` in a script of its own when online services must be faked);
- `check(name, cond, extra)` for each check, page errors collected with `page.on("pageerror", …)`
  and checked at the end;
- `n/m checks passed` printed last and `sys.exit(0 if all(results) else 1)`, which `run.py`
  reads.

Name it `<name>_checklist.py` so that `run.py` finds it, and add it to the table above. Read state
through the `window.zc…` hooks in `frontend/src/globals.d.ts` rather than through the DOM where
one exists.

`tests/test_metadata.py` tests query normalization and the Metadata Sources plugin’s providers
with faked responses through `tests/fake_metadata.py`, leaving the public HTTP client's permission,
credential, cache and spacing behavior in place. `tests/plugins/test_metadata_sources.py` tests
provider priority, fallback, current credentials, concurrent conditional-cache reads, safe mode,
turning sources off and on, and preserving saved choices and library records. The separate
`test_metadata_provider_lifecycle.py` blocks workers with events and checks queued enrichment is
cancelled when the provider stops; every worker is released and joined before the test finishes.
These tests need no real provider network access and can run as small sequential local batches.

### Reliable tab, scroll and plugin checks

The tab checklist chooses Control on macOS and Alt elsewhere for app tab shortcuts, and uses
Cmd/Ctrl for editor undo. Writing uses Cmd+Shift+Z on macOS and Ctrl+Y elsewhere for redo.
Notes waits for the active path after renames, moves and creation, and for completed tree/toast
updates after trash and undo; graph clicks wait for the simulation
and re-read positions after hovering. Device revocation waits on the replacement sign-in DOM
across navigation. Screenshots go under `SHOTS`, including notifications, without host-specific
paths. These waits keep the same assertions on slower Linux CI workers.
The render checklist waits for the requested note's text and measures
only its visible editor; hidden editors retain other tabs' histories and scroll positions.
Its mode-switch setup queues a line scroll through CodeMirror so the note-opening scroll
restoration cannot overwrite a direct DOM scroll before the test begins.

Playwright closes a headless target without dispatching `pagehide`. The shutdown check therefore
navigates away before closing its empty target, exercising the real browser farewell. It keeps
the browser process alive until the keepalive request arrives and the server stops. This covers
leaving the last page; native window closure still needs the manual check in [desktop](desktop.md).

The outside-paper checklist disables Metadata Sources for its synthetic identifiers. This keeps
real scholarly metadata from replacing fixture titles and lets the checklist run offline.
The plugin checklist also covers partial frontend activation cleanup and a plugin route
disappearing during async activation; host synchronization must finish in both cases. It also starts a safe-mode server to check core
plugin switches, Restart, and suppression of installed plugins. Cron regressions cover both DST
transitions for the default local timezone.

### Plugin interface lifecycle audit

`graph` checks its plugin-owned sidebar entry and repeated off/on cycles, including removal of
local/global graph controls. `tasks` checks its entry, counts, retained records, shortcuts and
off/on cycles. `assist` keeps Settings open through two cycles, checks section disposal, selection
falling back to General, and exactly one section on reactivation. A delayed status response must
not replace a newer result; disabling the plugin must also clear a visible suggestion without
reloading. `gallery` verifies galleries fall back to ordinary Markdown while
disabled; `plugins` and `outside` cover fields, item actions, pages and paper-source navigation.
Backend provider and field tests cover Citation Counts, arXiv Today, Metadata Sources and
Open-Access PDFs.

The note-session autosave tests await the public `saved` status rather than sleeping for a
fixed duration, so a busy machine cannot make the assertion race the fake server's response.

## Optional reference/export and Markdown extensions

`tests/plugins/test_extensions.py` checks reference-provider priority/fallback and disablement
without losing saved graph records; existing export output, independent import parsing and writer
disposal; and third-party registration through API 1.1. Provider HTTP/DNS are faked at the shared
client's transport boundary in the reference and graph tests, keeping permissions, credentials,
response parsing and cache policy in place. `tests/plugins/test_reference_sources.py` covers all
four legacy source keys, saved-data retention, safe mode, dynamic per-service credentials,
malformed data and repeated pagination. Its small event-driven thread fixtures verify that stop
interrupts retry waits and discards an in-flight result while a new activation can fetch. Every
fixture releases and joins its thread before finishing. These run as small sequential local
batches, without connecting to real scholarly services.

`tests/js/spoilers.test.mjs` covers delimiters, escapes, code exclusions, nested blocks, hostile
HTML and renderer invalidation. It also compares the spoiler ranges with the rules applied position
by position on 3000 random notes, and fails if finding them in a 300 KB note full of formulas takes
250 ms or more (live preview does it on every keystroke). `python tests/e2e/run.py extensions` uses a temporary library and
checks Live/Read controls (mouse and keyboard), note preservation, repeated disable/enable, the Spoilers switch on its own, static
HTML/PDF preparation, links inside Live spoilers and export Settings following provider lifecycle.
The existing `plugins`, `export`, `render`, `graph`, `tasks`, `tabs` and `navigation` checklists cover
related behavior.

When a test asserts fields written by different workers, wait for each producer independently.
For example, Recently Added's `added_on` is written by its item-added listener, while
`author_count` comes from a field refresher. `svc.plugins.drain("recently-added")` waits for the
listener; the normal field-refresh wait then covers the computed value. Seeing one field does
not imply the other has been published.

The `notifications` browser checklist uses an isolated data folder and port 8808; OS APIs are
stubbed to verify permission, delivery, denied/unsupported fallback and badges without sending
real desktop alerts. History model tests cover retention and multiple windows.


### Reference provider identity checks

`tests/plugins/test_reference_api.py` covers declared sub-source IDs, fixed legacy aliases,
readable titles and the public reference-record contract. `tests/js/referenceSource.test.mjs`
checks labels with old servers and unknown stored providers. The dedicated
`python tests/e2e/run.py reference_sources` checklist starts one temporary offline provider and
one browser to verify item-pane titles, HTML escaping, saved data while disabled, and reactivation.
It makes no request to a real scholarly service.


Browser waits use function predicates (`"() => condition"`), not bare expression strings:
Playwright evaluates expression strings through JavaScript eval, which the app's CSP blocks.
Keep CSP enforcement enabled in browser contexts. The `csp` checklist serves its attack probes
as a local page script because DevTools evaluation can bypass the page's eval restriction.
