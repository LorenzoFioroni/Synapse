# Working on Synapse

Synapse is a local reference manager: Flask + SQLite in `backend/`, TypeScript in
`frontend/src/` (generated `frontend/js/` is not committed). This file is the entry point for any
AI coding tool; read it first, then only the files and `docs/` pages your task touches.
Use [Clara](.agents/roles/clara.md) as the default coordinator; delegate only when useful.
Shared roles and Codex/Claude adapters: [.agents/README.md](.agents/README.md).

## Always

- Keep changes small and focused. Reuse existing patterns; avoid unrelated refactoring,
  dependencies and abstractions. Comments explain why, not history.
- Keep the UI lean, modern and consistent. Reuse components and design tokens; preserve
  responsive layouts, keyboard access, touch support and both themes.
- This repository is public. Never commit credentials, real environment files, library data,
  private hostnames or personal configuration. Use safe examples; keep secrets out of logs,
  API responses and frontend code. Preserve authentication and administrative confirmations.
- Preserve standalone execution and Docker on remote servers behind Cloudflare Tunnel.
  Support independent instances on one host: configurable paths/addresses, separate data and
  authentication, and no unnecessary published ports or localhost assumptions.
- Offline first: no CDN or new mandatory runtime network dependency. Frontend libraries are
  vendored with licence, version and build instructions in `frontend/vendor/README.md`.
- Preserve data layouts, database schemas, notes and extension/MCP APIs. Migrate deliberately;
  never rewrite users' data. Keep API handlers thin and logic in its owning component.
- Update the matching `docs/` page with behaviour or structure changes, and `README.md` for
  user-facing changes. Split modules by responsibility, not just size.

## Map

| Path | What lives there |
|---|---|
| `server.py`, `mcp_server.py` | Web app entry (flags → `Config` → `backend.create_app`); stdio MCP server for AI apps |
| `backend/app.py`, `services.py` | Flask factory and guard; `Services` owns and wires every component (`api.svc()`) |
| `backend/api/` | One thin blueprint per area: parse request, shape response |
| `backend/library/` | Items, attachments, folders, tags, citation keys, search, private folders (`library.db`) |
| `backend/notes/` | Markdown vault (files are the truth), disposable index, Git history in `history/` |
| `backend/tasks/` | Task records and `{{task:id}}` links; UI/API/MCP come from the Tasks plugin |
| `backend/pdf/`, `references/`, `online/` | PDF text and full-text index; citation graph; web lookups and the shared SSRF-safe HTTP |
| `backend/access/` | Guard, pairing, passkeys, tokens, tunnel/proxy trust, admin confirmation (`auth.db`) |
| `backend/mcp/` | MCP JSON-RPC, tools, note checks, instructions given to AI apps |
| `backend/plugins/` | Plugin host; the only API plugins may import is `backend.plugins` |
| `plugins/<id>/` | Bundled contributed plugins (arXiv Today, Tasks, Graph, Autocompletion …) |
| `frontend/src/` | `main.ts` boot, `views/` desktop UI, `phone/` phone layout, `viewer/` PDF viewer, `tabs/`, `offline*.ts` + `sw.js` |
| `frontend/vendor/`, `tools/{cm6,md,graph}` | Vendored libraries and the scripts that rebuild them |
| `tests/` | pytest (`tests/test_*.py`, `tests/notes/`, `tests/plugins/`), Node tests `tests/js/`, browser checklists `tests/e2e/` |
| `docs/` | One page per subsystem; [architecture](docs/architecture.md) is the map and the layer rules |

Layering is enforced by `tests/test_layers.py`: plugins and `docs/examples/` use only
`backend.plugins`; a new import across packages must fit the diagram in the architecture page.

## Read only what the task needs

| Task | Guidance |
|---|---|
| Package boundaries | [Architecture](docs/architecture.md) |
| UI | [Frontend](docs/frontend.md#styling); [phone](docs/phone.md) |
| Notes, tasks, MCP | [Notes](docs/notes.md), [tasks](docs/tasks.md), [MCP](docs/mcp.md) |
| Data or migrations | [Storage](docs/storage.md); the affected subsystem page |
| Deployment or access | [Docker](docs/docker.md), [remote access](docs/remote-access.md); [updates](docs/updates.md) for updater changes |
| Plugins | [Plugin authoring](docs/plugin-authoring.md); [plugins](docs/plugins.md) for the API |
| Security-sensitive change | [Security checks](docs/security-checks.md) |
| Setup and verification | [Development](docs/development.md); [testing](docs/testing.md) for test details |

Do not read whole large pages (`plugins.md`, `notes.md`, `frontend.md`) when a section will do.

## Commands

Set up once per environment (Python 3.10+, Node.js 22):

```bash
python3 -m venv .venv && source .venv/bin/activate
python -m pip install --require-hashes --only-binary=:all: -r requirements-dev.txt
npm --prefix frontend ci          # also needed by plugin tests (esbuild)
python server.py                  # http://127.0.0.1:8000, builds the frontend when needed
```

While editing, run only what the change touches:

| Change | Check |
|---|---|
| Python | `python -m pytest -q tests/test_<area>.py`; `python -m ruff check <paths>`; `python -m ruff format <paths>` |
| Backend interfaces | `python -m mypy`; `python -m pytest -q tests/test_layers.py` |
| Bundled plugin | its tests in `tests/plugins/`; `python tools/typecheck_plugins.py <plugin-folder>` |
| Frontend | `npm --prefix frontend run check`; `node --test tests/js/<area>.test.mjs` |
| UI behaviour | `python tests/e2e/run.py <checklist> ...` (run checklists one after another, not in parallel) |
| Docs only | check links and accuracy; no test run needed |

## Work and finish

Small tasks need only relevant files and checks. Do not rerun the full suite after every edit, and
skip it for docs-only changes. At completion, run `python tools/check.py` once for code/workflow
changes and the browser checklists for UI touched. A failure that also happens on the base
revision is a baseline failure: report it, do not hide it. Review the diff, available CI results
and CodeQL/security feedback; fix issues caused by the change and report any remaining failures
or unavailable checks accurately.
