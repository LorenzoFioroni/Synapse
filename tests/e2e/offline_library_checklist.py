"""Browser checklist for offline use behind a tunnel, and the library offline (docs/offline.md).

A small proxy stands in for Cloudflare Tunnel in front of Synapse: it passes requests on, answers
502/530 as the tunnel does while Synapse is stopped, or 401 as Synapse does for a device that was
signed out. Checked: the app opens from its saved copy while the tunnel answers 502/530; changes to
papers made then (a field, tags, the trash) show at once and in every view and search, and go in
once Synapse answers, a field changed on both sides asking first; an annotation Synapse refuses
waits in Settings → Offline Use to retry or discard; a signed-out device loses its saved library
but keeps its changes, and sends them after signing in again; secrets and AI conversations are not
saved; a saved PDF answers byte ranges offline; a folder's PDFs can be kept offline; and changes
waiting survive the offline switch disappearing from localStorage.

    python tests/e2e/offline_library_checklist.py

Starts its own server on port 8878 (and the proxy on 8879) with a throw-away data folder.
"""

import asyncio
import http.server
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import requests
from playwright.async_api import async_playwright

APP = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(APP))
from tests.e2e._guard import guard  # noqa: E402

PORT = 8878
PROXY = 8879
BASE = f"http://127.0.0.1:{PORT}"  # Synapse itself (the checks change things here "meanwhile")
APPURL = f"http://127.0.0.1:{PROXY}"  # what the browser opens: through the "tunnel"
DATA = tempfile.mkdtemp(prefix="zc-offline-lib-e2e-")
PDF = APP / "tests" / "e2e" / "fixtures" / "twocolumn.pdf"
results = []

SERVER = f"""
import logging, sys, shutil
logging.getLogger('werkzeug').setLevel(logging.ERROR)  # the checks' own lines stay readable
sys.path.insert(0, {str(APP)!r})
from backend import create_app
from backend.config import Config
cfg = Config.from_env({DATA!r})
app = create_app(cfg, start_indexer=False)
s = app.extensions['synapse']
shutil.copy({str(PDF)!r}, cfg.pdf_dir / 'alpha.pdf')
folder = s.folders.create('Physics')
alpha = s.papers.create({{'title': 'Alpha paper', 'journal': 'PRA', 'year': '2021', 'item_type': 'journalArticle'}})
s.papers.add_attachment(alpha['id'], 'PDF', 'alpha.pdf', 'pdf')
s.folders.change_items([alpha['id']], add=[folder['id']])
beta = s.papers.create({{'title': 'Beta paper', 'year': '2019'}})
gamma = s.papers.create({{'title': 'Gamma paper', 'year': '2018'}})
smart = s.smart.create('Recent', 'year:2020-', 'basic')
s.settings.update({{'semantic_scholar_api_key': 'secret-key-123'}})
open({DATA!r} + '/ids.txt', 'w').write(' '.join([alpha['id'], beta['id'], gamma['id'], str(folder['id']), str(smart['id'])]))
app.run(port={PORT}, threaded=True)
"""

mode = {"now": "pass"}  # pass | 502 | 530 | 401
HOP = {
    "connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailer",
    "upgrade",
    "proxy-authorization",
    "proxy-authenticate",
}


class Tunnel(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _answer(self, status, body, ctype):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _any(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else None
        m = mode["now"]
        if m in ("502", "530"):
            return self._answer(int(m), "<html><body>Bad gateway (tunnel)</body></html>", "text/html")
        if m == "401":
            if self.path.startswith("/api/"):
                return self._answer(401, '{"error": "This device is not paired", "paired": false}', "application/json")
            return self._answer(401, "<html><body>Sign in to Synapse</body></html>", "text/html")
        # the Host header goes on as it came, as a tunnel does (Synapse compares it with the Origin)
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP}
        try:
            r = requests.request(
                self.command,
                BASE + self.path,
                headers=headers,
                data=body,
                stream=True,
                allow_redirects=False,
                timeout=60,
            )
        except Exception:
            return self._answer(502, "bad gateway", "text/plain")
        self.send_response(r.status_code)
        stream = "text/event-stream" in r.headers.get("Content-Type", "")
        for k, v in r.headers.items():
            if k.lower() in HOP or (stream and k.lower() == "content-length"):
                continue
            # no line break can reach the answer's headers (it would split them)
            self.send_header(k.replace("\r", "").replace("\n", ""), v.replace("\r", "").replace("\n", ""))
        if stream:
            self.send_header("Connection", "close")
        self.end_headers()
        try:
            for chunk in r.iter_content(8192 if not stream else 1):
                self.wfile.write(chunk)
                if stream:
                    self.wfile.flush()
                    if mode["now"] != "pass":
                        break
        except Exception:
            pass
        finally:
            r.close()
        if stream:
            self.close_connection = True

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = _any


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name + (f"  ({extra})" if extra else ""), flush=True)


API = "const { api } = await import('/js/api.js');"


async def wait_for(fn, timeout=20.0, every=0.3):
    end = time.time() + timeout
    while time.time() < end:
        v = await fn()
        if v:
            return v
        await asyncio.sleep(every)
    return await fn()


async def main():
    alpha, beta, gamma, folder, smart = Path(DATA, "ids.txt").read_text().split()
    profile = tempfile.mkdtemp(prefix="zc-offline-lib-profile-")
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(profile, headless=True)
        page = ctx.pages[0] if ctx.pages else await ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        await page.goto(APPURL + "/")
        await page.wait_for_selector("text=Alpha paper", timeout=20000)

        # Turn offline use on.
        await page.keyboard.press("Control+,")
        await page.click('.settings-nav [data-nav="offline"]')
        await page.click("#set-offline .switch")
        await page.wait_for_function(
            "() => /App and library saved/.test(document.querySelector('[data-offline-title]')?.textContent || '')",
            timeout=60000,
        )
        await page.keyboard.press("Escape")
        # AI conversations and searches are read online, but never saved.
        await page.evaluate("fetch('/api/ai/conversations').catch(() => null)")
        await page.evaluate(f"async () => {{ {API} await api.listItems({{ view: 'library', q: 'Alpha' }}); }}")
        await page.wait_for_timeout(500)
        saved = await page.evaluate(
            "caches.open('synapse-offline-v1').then((c) => c.keys()).then((k) => k.map((r) => new URL(r.url)).map((u) => u.pathname + u.search))"
        )
        check("AI conversations are not saved", not any(u.startswith("/api/ai/conversations") for u in saved))
        check("searches are not saved", not any("q=" in u for u in saved), str([u for u in saved if "q=" in u]))
        key = await page.evaluate(
            "caches.open('synapse-offline-v1').then((c) => c.match('/api/settings')).then((r) => r ? r.json() : null)"
        )
        check(
            "the saved settings have no API keys",
            key is not None and key["settings"].get("semantic_scholar_api_key") == "",
        )  # (the value itself is not printed)
        check("a paper's details are saved", f"/api/items/{alpha}" in saved)

        # A folder's PDFs, from the folder's menu.
        await page.click(f'#sidebar [data-folder="{folder}"]', button="right")
        await page.click(".menu >> text=Make Its PDFs Available Offline")
        await page.wait_for_selector('.row:has-text("Alpha paper") .pdf-dot.offline-saved', timeout=20000)
        check("a folder's PDFs can be made available offline", True)

        # The tunnel answers 502: Synapse is stopped. The app opens from its saved copy.
        mode["now"] = "502"
        bad = []
        page.on(
            "response",
            lambda r: (
                bad.append(r.url[len(APPURL) :]) if r.status == 503 and r.headers.get("x-synapse-offline") else None
            ),
        )
        await page.reload()
        ok = True
        try:
            await page.wait_for_selector("text=Alpha paper", timeout=20000)
        except Exception:
            ok = False
        check("with the tunnel answering 502, the app opens from its saved copy", ok)
        pill = await wait_for(
            lambda: page.evaluate("document.querySelector('.zc-offline-pill')?.textContent || ''"), timeout=10
        )
        check("the pill says Synapse can't be reached", "can’t be reached" in (pill or ""), pill)
        check("nothing the app needs at start is missing", not bad, "; ".join(sorted(set(bad))[:8]))

        # A note open in the editor (read from Synapse, never made available offline) when the
        # connection drops still saves (locally), and the notes search finds it offline. (Synapse
        # answers for a moment here: before any change to papers waits, so none goes in now.)
        mode["now"] = "pass"
        note = requests.post(f"{BASE}/api/notes/note", json={"title": "Train ideas"}, timeout=5).json()
        opened = await page.evaluate(f"async () => {{ {API} return (await api.getNote({note['path']!r})).hash; }}")
        mode["now"] = "502"
        saved_note = await page.evaluate(f"""async () => {{ {API}
          const r = await api.saveNote({note["path"]!r}, '# Train ideas\\n\\nwritten between stations\\n', {opened!r});
          const found = (await api.searchNotes('between stations')).results.map((x) => x.path);
          return [r.hash, found];
        }}""")
        check(
            "a note open when the connection dropped saves locally",
            str(saved_note[0]).startswith("local:"),
            str(saved_note),
        )
        check("the notes search works offline", saved_note[1] == [note["path"]], str(saved_note))

        # Changes to papers while Synapse cannot be reached.
        got = await page.evaluate(f"""async () => {{ {API}
          const it = await api.updateItem('{alpha}', {{ journal: 'PRX' }});
          await api.tagItems(['{beta}'], ['train'], []);
          await api.trash(['{gamma}']);
          const lib = (await api.listItems({{ view: 'library' }})).items.map((x) => x.title).sort();
          const trash = (await api.listItems({{ view: 'trash' }})).items.map((x) => x.title);
          const search = (await api.listItems({{ view: 'library', q: 'alpha', mode: 'basic' }})).items.map((x) => x.title);
          const tag = (await api.listItems({{ view: 'library', q: 'tag:train' }})).items.map((x) => x.title);
          const fold = (await api.listItems({{ view: 'folder:{folder}' }})).items.map((x) => x.title);
          const smartv = (await api.listItems({{ view: 'smart:{smart}' }})).items.map((x) => x.title);
          const detail = await api.getItem('{alpha}');
          return {{ journal: it.journal, lib, trash, search, tag, fold, smartv, detail: detail.journal }};
        }}""")
        check("an edit made offline answers at once", got["journal"] == "PRX", str(got))
        check(
            "the trash and the library show the change",
            got["lib"] == ["Alpha paper", "Beta paper"] and got["trash"] == ["Gamma paper"],
            str(got),
        )
        check("search works offline", got["search"] == ["Alpha paper"] and got["tag"] == ["Beta paper"], str(got))
        check(
            "folders and smart folders open offline",
            got["fold"] == ["Alpha paper"] and got["smartv"] == ["Alpha paper"],
            str(got),
        )
        check("the paper's details show the edit", got["detail"] == "PRX")

        # An annotation change Synapse will refuse (the annotation does not exist).
        res = await page.evaluate("""async () => {
          const r = await fetch('/api/annotations/does-not-exist-1', { method: 'PATCH',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ color: '#ff0000' }) });
          return r.status;
        }""")
        check("an annotation change is queued while the tunnel answers 502", res == 202, str(res))

        # Meanwhile, in Synapse: the journal changed too, the year not.
        requests.patch(f"{BASE}/api/items/{alpha}", json={"journal": "Nature"}, timeout=5)
        await page.evaluate(f"async () => {{ {API} await api.updateItem('{alpha}', {{ year: '2022' }}); }}")

        # Synapse answers again: the changes go in, the clash asks.
        mode["now"] = "pass"  # nothing is asked of the page: it notices by itself (within 15 s)
        await page.wait_for_selector(".dialog >> text=Changed in Synapse too", timeout=40000)
        check("a field changed on both sides asks", True)
        await page.click(".dialog-footer .btn:has-text('Keep mine')")
        server = []
        for _ in range(40):
            server = [requests.get(f"{BASE}/api/items/{i}", timeout=5).json() for i in (alpha, beta, gamma)]
            if (
                server[0].get("journal") == "PRX"
                and "train" in (server[1].get("tags") or [])
                and server[2].get("deleted_at")
            ):
                break
            await asyncio.sleep(0.5)
        a, b, g = server
        text = ""
        for _ in range(40):
            text = (
                requests.get(f"{BASE}/api/notes/note", params={"path": note["path"]}, timeout=5).json().get("text", "")
            )
            if "between stations" in text:
                break
            await asyncio.sleep(0.5)
        check("the note's offline edit goes in", "between stations" in text, text[:80])
        check("Keep mine puts the offline value in", a.get("journal") == "PRX", str(a.get("journal")))
        check("the field not changed in Synapse merged", str(a.get("year")) == "2022", str(a.get("year")))
        check("tags and the trash went in", "train" in (b.get("tags") or []) and bool(g.get("deleted_at")))

        # The refused annotation change waits in Settings → Offline Use, and can be discarded.
        await page.evaluate("navigator.serviceWorker.controller?.postMessage('flush')")
        await page.keyboard.press("Control+,")
        await page.click('.settings-nav [data-nav="offline"]')
        row = page.locator('[data-offline-row^="anno:"]')

        async def refused_listed():
            await page.evaluate(
                "navigator.serviceWorker.controller?.postMessage('flush')"
            )  # rather than its 30 s retry
            return await row.count()

        found = await wait_for(refused_listed, timeout=40, every=2)
        check(
            "a refused annotation change is listed with Retry and Discard",
            found == 1 and await row.locator("text=Discard").count() == 1,
        )
        if found:
            await row.locator("text=Discard").click()
            gone = await wait_for(lambda: _zero(page), timeout=10)
            check("Discard forgets it", gone)
        await page.keyboard.press("Escape")

        # A byte range of a saved PDF, offline.
        await ctx.set_offline(True)
        rng = await page.evaluate("""async () => {
          const r = await fetch('/pdfs/alpha.pdf', { headers: { Range: 'bytes=0-99' } });
          return [r.status, (await r.arrayBuffer()).byteLength, r.headers.get('Content-Range')];
        }""")
        check("a saved PDF answers a byte range offline", rng[0] == 206 and rng[1] == 100, str(rng))
        await ctx.set_offline(False)

        # The offline switch disappears from localStorage while a change waits: nothing is lost.
        mode["now"] = "530"
        await page.evaluate(f"async () => {{ {API} await api.tagItems(['{beta}'], ['kept'], []); }}")
        await page.evaluate("localStorage.removeItem('zc.offline')")
        await page.reload()
        await page.wait_for_selector("text=Alpha paper", timeout=20000)
        back = await wait_for(lambda: page.evaluate("localStorage.getItem('zc.offline') === '1'"), timeout=10)
        check("with a change waiting, offline use turns itself back on", back)

        # Signed out (401): the saved library goes, the change waiting stays and is sent after signing in.
        mode["now"] = "401"
        await page.goto(APPURL + "/")
        await page.wait_for_selector("text=Sign in to Synapse", timeout=10000)
        left = await wait_for(lambda: page.evaluate("caches.keys().then((k) => k.length === 0)"), timeout=10)
        check("signed out, the saved library is deleted", left)
        dbs = await page.evaluate("indexedDB.databases().then((d) => d.map((x) => x.name))")
        check("signed out, the changes made offline are kept", "synapse-offline-library" in dbs, str(dbs))
        mode["now"] = "pass"
        await page.goto(APPURL + "/")
        await page.wait_for_selector("text=Alpha paper", timeout=20000)
        tags = []
        for _ in range(60):  # sent by the save a few seconds after the app starts
            tags = requests.get(f"{BASE}/api/items/{beta}", timeout=5).json().get("tags") or []
            if "kept" in tags:
                break
            await asyncio.sleep(0.5)
        check("signed in again, the change goes in", "kept" in tags, str(tags))
        check("no page errors", not errors, "; ".join(errors[:3]))
        await ctx.close()
    shutil.rmtree(profile, ignore_errors=True)


async def _zero(page):
    return await page.locator('[data-offline-row^="anno:"]').count() == 0


if __name__ == "__main__":
    guard(PORT)
    guard(PROXY)
    proc = subprocess.Popen([sys.executable, "-c", SERVER], cwd=APP)
    tunnel = http.server.ThreadingHTTPServer(("127.0.0.1", PROXY), Tunnel)
    tunnel.handle_error = lambda *a: None  # a page closed mid-answer: not a failure of the checklist
    threading.Thread(target=tunnel.serve_forever, daemon=True).start()
    try:
        for _ in range(100):
            try:
                requests.get(BASE + "/manifest.webmanifest", timeout=1)
                break
            except Exception:
                time.sleep(0.2)
        asyncio.run(main())
    finally:
        tunnel.shutdown()
        proc.terminate()
        shutil.rmtree(DATA, ignore_errors=True)
    print(f"{sum(results)}/{len(results)} passed")
    sys.exit(0 if all(results) else 1)
