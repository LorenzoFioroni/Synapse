// Autocompletion's part of its section in Settings: whether the model server (LocalAI or Ollama) and the
// model are there (and what to do if not), the model (from those the server has), the length, the
// server and its address. Turning autocompletion on and off is the plugin's switch in Settings → Plugins.
import type { PluginContext } from '../../../frontend/src/plugins/api.js';
import type { AssistStatus, Source } from './source.js';

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const modLabel = isMac ? '⌘' : 'Ctrl+';

const altLabel = isMac ? '⌥' : 'Alt+';
const pull = (model: string) => `ollama pull ${model}`;
const LOCALAI_DOCS = 'https://localai.io/docs/getting-started/models/';
function savedHtml(icon: PluginContext['ui']['icon']): string { return `<span class="saved-pill">${icon('check', 'icon-sm')} Saved</span>`; }

function statusHtml(st: AssistStatus, { icon, escapeHtml }: PluginContext['ui']): string {
  if (st.ok) {
    return `<div class="ai-state ok">${icon('check', 'icon-sm')}<span>Ready: <span class="mono">${escapeHtml(st.model)}</span> in ${escapeHtml(st.server_name)} ${escapeHtml(st.version)}${st.fim ? ', fills in the middle.' : '.'}</span></div>
      ${st.fim ? '' : `<div class="s-desc">${escapeHtml(st.message.replace(/^Ready\.\s*/, ''))}</div>`}`;
  }
  const steps: string[] = [];
  const ollama = st.server === 'ollama';
  const name = escapeHtml(st.server_name || 'LocalAI');
  if (st.reason === 'unreachable') {
    if (st.url_from_server) steps.push(`Start ${name} where Synapse’s server expects it: <span class="mono">${escapeHtml(st.url)}</span>.`);
    else if (ollama) steps.push('Install Ollama from <a href="https://ollama.com/download" target="_blank" rel="noopener">ollama.com</a> and start it (on a Mac it runs in the menu bar).');
    else steps.push(`Install <a href="https://localai.io" target="_blank" rel="noopener">LocalAI</a> and start it, or choose Ollama as the model server below.`);
  }
  if ((st.reason === 'unreachable' || st.reason === 'no_model') && ollama) {
    steps.push(`Install the model ${st.url_from_server ? 'where Ollama runs' : 'in Terminal'}: <span class="mono">${escapeHtml(pull(st.model))}</span>
      <button class="btn btn-ghost btn-sm" data-ai-copy="${escapeHtml(pull(st.model))}">${icon('copy', 'icon-sm')} Copy</button>`);
  } else if (st.reason === 'unreachable' || st.reason === 'no_model') {
    steps.push(`Add a model named <span class="mono">${escapeHtml(st.model)}</span> to LocalAI: a model file and a short YAML file in its models folder
      (<a href="${LOCALAI_DOCS}" target="_blank" rel="noopener">how</a>; with Synapse’s Docker setup, see docs/docker.md), or pick one it has below.`);
  }
  if (st.reason === 'unsupported') steps.push('Choose another model below.');
  if (st.reason === 'bad_url') steps.push('Correct the server’s address below.');
  steps.push('Then press Check Again.');
  // the steps below say how to install the model, so the message need not
  const message = st.message.replace(/\s*Install it with:.*$/, '');
  return `<div class="ai-state bad">${icon('alert', 'icon-sm')}<span>${escapeHtml(message)}</span></div>
    <ol class="ai-steps">${steps.map((s) => `<li>${s}</li>`).join('')}</ol>`;
}

/** Draw the section into ``el`` (each time Settings opens). */
export function mountSettings(p: PluginContext, el: HTMLElement, src: Source): () => void {
  const { icon, escapeHtml } = p.ui;
  const saved = savedHtml(icon);
  const toast = (message: string, options: { type: 'error' | 'success' }) => p.notify(message, { ...options, transient: true });
  let alive = true;
  let statusRequest = 0;
  let saveRequest = 0;
  el.innerHTML = `
    <p class="lead"><kbd>Tab</kbd> accepts a suggestion, <kbd>Esc</kbd> dismisses it, <kbd>${modLabel}→</kbd> takes one word,
      <kbd>${altLabel}\\</kbd> asks for one now. The model runs on this computer, in <a href="https://localai.io" target="_blank" rel="noopener">LocalAI</a>
      or <a href="https://ollama.com" target="_blank" rel="noopener">Ollama</a>: your notes are not sent anywhere else.
      Turn autocompletion off with its switch in Plugins.</p>
    <div class="card">
      <div class="setting stack"><div style="display:flex;align-items:center;gap:12px"><div class="s-text"><div class="s-title">Status</div></div>
        <span class="spacer" style="flex:1"></span><button class="btn btn-sm" data-ai-check>${icon('refresh', 'icon-sm')} Check Again</button></div>
        <div data-ai-state><div class="s-desc">Checking the model server…</div></div></div>
      <div class="setting stack"><div class="s-text"><div class="s-title">Model ${saved}</div>
        <div class="s-desc">A model that fills in the middle also sees the text after the cursor: <span class="mono">qwen2.5-coder-1.5b</span> is small and fast,
          <span class="mono">qwen2.5-coder-3b</span> or <span class="mono">-7b</span> write better and need more memory. <span data-ai-installed></span></div></div>
        <input class="input mono" type="text" list="ai-models" data-ai-model spellcheck="false" autocomplete="off"><datalist id="ai-models"></datalist></div>
      <div class="setting"><div class="s-text"><div class="s-title">Suggestion length</div><div class="s-desc">How far a suggestion goes.</div></div>
        <div class="s-control">${saved}<div class="segmented" data-ai-length><button data-v="line">Rest of the line</button><button data-v="paragraph">Paragraph</button></div></div></div>
      <div class="setting"><div class="s-text"><div class="s-title">Model server</div><div class="s-desc" data-ai-server-desc>Which program runs the model.</div></div>
        <div class="s-control">${saved}<div class="segmented" data-ai-server><button data-v="localai">LocalAI</button><button data-v="ollama">Ollama</button></div></div></div>
      <div class="setting stack"><div class="s-text"><div class="s-title">Server address ${saved}</div>
        <div class="s-desc" data-ai-url-desc>Where the model server listens; only addresses on this computer are accepted. Empty: its usual address.</div></div>
        <input class="input mono" type="text" data-ai-url spellcheck="false" autocomplete="off" placeholder="http://127.0.0.1:8080"></div>
    </div>`;
  const model = el.querySelector<HTMLInputElement>('[data-ai-model]')!;
  const url = el.querySelector<HTMLInputElement>('[data-ai-url]')!;
  const length = el.querySelector<HTMLElement>('[data-ai-length]')!;
  const server = el.querySelector<HTMLElement>('[data-ai-server]')!;
  let serverUrl: string | null = null;   // the server's own address replaces the setting
  let serverApi: string | null = null;   // ... and its kind of server
  const DEFAULT_URL: Record<string, string> = { localai: 'http://127.0.0.1:8080', ollama: 'http://127.0.0.1:11434' };
  const showValues = (v: Record<string, unknown>) => {
    model.value = String(v.model ?? '');
    url.value = serverUrl ?? String(v.url ?? '');
    const api = serverApi ?? String(v.server ?? 'localai');
    url.placeholder = DEFAULT_URL[api] ?? DEFAULT_URL.localai;
    length.querySelectorAll<HTMLElement>('button').forEach((b) => b.classList.toggle('active', b.dataset.v === v.length));
    server.querySelectorAll<HTMLElement>('button').forEach((b) => b.classList.toggle('active', b.dataset.v === api));
  };

  async function refresh(fresh = true): Promise<void> {
    const request = ++statusRequest;
    const box = el.querySelector<HTMLElement>('[data-ai-state]')!;
    box.innerHTML = '<div class="s-desc">Checking the model server…</div>';
    try {
      const st = await p.backend.get<AssistStatus>('/status', { fresh: fresh ? 1 : undefined });
      if (!alive || request !== statusRequest) return;
      src.known(st);
      if (st.url_from_server) {
        serverUrl = url.value = st.url;
        serverApi = st.server;
        url.disabled = true;
        server.querySelectorAll<HTMLButtonElement>('button').forEach((b) => { b.disabled = true; b.classList.toggle('active', b.dataset.v === st.server); });
        el.querySelector('[data-ai-url-desc]')!.textContent = `Set where Synapse’s server runs (--local-service ${st.server}=…), so it cannot be changed here.`;
        el.querySelector('[data-ai-server-desc]')!.textContent = 'Set where Synapse’s server runs.';
      }
      box.innerHTML = statusHtml(st, p.ui);
      el.querySelector('#ai-models')!.innerHTML = st.models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
      el.querySelector('[data-ai-installed]')!.innerHTML = st.models.length
        ? `Installed: ${st.models.map((m) => `<button class="link-btn mono" data-ai-pick="${escapeHtml(m)}">${escapeHtml(m)}</button>`).join(', ')}`
        : '';
    } catch (e) { if (!alive || request !== statusRequest) return; box.innerHTML = `<div class="form-error">${escapeHtml((e as Error).message)}</div>`; }
  }

  async function save(changes: Record<string, unknown>, at: Element): Promise<void> {
    const request = ++saveRequest;
    ++statusRequest;   // a probe started with the old settings must not replace the new status
    try {
      const values = await p.saveSettings(changes);
      if (!alive || request !== saveRequest) return;
      showValues(values);
      const pill = at.closest('.setting')?.querySelector('.saved-pill');
      if (pill) { pill.classList.add('show'); setTimeout(() => pill.classList.remove('show'), 1200); }
      src.reset();
      refresh();
    } catch (e) { if (alive && request === saveRequest) toast((e as Error).message, { type: 'error' }); }
  }

  model.addEventListener('change', () => save({ model: model.value.trim() }, model));
  url.addEventListener('change', () => save({ url: url.value.trim() }, url));
  el.addEventListener('click', async (e) => {
    const t = e.target as Element;
    if (t.closest('[data-ai-check]')) { refresh(); return; }
    const seg = t.closest<HTMLElement>('[data-ai-length] button');
    if (seg) { save({ length: seg.dataset.v }, seg); return; }
    const kind = t.closest<HTMLButtonElement>('[data-ai-server] button');
    if (kind && !kind.disabled) { save({ server: kind.dataset.v }, kind); return; }
    const pick = t.closest<HTMLElement>('[data-ai-pick]');
    if (pick) { model.value = pick.dataset.aiPick!; save({ model: model.value }, model); return; }
    const copy = t.closest<HTMLElement>('[data-ai-copy]');
    if (copy) {
      try { await navigator.clipboard.writeText(copy.dataset.aiCopy!); toast('Copied. Paste it in Terminal.', { type: 'success' }); } catch { /* no clipboard */ }
    }
  });
  p.settings().then((v) => { if (alive && saveRequest === 0) showValues(v); });
  refresh(false);
  return () => { alive = false; };
}
