# Autocompletion

While you write a note, a model running on this computer suggests how the text goes on. The
suggestion shows in grey after the cursor ("ghost text"), as in code editors. It is a contributed plugin
(`plugins/autocompletion`, see [plugins](plugins.md)): off until turned on in
Settings → Plugins, and only local models are supported, served by [LocalAI](https://localai.io)
(or another server with the OpenAI-style completions API, such as llama.cpp's) or by
[Ollama](https://ollama.com): nothing is sent to another computer. Safe mode stops it; switching it off preserves its settings.
It requires Plugin API 1.12 and declares the explicit `loopback` network permission.

| Key | What it does |
|---|---|
| Tab | Accept the suggestion (one undo step) |
| Esc | Dismiss it |
| Cmd/Ctrl+→ | Accept its next word |
| typing | Typing the suggestion's own characters keeps the rest of it |
| Alt/⌥+\ | Ask for a suggestion now (also right after moving the cursor) |
| click | Clicking the grey text accepts it (an iPad has no Tab key) |

## Setting it up

**In Docker** (a server): LocalAI runs next to Synapse; see [Docker](docker.md#localai-for-autocompletion).

**On this computer**, either:

- **LocalAI:** install it ([localai.io](https://localai.io)), put a model in its models folder (a
  GGUF file and a YAML file naming it; `docker/localai/qwen2.5-coder-1.5b.yaml` is the default
  model's), install its `llama-cpp` backend and start it. It listens on `http://127.0.0.1:8080`.
- **Ollama:** install it from ollama.com and `ollama pull qwen2.5-coder:1.5b`. Then choose Ollama
  as the model server in Settings → Autocompletion.

Then Settings → Plugins: turn on **Autocompletion**. Its own section, Settings → Autocompletion,
says whether the server and the model are there and what to do if not; the model field offers the
server's models.

Models that **fill in the middle** see the text after the cursor as well, so a suggestion fits
what follows. Ollama says which models can (its `insert` capability: `qwen2.5-coder`, `codestral`,
`starcoder2`, `codegemma` …) and writes their prompt itself. LocalAI's OpenAI-style API does
neither, so Synapse knows the fill-in-the-middle prompts of those families by name
(`prompt.fim_format`: a name containing `qwen` and `coder`, `codegemma`, `starcoder`, `codestral`,
or `deepseek` and `coder`). Other text models only continue the text before the cursor; the
status says so.

**Why not LocalAI's Ollama-style API?** LocalAI also answers `/api/generate`, but it ignores
`suffix` and applies the model's chat template even with `raw`, so the answers read like a chat. It
also refuses model names with `:`. Synapse therefore uses `/v1/completions` and builds the prompt
itself (`<|fim_prefix|>…<|fim_suffix|>…<|fim_middle|>` for Qwen).

The plugin's settings (its manifest; they took over the values of Synapse's former
`notes_ai_model`, `notes_ai_length` and `notes_ai_url`, and the plugin started on when
`notes_ai_complete` was on):

| Setting | Default | What it is |
|---|---|---|
| `model` | `qwen2.5-coder-1.5b` | The model: the `name` of a LocalAI model config, or Ollama's `name:tag` (no tag means `:latest`). The two spellings match each other (`qwen2.5-coder:3b` finds `qwen2.5-coder-3b`; `find_model` in `server/client.py`), so the setting survives a change of server |
| `length` | `line` | `line`: the rest of the line · `paragraph`: up to the end of the paragraph (at most 12 lines) |
| `server` | `localai` | `localai`: LocalAI or another OpenAI-compatible server (`server/openai.py`) · `ollama`: Ollama's own API (`server/ollama.py`) |
| `url` | empty | The server's address; empty means its usual one (`http://127.0.0.1:8080` for LocalAI, `http://127.0.0.1:11434` for Ollama). Only `localhost`, `127.x.x.x` and `::1` are accepted (`local_url` in `server/client.py`): any other address makes the status say so, and nothing is sent. When the server is started with a local service (below), that address is used instead |

### The model server in another container

In [Docker](docker.md), LocalAI is a container of its own, at `http://localai:8080`, which is not
an address on this computer. Whoever starts the server names it:
`--local-service localai=http://localai:8080`, or `SYNAPSE_LOCAL_SERVICES`, as `compose.yaml`
does (`ollama=URL` names an Ollama instead; `localai` wins when both are named). The plugin then
uses `plugin.http.local_service(…)` in place of its `server` and `url` settings. `/status`
answers `url_from_server: true`, and Settings → Autocompletion shows both read-only. `plugin.http` reaches exactly that origin, as if it were loopback. The address never
comes from Settings: a device with a stolen cookie must not be able to send note text, or the
server's requests, to another address.

## Safeguards

Most computers have no model server, or not the chosen model, so nothing is asked of a model
before the status has found both:

- **Status first.** `GET /api/plugins/autocompletion/status` lists the server's models (LocalAI:
  `/v1/models`, leaving out the bare files in its models folder; Ollama: `/api/tags`), looks for
  the chosen one and reads its capabilities (Ollama: `/api/show`; LocalAI: by the model's name). The answer is remembered for 60 s when all
  is well and 15 s when something is missing (`server/completer.py`), and at once again
  when the address or model changes. The editor (`plugins/autocompletion/frontend/source.ts`) asks for it when a note
  opens and then every 2 minutes (30 s while something is missing), and sends no suggestion
  request while the answer is not "ready".
- **One notice.** When the plugin is on but suggestions cannot be made, the editor shows one
  notice per page with the reason and a button to Settings; it never shows an error per keystroke.
  `POST /api/plugins/autocompletion/complete` always answers 200, with `reason` set when there is no suggestion.
- **When the server goes away** while you write (stopped, model removed), the next request says
  so, the editor stops asking and waits for the next status check.
- **Busy GPU.** LocalAI keeps one model in memory. While it makes an image on the same GPU, a text
  request waits about 30 s and then fails for lack of GPU memory. Such an answer (a server error
  that says out of memory, or a timeout) is `busy` (or `timeout`): the server pauses suggestions
  for 30 s (`BUSY_PAUSE`) without asking LocalAI, and the editor shows no notice.
- **Timeouts.** Connecting to the server gives up after 1 s (it is on this computer); a status
  check after 4 s; a suggestion after 60 s (the first one may load the model). The model is loaded
  in the background when a note opens (`warm`: Ollama's load request, or a one-token completion in
  LocalAI). Ollama keeps it loaded for 30 minutes; the Docker LocalAI frees the GPU after 30 idle
  minutes.
- **No pile-up.** Requests run one at a time. One that is still waiting when a newer one arrives
  gives up (`superseded`), and the editor aborts the request it no longer needs as soon as you type.
- **Where suggestions never appear**: in front matter, code and comments, while the citation or
  link list is open, while text is selected, and in the middle of a line (only when the rest of
  the line is empty or closing marks such as `$`, `)` or `]`, with optional punctuation such as
  `$.`, `).` or `**.`). This also applies to explicit requests. A pause of 350 ms after typing comes
  first, and a suggestion needs a few characters before the cursor.

## How it works

```
frontend/src/views/notes/ghost.ts       CodeMirror extension: state field (the suggestion), widget,
  │                                       keys, view plugin (waits for a pause, cancels on typing)
frontend/src/views/notes/ghostLogic.ts  no DOM: where a suggestion may appear, text sent, typing through
frontend/src/views/notes/suggestionContext.ts  bounded title, section ancestry and relevant earlier definitions
frontend/src/views/notes/hooks.ts       noteHooks.ghost: the source a running plugin gives the editor
plugins/autocompletion/frontend/
  index.ts                              activate: registers p.editor.suggestions, adds Settings
  source.ts                             the source: status checks, the notice, POST …/complete
  settings.ts                           Settings → Autocompletion (status, model, length, server, address)
  │
plugins/autocompletion/
  manifest.json                         a contributed plugin, off by default; its settings
  server/__init__.py                    routes GET /status (fresh=1, warm=1) · POST /complete {prefix, suffix, context?}
  server/completer.py                   Completer: status cache, one request at a time, superseded requests, busy pause
  server/prompt.py                      the request (Ollama's, or OpenAI-style with the FIM prompt), cleaning the answer
  server/boundaries.py                  insertion boundaries, escapes, nested brackets/code/math
  server/context.py                     combine selected context with recent text within the model budget
  server/client.py                      what both clients share: Unavailable, local_url, model names
  server/openai.py                      LocalAI / OpenAI-style client (/v1/models, /v1/completions)
  server/ollama.py                      Ollama client (/api/tags, /api/show, /api/generate)
```

The plugin frontend is bundled separately by the plugin host and uses only `PluginContext`.
The host owns suggestion registration, editor-open events, notifications and cancellable backend
requests. Loopback HTTP bypasses proxies and pins localhost to a literal address. Legacy
preferences continue to migrate once through the bundled-plugin host shim.

The editor itself has the ghost-text extension always; it asks `noteHooks.ghost` when it needs a
suggestion, so turning the plugin on or off takes effect in an open note too.

**The request** (`prompt.build`). The editor sends up to 6,000 characters before the cursor and
2,000 after it; the server keeps whole lines, at most 4,000 and 1,500. The editor separately
selects the note title, active section ancestry and up to three relevant earlier definitions or
notation excerpts, all from before the cursor. Code fences, comments and galleries are excluded.
Definitions are ranked by word overlap with the current line/section and their section and
position; this is a bounded text heuristic, not semantic retrieval. A more recent convention in
the active section takes priority when definitions match the same query terms. Whole snippets
are used, so a size limit never cuts an equation or macro definition in half.

Selected context occupies at most 1,200 of the same 4,000 prefix characters, including the
separator; at least 2,800 remain available for recent text. Snippets already nearby are not
duplicated. Short notes and callers that send only `prefix`/`suffix` retain their existing
requests. The context is not inserted into the note, and no other notes or library items are
read. With Ollama, a fill-in-the-middle model
gets them as `prompt` and `suffix` (an empty suffix becomes a line end: with an empty suffix
Ollama would use the model's chat template, and the model would answer like a chat). Other models
get the text before the cursor with `raw: true`, so it is continued as it is. With LocalAI
(`prompt.build_openai`), the prompt is the model family's fill-in-the-middle prompt around the
two texts (again a line end for an empty suffix), with the family's end tokens added to `stop`,
or the text before the cursor for other models. `temperature` 0.2,
at most 64 tokens for a line and 220 for a paragraph, and generation stops at the end of the line
(or paragraph) when the cursor's line already has text. Models that think are asked not to.

**The answer** (`prompt.clean`) is cut to one line (always when text follows the cursor on its
line) or one paragraph; special tokens a model prints are dropped; a leading space is dropped
after a space; and text that repeats what follows the cursor is removed (for models that did not
see it as well as fill-in-the-middle models). When the suffix begins with a closing mark,
`boundaries.trim` stops the insertion before the model closes that enclosing span and writes
past it. The existing suffix stays in the note. Escaped dollars, new nested brackets, code spans,
math inside emphasis and contractions are preserved. For example, before `).`, `f(x)) more`
becomes `f(x)`, while a suggestion already ending at `f(x)` keeps its own closing parenthesis.
Bare punctuation repeated at the end of a suggestion is removed without cutting decimal points
inside it. These limits protect insertion syntax; they do not check the scientific accuracy of
the model's text. The model, total context budget and generation settings are unchanged.

**The editor.** The suggestion is a widget decoration at the cursor, so it is never part of the
note: saving, undo and the change feed do not see it. Its keys come before the editor's other
keymaps (Tab accepts a suggestion rather than indenting, and still indents when there is none).
Accepting inserts the text as one change with the user event `input.complete`; accepting a word
counts as typing it, so the rest stays.

## Tests

- `tests/plugins/test_autocompletion.py`: the plugin (off by default, settings carried over from
  Synapse's, a turned-off plugin has no routes), its settings (only addresses on this computer, or the server's own), every status (Ollama not
  running, something else on the port, model missing, embedding model, no fill-in-the-middle),
  nothing sent while off or while the model is missing, the request sent, superseded requests,
  and `clean` on typical answers. It uses `tests/fake_ollama.py`, a stand-in for Ollama's API.
- `tests/plugins/test_autocompletion_localai.py`: the same through LocalAI's API
  (`tests/fake_localai.py`): the server named by the deployment, models listed without bare files,
  Ollama's names matching, the fill-in-the-middle prompt sent to `/v1/completions`, and a busy GPU
  answered quietly with a pause.
- `tests/js/ghost.test.mjs`: `ghostLogic.ts`.
- `tests/js/suggestionContext.test.mjs`: title/section/definition selection, scope, exclusions,
  complete equations, context limits and isolation between notes and cursor positions.
- `tests/plugins/test_autocompletion_context.py`: final model budget, legacy/malformed optional
  context, deduplication and preserving the actual cursor tail for FIM and plain models.
- `tests/plugins/test_autocompletion_boundaries.py`: FIM and plain continuations before existing
  math, bracket, emphasis, underline, strike and quote closers; nested constructs and escapes.
- `tests/e2e/assist_checklist.py` (port 8793): turning the plugin on, the notice and no requests without Ollama,
  Settings → Autocompletion (status, steps, refused address, Check Again), and the ghost text
  (Tab, Esc, typing through, word by word, Alt+\, clicking, undo, not mid-line, not in code, not
  with the link list open, requests stop when the model goes away, off sends nothing). Live and
  Source checks also cover bounded automatic/explicit suggestions before punctuation, accepting
  them with Tab and undoing the insertion while retaining the typed text and original suffix.
  Long-note checks verify that an earlier convention crosses the public provider bridge and
  reaches the model, while acceptance and undo affect only the suggestion at the cursor.

These automated checks use the stand-in model: they verify insertion syntax and editor behavior,
not the factual quality of live-model suggestions. Safari and the iPad still need manual checks.

The Settings section belongs to the plugin: switching Autocompletion off removes its navigation
and controls immediately, even while Settings is open. Switching it back on mounts one fresh
section. Status checks and saves ignore superseded responses, so an old request cannot overwrite
a newer address, model or status, or repaint a section after it has been removed.

Disabling the plugin also clears ghost text already visible in every retained editor and aborts
pending suggestion requests. `GhostSource.onChange` supplies a disposable lifecycle subscription;
closing an editor releases it. Tab and clicking a suggestion cannot accept a retired provider's
text. This preserves the editor and its undo history rather than rebuilding it.
