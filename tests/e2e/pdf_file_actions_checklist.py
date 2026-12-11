"""Browser checklist for downloading and printing PDFs: the viewer's Download and Print buttons,
Cmd/Ctrl+P in the viewer and in the app while a PDF tab is shown (the PDF is printed, never the
app's page), and the Download button of the item pane's attachment rows.

    python tests/e2e/pdf_file_actions_checklist.py      (SHOTS=/some/dir to save screenshots)

Starts its own server on port 8879 with a throw-away data folder; your library is not touched.
Printing is checked up to the hidden frame that holds the PDF: a headless browser has no print
dialog, and the page's own print() must not run.
"""

import asyncio
import os
import shutil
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

PORT = 8879
BASE = f"http://127.0.0.1:{PORT}"
DATA = tempfile.mkdtemp(prefix="zc-pdf-actions-e2e-")
SHOTS = os.environ.get("SHOTS")
MOD = "Meta" if sys.platform == "darwin" else "Control"
results = []

# Counts print() calls on every window: the page's own print would print the app.
COUNT_PRINTS = """
(() => {
  window.__prints = 0;
  window.print = () => { window.__prints++; };
})();
"""


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name, extra)


async def shot(page, name):
    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        await page.screenshot(path=f"{SHOTS}/{name}.png")


async def wait_for(fn, timeout=8):
    end = time.time() + timeout
    while time.time() < end:
        if await fn():
            return True
        await asyncio.sleep(0.15)
    return False


def setup():
    item = requests.post(
        f"{BASE}/api/items", json={"authors": "Doe, Jane", "title": "Printing: a study", "year": 2024}
    ).json()
    pdf = make_pdf(Path(DATA) / "up-paper.pdf", "paper")
    with open(pdf, "rb") as fh:
        att = requests.post(
            f"{BASE}/api/items/{item['id']}/attachments", files={"file": ("paper.pdf", fh, "application/pdf")}
        ).json()["attachments"][0]
    return item, att, pdf.read_bytes()


async def print_frame(frame):
    """The hidden frame fileActions.ts prints from: its blob URL, or None."""
    return await frame.evaluate(
        "() => { const f = [...document.querySelectorAll('iframe')].find((x) => x.src.startsWith('blob:'));"
        " return f ? f.src : null; }"
    )


async def blob_bytes(frame, url):
    return await frame.evaluate("async (u) => Array.from(new Uint8Array(await (await fetch(u)).arrayBuffer()))", url)


async def main():
    guard(PORT)
    env = dict(os.environ, SYNAPSE_DATA_DIR=DATA)
    srv = subprocess.Popen(
        [sys.executable, "server.py", "--port", str(PORT), "--no-browser"],
        cwd=APP,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1.5)
    try:
        item, att, original = setup()
        async with async_playwright() as p:
            b = await p.chromium.launch()
            ctx = await b.new_context(viewport={"width": 1440, "height": 950}, accept_downloads=True)
            await ctx.add_init_script(COUNT_PRINTS)
            page = await ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))

            # 1. The viewer on its own (a browser tab, or a window of its own)
            file = requests.utils.quote(f"/pdfs/{att['url']}", safe="")
            await page.goto(
                f"{BASE}/viewer.html?file={file}&title={requests.utils.quote(item['title'])}&att={att['id']}"
            )
            await page.wait_for_function("() => !!(window.zcViewer && window.zcViewer.pdfDoc)")
            check(
                "viewer has Download and Print buttons",
                await page.locator("#pdf-download").is_visible() and await page.locator("#pdf-print").is_visible(),
            )
            await shot(page, "viewer-toolbar")
            async with page.expect_download() as dl:
                await page.click("#pdf-download")
            d = await dl.value
            saved = Path(await d.path()).read_bytes()
            check(
                "Download saves the PDF named after its title",
                d.suggested_filename == "Printing a study.pdf",
                d.suggested_filename,
            )
            check("downloaded bytes are the original file", saved == original, f"{len(saved)} vs {len(original)}")

            await page.click("#pdf-print")
            check("Print loads the PDF into a hidden frame", await wait_for(lambda: print_frame(page)))
            url = await print_frame(page)
            check("the printed frame holds the original PDF", url and bytes(await blob_bytes(page, url)) == original)
            check("Print does not print the viewer's page", await page.evaluate("() => window.__prints") == 0)

            await page.evaluate("() => document.querySelectorAll('iframe').forEach((f) => f.remove())")
            await page.locator("#pdf-container").click()
            await page.keyboard.press(f"{MOD}+p")
            check(f"{MOD}+P in the viewer prints the PDF", await wait_for(lambda: print_frame(page)))
            check(f"{MOD}+P in the viewer does not print its page", await page.evaluate("() => window.__prints") == 0)

            # 2. The app: a PDF in one of its tabs, with the keyboard in the app's own page
            await page.goto(BASE)
            await page.wait_for_selector(f'.row[data-id="{item["id"]}"]')
            await page.click(f'.row[data-id="{item["id"]}"]')
            btn = page.locator(f'[data-att-download="{att["id"]}"]')
            check("item pane attachment row has a Download button", await wait_for(lambda: btn.is_visible()))
            await shot(page, "item-pane")
            async with page.expect_download() as dl:
                await btn.click()
            d = await dl.value
            check(
                "attachment Download saves the file with its name",
                d.suggested_filename == "paper.pdf",
                d.suggested_filename,
            )
            check("attachment download is the original file", Path(await d.path()).read_bytes() == original)

            await page.locator(f'[data-att-menu="{att["id"]}"]').click()
            check(
                "attachment menu offers Download",
                await wait_for(lambda: page.get_by_role("menuitem", name="Download").count())
                or await page.locator(".menu-item", has_text="Download").count() > 0,
            )
            await page.keyboard.press("Escape")

            await page.dblclick(f'.row[data-id="{item["id"]}"]')
            viewer_frame = None

            async def pdf_tab():
                nonlocal viewer_frame
                viewer_frame = next((f for f in page.frames if "viewer.html" in f.url), None)
                return viewer_frame and await viewer_frame.evaluate(
                    "() => !!(window.zcViewer && window.zcViewer.pdfDoc)"
                )

            check("the PDF opens in an app tab", await wait_for(pdf_tab, 12))
            if viewer_frame:
                await page.evaluate(
                    "() => { document.activeElement && document.activeElement.blur(); document.body.focus(); }"
                )
                await page.keyboard.press(f"{MOD}+p")
                check(
                    f"{MOD}+P in the app prints the PDF of the shown tab",
                    await wait_for(lambda: print_frame(viewer_frame)),
                )
                check(f"{MOD}+P in the app does not print the app", await page.evaluate("() => window.__prints") == 0)
                await shot(page, "app-tab")

            check("no page errors", not errors, "; ".join(errors[:3]))
            await b.close()
    finally:
        srv.terminate()
        srv.wait(5)
        shutil.rmtree(DATA, ignore_errors=True)
    print(f"{sum(results)}/{len(results)} checks passed")
    sys.exit(0 if all(results) else 1)


if __name__ == "__main__":
    asyncio.run(main())
