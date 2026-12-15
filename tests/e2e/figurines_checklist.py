"""Browser checklist for Author Figurines' page, entirely offline: the shelf by rarity with the
review banner, a locked figurine shown as its silhouette (or a question mark without one), the
card of an unlocked one with its papers and the notes citing them, the milestones, both themes'
tokens, and the page on a phone."""

import asyncio
import json
import os
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

import requests
from playwright.async_api import async_playwright

APP = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(APP))
from tests.e2e._guard import guard  # noqa: E402

PORT = 8881
BASE = f"http://127.0.0.1:{PORT}"
PID = "author-figurines"
SHOTS = os.environ.get("SHOTS")  # a folder for screenshots, when set
results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (f"  {detail}" if detail and not ok else ""), flush=True)


def png(w, h, pixel):
    """A small RGB PNG, ``pixel(x, y)`` → (r, g, b)."""
    rows = b"".join(b"\x00" + b"".join(bytes(pixel(x, y)) for x in range(w)) for y in range(h))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(rows))
        + chunk(b"IEND", b"")
    )


def figure_png():
    return png(118, 138, lambda x, y: (200 - y, 140 + x // 4, 120))


def silhouette_png():
    # the figure on a green screen: a head and shoulders in colour on green
    def px(x, y):
        head = (x - 59) ** 2 + (y - 50) ** 2 < 28**2
        body = y > 85 and abs(x - 59) < 20 + (y - 85)
        return (200, 150, 120) if head or body else (0, 255, 0)

    return png(118, 138, px)


async def shot(page, name):
    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        await page.screenshot(path=f"{SHOTS}/{name}.png")


async def wait_for(fn, timeout=8.0):
    end = time.time() + timeout
    while time.time() < end:
        if await fn():
            return True
        await asyncio.sleep(0.1)
    return False


def seed(data: Path, item_id: str):
    folder = data / "plugin-data" / PID
    for sub in ("figures", "silhouettes"):
        (folder / sub).mkdir(parents=True, exist_ok=True)
    (folder / "figures" / "one-a.png").write_bytes(figure_png())
    (folder / "figures" / "two-b.png").write_bytes(figure_png())
    (folder / "figures" / "three-c.png").write_bytes(figure_png())
    (folder / "silhouettes" / "two-b.png").write_bytes(silhouette_png())
    now = "2026-12-14T03:30:00+00:00"
    quest = json.dumps({"kind": "map", "goal": 3, "baseline": []})
    rows = [
        # key, name, rank, rarity, status, figure, silhouette, unlocked_at, frame, papers
        ("one|a", "Ada One", 1, "legendary", "made", "one-a.png", None, now, "gold", [item_id]),
        ("two|b", "Bo Two", 2, "epic", "made", "two-b.png", "two-b.png", None, None, []),
        ("three|c", "Cy Three", 5, "rare", "made", "three-c.png", None, None, None, []),
        ("four|d", "Di Four", 8, "common", "confirmed", None, None, None, None, []),
        ("five|e", "Ed Five", 9, "rare", "review", None, None, None, None, []),
    ]
    db = sqlite3.connect(folder / "figurines.sqlite")
    with db:
        for key, name, rank, rarity, status, fig, sil, unlocked, frame, papers in rows:
            db.execute(
                "INSERT INTO authors (key, name, rank, rarity, status, figure, silhouette, unlocked_at, frame,"
                " papers, picked_at, updated_at, made_at, quest, notified, institution, citations)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, 'Example University', 1200)",
                (
                    key,
                    name,
                    rank,
                    rarity,
                    status,
                    fig,
                    sil,
                    unlocked,
                    frame,
                    json.dumps(papers),
                    now,
                    now,
                    now if fig else None,
                    quest,
                ),
            )
    db.close()


async def main():
    guard(PORT)
    with tempfile.TemporaryDirectory(prefix="synapse-figurines-") as tmp:
        data = Path(tmp)
        server = subprocess.Popen(
            [sys.executable, "server.py", "--port", str(PORT), "--no-browser", "--data-dir", str(data)],
            cwd=APP,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        s = requests.Session()
        try:
            for _ in range(100):
                try:
                    s.get(BASE + "/api/settings", timeout=1).raise_for_status()
                    break
                except requests.RequestException:
                    time.sleep(0.1)
            item = s.post(BASE + "/api/items", json={"title": "Ising chain dynamics", "year": 2019}, timeout=5).json()
            note = s.post(BASE + "/api/notes/note", json={"title": "Reading list"}, timeout=5).json()
            s.put(
                BASE + "/api/notes/note",
                json={"path": note["path"], "text": f"See [@{item['citation_key']}].", "hash": note["hash"]},
                timeout=5,
            ).raise_for_status()
            # no web search and no LocalAI here: nothing is looked for while the page is checked
            s.put(BASE + f"/api/plugin-host/{PID}/settings", json={"web_search": "none"}, timeout=5)
            s.post(BASE + f"/api/plugin-host/{PID}/enable", timeout=10).raise_for_status()
            for _ in range(100):
                if (data / "plugin-data" / PID / "figurines.sqlite").is_file():
                    break
                time.sleep(0.1)
            time.sleep(0.5)
            seed(data, item["id"])

            async with async_playwright() as p:
                browser = await p.chromium.launch()
                try:
                    errors = []
                    page = await browser.new_page(viewport={"width": 1300, "height": 900})
                    page.on("pageerror", lambda e: errors.append(str(e)))
                    await page.goto(BASE)
                    entry = f'#sidebar [data-page="{PID}.shelf"]'
                    check("the page has a sidebar entry", await wait_for(lambda: page.is_visible(entry), 15))
                    check(
                        "… with the count of authors to review",
                        await wait_for(
                            lambda: page.evaluate(f"(document.querySelector('{entry}')?.innerText || '').includes('1')")
                        ),
                    )
                    await page.click(entry)
                    await page.wait_for_selector(".fg-shelf")
                    shelves = await page.eval_on_selector_all(".fg-shelf h3", "els => els.map(e => e.textContent)")
                    check("shelves by rarity", shelves == ["Legendary", "Epic", "Rare and common"], shelves)
                    check(
                        "the review banner leads to the photos",
                        "Ed Five" in await page.locator(".fg-banner").inner_text(),
                    )
                    check(
                        "an unlocked figurine shows its portrait",
                        await page.locator('[data-fg-open="one|a"] .fg-bust img').count() == 1,
                    )
                    check(
                        "a locked one shows its silhouette, keyed out of the model's green screen",
                        await wait_for(lambda: page.locator('[data-fg-open="two|b"] img.fg-sil').count()),
                    )
                    check(
                        "… or a question mark without one",
                        await page.locator('[data-fg-open="three|c"] .fg-q').inner_text() == "?",
                    )
                    note_text = await page.locator('[data-fg-open="three|c"] .fg-note').inner_text()
                    check("… with its quest", "references" in note_text.lower() and "0/3" in note_text, note_text)
                    check(
                        "one being made tonight cannot be opened",
                        await page.locator('[data-fg-open="four|d"]').is_disabled(),
                    )
                    check(
                        "the header counts unlocked figurines",
                        "1 of 3 unlocked" in await page.locator("[data-fg-sub]").inner_text(),
                    )
                    await shot(page, "figurines-shelf")

                    await page.click('[data-fg-open="one|a"]')
                    await page.wait_for_selector(".fg-modal .fg-card")
                    check(
                        "the card lists their papers",
                        await wait_for(lambda: page.locator(".fg-modal [data-fg-item]").count()),
                    )
                    check(
                        "… and the notes citing them",
                        await page.locator(".fg-modal [data-fg-note]").inner_text() == "Reading list",
                    )
                    await shot(page, "figurines-card")
                    check(
                        "… unlocked, with its frame",
                        "gold frame" in (await page.locator(".fg-modal .fg-badges").inner_text()).lower(),
                    )
                    await page.keyboard.press("Escape")
                    check(
                        "Escape closes the card",
                        await wait_for(lambda: page.evaluate("!document.querySelector('.fg-modal')")),
                    )
                    await page.click('[data-fg-open="one|a"]')
                    await page.click(".fg-modal [data-fg-note]")
                    check(
                        "a note in the card opens in Notes",
                        await wait_for(
                            lambda: page.evaluate(
                                "!document.querySelector('.fg-modal') && document.body.dataset.workspace !== 'page'"
                            )
                        ),
                    )
                    await page.click(entry)
                    await page.click('[data-fg-tab="milestones"]')
                    check(
                        "the milestones tab lists them", await wait_for(lambda: page.locator(".fg-milestone").count())
                    )
                    await page.click('[data-fg-tab="shelf"]')
                    await page.wait_for_selector(".fg-shelf")
                    await page.click("[data-fg-review]")
                    check(
                        "Settings has one Make Now for every photo picked",
                        await wait_for(lambda: page.locator("[data-fg-makerow]:not([hidden])").count())
                        and await page.locator("button[data-fg-now]").count() == 1,
                    )
                    listed = await page.eval_on_selector_all(
                        ".fg-author .s-title", "els => els.map(e => e.firstChild.textContent.trim())"
                    )
                    check("Settings lists only the authors waiting for the user", listed == ["Ed Five"], listed)
                    summary = await page.locator("[data-fg-summary]").inner_text()
                    check("… and sums up the rest of the collection", "1 unlocked" in summary, summary)
                    check(
                        "… with Don't know them next to the photos",
                        await page.locator('.fg-author [data-fg-act="unknown"]').count() == 1,
                    )
                    await page.locator("[data-fg-summary]").scroll_into_view_if_needed()
                    await page.set_viewport_size({"width": 1300, "height": 1500})
                    await shot(page, "figurines-settings")
                    await page.set_viewport_size({"width": 1300, "height": 900})
                    await page.keyboard.press("Escape")
                    await page.click(entry)
                    await page.wait_for_selector(".fg-shelf")
                    await page.evaluate("document.documentElement.dataset.theme = 'dark'")
                    check("the dark theme keeps the shelf legible", await page.locator(".fg-name").first.is_visible())
                    check("no page errors on the desktop", not errors, errors)

                    ctx = await browser.new_context(**p.devices["Pixel 5"])
                    phone = await ctx.new_page()
                    perrors = []
                    phone.on("pageerror", lambda e: perrors.append(str(e)))
                    await phone.goto(BASE)
                    await phone.wait_for_selector("#phone", timeout=15000)
                    await phone.locator('[data-slot="plugins"]').tap()
                    await phone.locator(f'.ph-dest[data-dest="page:{PID}.shelf"]').tap()
                    await phone.wait_for_selector(".fg-shelf")
                    box = await phone.evaluate("({ w: innerWidth, s: document.documentElement.scrollWidth })")
                    check("a phone shows the shelf, with no sideways overflow", box["s"] <= box["w"], box)
                    left = await phone.evaluate("document.querySelector('.fg-shelf h3').getBoundingClientRect().left")
                    check("… with a margin at the sides", left >= 12, left)
                    await shot(phone, "figurines-phone-shelf")
                    await phone.locator('[data-fg-open="one|a"]').tap()
                    check(
                        "… and the card as a screen of its own",
                        await wait_for(lambda: phone.locator(".ph-screen:not([hidden]) .fg-card").count()),
                    )
                    await asyncio.sleep(0.6)  # the screen slides in
                    box = await phone.evaluate("({ w: innerWidth, s: document.documentElement.scrollWidth })")
                    check("… which fits the phone's width", box["s"] <= box["w"], box)
                    await shot(phone, "figurines-phone-card")
                    check("no page errors on the phone", not perrors, perrors)
                    await ctx.close()
                finally:
                    await browser.close()
        finally:
            server.terminate()
            server.wait(timeout=10)
    print(f"{sum(results)}/{len(results)} checks passed")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
