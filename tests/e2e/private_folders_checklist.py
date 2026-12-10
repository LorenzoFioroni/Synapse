"""Browser checklist for private folders (views/privateFolders.ts, privateWatch.ts,
backend/library/private.py): Make Private… locks the folder and its paper leaves the list, clicking
the locked folder asks for the password, unlocking shows it, its PDF opens in a tab, locking
from the sidebar closes that tab and goes back to the library, another window follows, Hide While
Locked takes the folder out of the sidebar until Unlock Private Folders… in the command palette,
Settings → Library has the private folders' settings, the phone's folders menu offers to unlock, a
notes folder made private hides its notes until unlocked, and offline use keeps nothing private
(what it saved before the folder became private goes).

    python tests/e2e/private_folders_checklist.py      (SHOTS=/some/dir to save screenshots)

Starts its own server on port 8790 with a throw-away data folder; your library is not touched.
"""

import asyncio
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import requests
from playwright.async_api import async_playwright

APP = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(APP))
from tests.conftest import make_pdf  # noqa: E402
from tests.e2e._guard import guard  # noqa: E402

PORT = 8790
BASE = f"http://127.0.0.1:{PORT}"
DATA = tempfile.mkdtemp(prefix="zc-private-e2e-")
SHOTS = os.environ.get("SHOTS")
MOD = "Meta" if sys.platform == "darwin" else "Control"
results = []


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name, "" if cond else extra)


async def shot(page, name):
    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        await page.screenshot(path=f"{SHOTS}/{name}.png")


async def main():
    guard(PORT)
    srv = subprocess.Popen(
        [sys.executable, "server.py", "--port", str(PORT), "--no-browser", "--data-dir", DATA],
        cwd=APP,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    s = requests.Session()
    s.headers["Origin"] = BASE

    def api(path, method="GET", **kw):
        r = s.request(method, BASE + path, timeout=15, **kw)
        r.raise_for_status()
        return r.json() if r.content else None

    try:
        for _ in range(60):
            try:
                requests.get(BASE + "/api/settings", timeout=1)
                break
            except requests.RequestException:
                time.sleep(0.25)
        api("/api/notes/locks/password", "PUT", json={"password": "hunter22"})
        secret = api("/api/items", "POST", json={"title": "Zebracorn manuscript", "authors": "Hidden, Ann"})
        api("/api/items", "POST", json={"title": "Open quantum dynamics", "authors": "Smith, John"})
        pdf = make_pdf(Path(DATA) / "manuscript.pdf", "zebracorn")
        with open(pdf, "rb") as fh:
            s.post(
                f"{BASE}/api/items/{secret['id']}/attachments",
                files={"file": ("manuscript.pdf", fh, "application/pdf")},
            ).raise_for_status()
        folder = api("/api/folders", "POST", json={"name": "Reviews"})
        # for the notes folder and offline steps
        guest = api("/api/items", "POST", json={"title": "Wombat manuscript", "authors": "Guest, Gus"})
        pdf2 = make_pdf(Path(DATA) / "wombat.pdf", "wombat")
        with open(pdf2, "rb") as fh:
            s.post(
                f"{BASE}/api/items/{guest['id']}/attachments",
                files={"file": ("wombat.pdf", fh, "application/pdf")},
            ).raise_for_status()
        reviews2 = api("/api/folders", "POST", json={"name": "Reviews 2"})
        api("/api/items/folders", "POST", json={"ids": [guest["id"]], "add": [reviews2["id"]]})
        api("/api/notes/folder", "POST", json={"path": "Referee"})
        api("/api/notes/note", "POST", json={"path": "Referee/quokka.md", "text": "# Quokka report\n\nAccept.\n"})
        api("/api/notes/note", "POST", json={"path": "Referee/second.md", "text": "# Second round\n\nMinor.\n"})
        api("/api/items/folders", "POST", json={"ids": [secret["id"]], "add": [folder["id"]]})
        row = f'.side-item.folder[data-folder="{folder["id"]}"]'

        async with async_playwright() as pw:
            b = await pw.chromium.launch()
            ctx = await b.new_context(viewport={"width": 1400, "height": 900})
            page = await ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            # the locked folder's list (423), a wrong password (403) and a private PDF (404) are expected
            page.on(
                "console",
                lambda m: (
                    errors.append(m.text)
                    if m.type == "error" and not any(f"status of {c}" in m.text for c in (403, 404, 423))
                    else None
                ),
            )
            await page.goto(BASE + "/")
            await page.wait_for_selector(".row[data-id]")

            async def titles():
                await page.wait_for_timeout(500)
                return await page.evaluate("document.querySelector('#app')?.innerText || ''")

            # 1. Make Private… locks the folder; its paper leaves the list
            await page.click(row, button="right")
            await page.click('.menu-item:has-text("Make Private")')
            await page.wait_for_selector(".private-dialog")
            await shot(page, "make-private")
            await page.click('.dialog button:has-text("Make Private")')
            await page.wait_for_selector(f"{row}.locked")
            check("Make Private… locks the folder", True)
            check("its paper leaves the list", "Zebracorn" not in await titles())

            # 2. clicking it asks for the password; a wrong one keeps it locked, the right one opens it
            await page.click(row)
            await page.wait_for_selector(".dialog .note-locked input[type=password]")
            await shot(page, "unlock")
            await page.fill(".dialog .note-locked input[type=password]", "wrong")
            await page.press(".dialog .note-locked input[type=password]", "Enter")
            await page.wait_for_timeout(700)
            check("a wrong password keeps it locked", await page.locator(".dialog .note-locked").is_visible())
            await page.fill(".dialog .note-locked input[type=password]", "hunter22")
            await page.press(".dialog .note-locked input[type=password]", "Enter")
            await page.wait_for_selector(f".row[data-id='{secret['id']}']")
            check(
                "the right password opens the folder",
                await page.locator(f"{row}.active").count() == 1 and await page.locator(f"{row}.locked").count() == 0,
            )

            # 3. its PDF opens in a tab; locking from the sidebar closes it and goes back to the library
            await page.dblclick(f".row[data-id='{secret['id']}']")
            await page.wait_for_selector(".tab.pdf")
            await page.click(".tab.home")
            other = await ctx.new_page()  # another window of the same browser
            other.on("pageerror", lambda e: errors.append(str(e)))
            await other.goto(BASE + "/")
            await other.wait_for_selector(".row[data-id]")
            check(
                "another window shows it too (the device is unlocked)",
                await other.locator(f".row[data-id='{secret['id']}']").count() == 1,
            )
            await page.click('[data-act="lock-private"]')
            await page.wait_for_selector(f"{row}.locked")
            await page.wait_for_function("!document.querySelector('.tab.pdf')")
            check("locking closes the private PDF's tab", True)
            check("and goes back to the library without it", "Zebracorn" not in await titles())
            await other.wait_for_selector(f".row[data-id='{secret['id']}']", state="detached", timeout=5000)
            check("the other window follows", True)
            await other.close()

            # 4. Hide While Locked: gone from the sidebar until Unlock Private Folders… in the palette
            await page.click(row)
            await page.fill(".dialog .note-locked input[type=password]", "hunter22")
            await page.press(".dialog .note-locked input[type=password]", "Enter")
            await page.wait_for_selector(f"{row}:not(.locked)")
            await page.click(row, button="right")
            await page.click('.menu-item:has-text("Hide While Locked")')
            await page.wait_for_timeout(500)
            await page.keyboard.press(f"{MOD}+Shift+P")
            await page.wait_for_selector(".palette")
            await page.keyboard.type("Lock Private Folders")
            await page.click(".palette-item:has(.p-title:text-is('Lock Private Folders'))")
            await page.wait_for_selector(row, state="detached")
            check("a hidden private folder is not in the sidebar while locked", True)
            await page.keyboard.press(f"{MOD}+Shift+P")
            await page.wait_for_selector(".palette")
            await page.keyboard.type("Unlock Private")
            await page.click(".palette-item:has(.p-title:text-is('Unlock Private Folders…'))")
            await page.fill(".dialog .note-locked input[type=password]", "hunter22")
            await page.press(".dialog .note-locked input[type=password]", "Enter")
            await page.wait_for_selector(row)
            check("Unlock Private Folders… brings it back", True)
            await shot(page, "unlocked")

            # 5. Settings → Library has the private folders' settings
            await page.keyboard.press(f"{MOD}+,")
            await page.wait_for_selector('[data-key="private_lock_minutes"]', state="attached")
            check(
                "Settings → Library has Lock again after and Lock when out of sight",
                await page.locator('[data-key="private_lock_on_hide"]').count() == 1,
            )
            await page.keyboard.press("Escape")

            # 6. a phone: the folders menu offers to unlock, and the locked folder stays out
            await page.click('[data-act="lock-private"]')
            phone_ctx = await b.new_context(**pw.devices["Pixel 5"])
            phone = await phone_ctx.new_page()
            phone.on("pageerror", lambda e: errors.append(str(e)))
            await phone.goto(BASE + "/")
            await phone.wait_for_selector('[data-act="folders"]')
            await phone.locator('[data-act="folders"]').tap()
            await phone.wait_for_selector('.menu-item:has-text("Unlock Private Folders")')
            fits = await phone.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
            check(
                "on a phone the folders menu offers to unlock, without the hidden folder",
                fits
                and not await phone.evaluate(
                    "[...document.querySelectorAll('.menu-item')].some((m) => m.innerText.trim() === 'Reviews')"
                ),
            )
            await phone_ctx.close()

            # 7. a notes folder: Make Private… in the notes list; its notes go until unlocked
            await page.click('[data-act="open-notes"]')
            await page.wait_for_selector('.nt-row.folder[data-folder="Referee"]')
            nrow = '.nt-row.folder[data-folder="Referee"]'
            await page.click(nrow, button="right")
            await page.click('.menu-item:has-text("Make Private")')
            await page.click('.dialog button:has-text("Make Private")')
            await page.wait_for_selector(f"{nrow}.locked")
            check(
                "Make Private… locks a notes folder and its notes leave the list",
                await page.locator('.nt-row.note[data-path="Referee/quokka.md"]').count() == 0,
            )
            await page.click(nrow)
            await page.fill(".dialog .note-locked input[type=password]", "hunter22")
            await page.press(".dialog .note-locked input[type=password]", "Enter")
            await page.wait_for_selector(f"{nrow}:not(.locked)")
            await page.wait_for_selector('.nt-row.note[data-path="Referee/quokka.md"]')
            # one private note in a tab of its own (kept), one shown, and a typed change not saved yet
            await page.dblclick('.nt-row.note[data-path="Referee/second.md"]')
            await page.wait_for_selector('.notes-main :text("Minor.")', timeout=10000)
            await page.dblclick('.nt-row.note[data-path="Referee/quokka.md"]')
            await page.wait_for_selector('.notes-main :text("Accept.")', timeout=10000)
            await shot(page, "notes-unlocked")
            await page.click(".notes-main .cm-content")
            await page.keyboard.press(f"{MOD}+End")
            await page.keyboard.type(" Typed just before locking.")
            await page.click('.notes-tree-head [data-act="lock-private"]')
            await page.wait_for_selector(".tab.note", state="detached")
            await page.wait_for_timeout(7000)  # past the open notes' checks for changes made elsewhere
            check(
                "locking closes the private notes' tabs without asking anything",
                await page.locator(".dialog").count() == 0 and await page.locator(".tab.note").count() == 0,
                await page.evaluate(
                    "(document.querySelector('.dialog')?.innerText || '') + ' | tabs: ' + "
                    "[...document.querySelectorAll('.tab')].map((t) => t.className + ':' + t.innerText).join(', ')"
                ),
            )
            saved = (Path(DATA) / "notes" / "Referee" / "quokka.md").read_text("utf-8")
            check("what was typed just before locking was saved first", "Typed just before locking." in saved)
            unlock_note = s.get(BASE + "/api/notes/note", params={"path": "Referee/quokka.md"})
            check("the private note is locked for this device", unlock_note.status_code == 404)
            await page.click('[data-act="open-notes"]')
            await page.wait_for_selector(f"{nrow}.locked")
            check(
                "in Notes, the folder is locked and its notes are not listed",
                await page.locator('.nt-row.note[data-path^="Referee/"]').count() == 0,
            )
            # locked without this page doing it (the time ran out, or another browser of the device):
            # the open note notices it by itself, and its tab just closes too
            await page.click(nrow)
            await page.fill(".dialog .note-locked input[type=password]", "hunter22")
            await page.press(".dialog .note-locked input[type=password]", "Enter")
            await page.wait_for_selector('.nt-row.note[data-path="Referee/quokka.md"]')
            await page.dblclick('.nt-row.note[data-path="Referee/quokka.md"]')
            await page.wait_for_selector('.notes-main :text("Accept.")', timeout=10000)
            s.post(BASE + "/api/private/lock").raise_for_status()
            await page.wait_for_selector(".tab.note", state="detached", timeout=15000)
            await page.wait_for_timeout(1000)
            check(
                "locked elsewhere, the open note's tab closes without asking",
                await page.locator(".dialog").count() == 0,
            )

            # 8. offline use keeps nothing private, and forgets what it saved before
            off_ctx = await b.new_context(viewport={"width": 1400, "height": 900})
            off = await off_ctx.new_page()
            off.on("pageerror", lambda e: errors.append(str(e)))
            await off.goto(BASE + "/")
            await off.wait_for_selector(".row[data-id]")
            await off.keyboard.press(f"{MOD}+,")
            await off.click('.settings-nav [data-nav="offline"]')
            await off.click("#set-offline .switch")
            await off.wait_for_function(
                "() => /App and library saved/.test(document.querySelector('[data-offline-title]')?.textContent || '')",
                timeout=60000,
            )
            await off.keyboard.press("Escape")
            other_row = f'.side-item.folder[data-folder="{reviews2["id"]}"]'
            await off.click(other_row, button="right")
            await off.click(".menu >> text=Make Its PDFs Available Offline")
            await off.wait_for_selector(f'.row[data-id="{guest["id"]}"] .pdf-dot.offline-saved', timeout=20000)

            async def saved_text():
                return await off.evaluate(
                    r"""async () => { const c = await caches.open('synapse-offline-v1'); const out = [];
                    for (const r of await c.keys()) { const u = new URL(r.url);
                      out.push(u.pathname + u.search);
                      if (!/\.pdf$|\/pdfs\//.test(u.pathname)) out.push(await (await c.match(r)).text()); }
                    return out.join('\n'); }"""
                )

            check("before: the paper is saved for offline use", "Wombat" in await saved_text())
            # unlock on this device, then make its folder private: the copies saved before go at once
            await off.keyboard.press(f"{MOD}+Shift+P")
            await off.wait_for_selector(".palette")
            await off.keyboard.type("Unlock Private")
            await off.click(".palette-item:has(.p-title:text-is('Unlock Private Folders…'))")
            await off.fill(".dialog .note-locked input[type=password]", "hunter22")
            await off.press(".dialog .note-locked input[type=password]", "Enter")
            await off.wait_for_selector(".side-item.folder.private:not(.locked)")
            await off.click(other_row, button="right")
            await off.click('.menu-item:has-text("Make Private")')
            await off.click('.dialog button:has-text("Make Private")')
            await off.wait_for_selector(f"{other_row}.private:not(.locked)")
            await off.wait_for_timeout(500)
            await off.evaluate("import('/js/offlineSync.js').then((m) => m.syncOffline())")
            await off.wait_for_timeout(1000)
            text = await saved_text()
            check(
                "unlocked, a private paper, its details and its PDF are not kept offline",
                "Wombat" not in text and f"/api/items/{guest['id']}" not in text and "wombat.pdf" not in text,
                text[:300],
            )
            check(
                "nor are notes of a private notes folder",
                "quokka" not in text.lower(),
            )
            await off_ctx.close()
            check("no JavaScript errors", not errors, str(errors[:3]))
            await b.close()
    finally:
        srv.kill()
    print(f"\n{sum(results)}/{len(results)} passed")
    sys.exit(0 if all(results) else 1)


asyncio.run(main())
