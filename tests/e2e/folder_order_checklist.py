"""Browser checklist for arranging library folders (docs/features.md): a new folder goes last, a
folder dragged onto the upper or lower edge of another goes before or after it, onto its
middle into it; Move Up, Move Down and Sort Folders Here A–Z in the folder menu; the order survives
a reload.

    python tests/e2e/folder_order_checklist.py

Starts its own server on port 8880 with a throw-away data folder. Your library is not touched.
"""

import asyncio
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
from tests.e2e._guard import guard  # noqa: E402

PORT = 8880
BASE = f"http://127.0.0.1:{PORT}"
DATA = tempfile.mkdtemp(prefix="zc-folder-order-e2e-")
results = []

SERVER = f"""
import sys
sys.path.insert(0, {str(APP)!r})
from backend import create_app
from backend.config import Config
app = create_app(Config.from_env({DATA!r}), start_indexer=False)
app.run(port={PORT}, threaded=True)
"""


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name + (f"  ({extra})" if extra else ""), flush=True)


def folder_ids():
    return {f["name"]: f["id"] for f in requests.get(f"{BASE}/api/folders", timeout=5).json()["folders"]}


async def shown(page):
    """The names of the folders in the sidebar, top to bottom, with their depth."""
    return await page.eval_on_selector_all(
        "#sidebar .side-item.folder",
        "rows => rows.map(r => '  '.repeat(Math.round(parseInt(r.style.paddingLeft) / 12)) + r.querySelector('.nm').textContent)",
    )


async def drag(page, name, onto, where):
    """Drag the folder ``name`` onto the upper edge, middle or lower edge of the folder ``onto``."""
    ids = folder_ids()
    src = page.locator(f'#sidebar [data-folder="{ids[name]}"]')
    dst = page.locator(f'#sidebar [data-folder="{ids[onto]}"]')
    box = await dst.bounding_box()
    y = {"top": 3, "middle": box["height"] / 2, "bottom": box["height"] - 3}[where]
    await src.drag_to(dst, target_position={"x": box["width"] / 2, "y": y})
    await page.wait_for_timeout(600)


async def menu(page, name, label):
    await page.click(f'#sidebar [data-folder="{folder_ids()[name]}"]', button="right")
    await page.click(f".menu >> text={label}")
    await page.wait_for_timeout(600)


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page(viewport={"width": 1300, "height": 900})
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        await page.goto(BASE + "/")
        await page.wait_for_selector("#sidebar .side-item.folder")

        check("new folders go last", await shown(page) == ["Gamma", "Alpha", "Beta"], await shown(page))
        await menu(page, "Alpha", "Sort Folders Here A–Z")
        check("Sort Folders Here A–Z", await shown(page) == ["Alpha", "Beta", "Gamma"], await shown(page))
        await drag(page, "Gamma", "Alpha", "top")
        check("dropped on a folder's upper edge it goes before it", await shown(page) == ["Gamma", "Alpha", "Beta"])
        await drag(page, "Gamma", "Beta", "bottom")
        check("dropped on a folder's lower edge it goes after it", await shown(page) == ["Alpha", "Beta", "Gamma"])
        await drag(page, "Gamma", "Alpha", "middle")
        check("dropped on a folder's middle it goes into it", await shown(page) == ["Alpha", "  Gamma", "Beta"])
        await menu(page, "Beta", "Move Up")
        check("Move Up", await shown(page) == ["Beta", "Alpha", "  Gamma"], await shown(page))
        await menu(page, "Beta", "Move Down")
        check("Move Down", await shown(page) == ["Alpha", "  Gamma", "Beta"], await shown(page))
        await menu(page, "Alpha", "Move Down")
        await page.reload()
        await page.wait_for_selector("#sidebar .side-item.folder")
        check("the order survives a reload", await shown(page) == ["Beta", "Alpha", "  Gamma"], await shown(page))
        await page.click(f'#sidebar [data-folder="{folder_ids()["Beta"]}"]', button="right")
        up = page.locator(".menu .menu-item:has-text('Move Up')")
        check("the first folder cannot move up", await up.is_disabled())
        await page.keyboard.press("Escape")
        check("no page errors", not errors, "; ".join(errors[:3]))
        await browser.close()


if __name__ == "__main__":
    guard(PORT)
    proc = subprocess.Popen([sys.executable, "-c", SERVER], cwd=APP)
    try:
        for _ in range(100):
            try:
                requests.get(BASE + "/manifest.webmanifest", timeout=1)
                break
            except Exception:
                time.sleep(0.2)
        for n in ("Gamma", "Alpha", "Beta"):
            requests.post(f"{BASE}/api/folders", json={"name": n}, timeout=5).raise_for_status()
        asyncio.run(main())
    finally:
        proc.terminate()
        shutil.rmtree(DATA, ignore_errors=True)
    print(f"{sum(results)}/{len(results)} passed")
    sys.exit(0 if all(results) else 1)
