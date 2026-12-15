"""Author Figurines: every few days, the most influential authors of the library not yet collected,
each with candidate portrait photos for the user to pick from; the night after they pick one, the
figurine's portrait is made from it (portrait.py).

A run, at most once every ``every_days``:
1. rank the library's authors (ranking.py), leaving out the user's own names and the "never"
   list; their place sets their rarity (top 5 % legendary, then 15 % epic, 30 % rare, the rest
   common), counting the authors picked before;
2. choose the rarity of the next author so that each comes in turn in those shares
   (``ranking.next_rarity``), and ask OpenAlex who the 30 best not picked yet of that rarity are,
   mixing in their citations;
3. down that list, look for photos (photos.py) until one has some, and again until ``per_run``
   authors do; those without any are recorded as "no photo" (the user can add one).

An author's status: review (photos to pick from) → confirmed (picked; waits for the night) → made.
no_photo: nothing found, or none was right (the user can add a photo); rejected: skipped or the
wrong person, never picked again.

The SerpApi key is kept in the plugin's own data, never in its settings, and is never sent back to
the app: the settings answer to every paired device.
"""

from __future__ import annotations

import base64
import binascii
import json
from datetime import datetime, timedelta, timezone

from backend.plugins import HttpError, Plugin, PluginError

from . import achievements, identity, photos, portrait, ranking
from .store import SCHEMA

TOP = 30  # candidates of one rarity asked of OpenAlex
TRIES_PER_PICK = 3  # authors looked at for each one wanted, at most


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def activate(plugin: Plugin) -> None:
    db = plugin.storage.sqlite("figurines", migrations=SCHEMA)
    state = plugin.storage.json("state")
    secrets = plugin.storage.json("secrets")
    photo_dir = plugin.storage.dir / "photos"
    prepared_dir = plugin.storage.dir / "prepared"  # the picked photo, cropped to portrait.SIZE
    figure_dir = plugin.storage.dir / "figures"
    silhouette_dir = plugin.storage.dir / "silhouettes"  # what the shelf shows while a figure is locked

    def serpapi_key() -> str | None:
        if plugin.settings.get("web_search") != "serpapi":
            return None
        return secrets.get("serpapi_key") or None

    # A photo the user added before version 0.4 was kept only cropped (prepared/): list it as theirs.
    for row in db.query(
        "SELECT key FROM authors WHERE status IN ('confirmed', 'made')"
        " AND key NOT IN (SELECT author FROM photos WHERE chosen = 1)"
    ):
        picked = prepared_dir / f"{photos.file_stem(row['key'])}.jpg"
        if picked.is_file():
            photo_dir.mkdir(parents=True, exist_ok=True)
            name = f"{photos.file_stem(row['key'])}-upload.jpg"
            (photo_dir / name).write_bytes(picked.read_bytes())
            with db.session() as c:
                c.execute(
                    "INSERT INTO photos (author, source, file, chosen) VALUES (?, 'upload', ?, 1)", (row["key"], name)
                )

    def leave_out() -> set[str]:
        """The user's own names and the "never" list: not candidates at all."""
        names = list(plugin.settings.get("own_names") or []) + list(plugin.settings.get("never") or [])
        keys = {ranking.key_of_display(n) for n in names if isinstance(n, str)}
        return {k for k in keys if k}

    def snapshot() -> tuple[achievements.Snapshot, dict]:
        """What the library and notes look like now, and the stored citation graph."""
        graph = plugin.library.citation_graph()
        cites = sorted(
            {
                (str(link.get("source") or ""), str(link["target"]).lower())
                for link in plugin.notes.links()
                if link.get("kind") == "cite" and link.get("target")
            }
        )
        try:
            done = sum(1 for t in plugin.tasks.records.list() if t.get("status") == "done")
        except Exception:  # noqa: BLE001 - tasks are optional: the milestone just waits
            done = None
        snap = achievements.Snapshot(
            items=plugin.library.items(),
            cites=cites,
            fetched=set(graph.get("fetched") or []),
            annotations=plugin.library.annotation_counts(),
            tasks_done=done,
            note_days={r["day"] for r in db.query("SELECT day FROM note_days")},
        )
        return snap, graph

    def run(extra: int = 0) -> dict:
        """One run (see the module's text); ``extra``: that many authors, a milestone's reward,
        outside the schedule. Returns what it picked."""
        started = _now()
        snap, graph = snapshot()
        items = snap.items
        cited = {n["item_id"]: n.get("cited_by_library", 0) for n in graph.get("nodes", []) if n.get("item_id")}
        note_cites: dict[str, int] = {}
        for _, k in snap.cites:
            note_cites[k] = note_cites.get(k, 0) + 1
        # Everyone the user likely knows, the authors already picked included, sets the rarity
        # bands: an author's rarity is their place in that pool, whatever was picked before.
        annotated = set(snap.annotations)
        by_key = {str(i.get("citation_key") or "").casefold(): i["id"] for i in items if i.get("citation_key")}
        paper_notes = {by_key[k] for n in plugin.notes.list() if (k := str(n.get("paper") or "").casefold()) in by_key}
        everyone = ranking.familiar(ranking.candidates(items, cited, note_cites, leave_out(), annotated, paper_notes))
        total = len(everyone)
        for i, person in enumerate(everyone):
            person["rank"] = i + 1
            person["rarity"] = ranking.rarity(i + 1, total)
        rows = db.query("SELECT key, rarity, status FROM authors")
        taken = {r["key"]: r["rarity"] for r in rows}
        collected: dict[str, int] = {}
        for r in rows:  # the odds count only what stayed in the collection
            if r["status"] != "rejected":
                collected[r["rarity"]] = collected.get(r["rarity"], 0) + 1
        want = extra or int(plugin.settings.get("per_run") or 2)
        key = serpapi_key()
        picked: list[str] = []
        notes: list[str] = []
        institutions: dict[str, str | None] = {}
        tries = 0
        while len(picked) < want and tries < want * TRIES_PER_PICK:
            available = [p for p in everyone if p["key"] not in taken]
            band = ranking.next_rarity(collected, {p["rarity"] for p in available})
            if not band:
                break
            # the most influential of that rarity, with their citations worldwide mixed in
            pool = [p for p in available if p["rarity"] == band][:TOP]
            works = identity.works_by_doi(plugin.http, [p["doi"] for c in pool for p in c["papers"][:5] if p["doi"]])
            for person in pool:
                person.update(identity.resolve(plugin.http, person, works, institutions))
            for person in ranking.final_scores(pool)[:TRIES_PER_PICK]:
                if tries >= want * TRIES_PER_PICK:
                    break
                tries += 1
                taken[person["key"]] = band
                if person.get("ambiguous"):
                    notes.append(f"{person['name']}: their papers point at two different people")
                    continue
                try:
                    found = photos.find(plugin.http, person, person, photo_dir, key)
                except PluginError as e:  # the search key was refused: say so, keep the Wikimedia part
                    notes.append(str(e))
                    key = None
                    found = photos.find(plugin.http, person, person, photo_dir, None)
                nth = len(db.query("SELECT key FROM authors"))
                quest = achievements.new_quest(person["key"], nth, snap, band)
                save_author(person, found, quest=quest)
                collected[band] = collected.get(band, 0) + 1
                if found:
                    picked.append(person["key"])
                    break
        with db.session() as c:
            c.execute(
                "INSERT INTO runs (started_at, finished_at, picked, note) VALUES (?, ?, ?, ?)",
                (started, _now(), json.dumps(picked), "; ".join(notes)),
            )
        if not extra:
            state.set("last_run", started)
        plugin.log.info("Run done: %d authors with photos, %d without", len(picked), len(notes))
        return {"picked": picked, "notes": notes}

    def save_author(person: dict, found: list[dict], *, quest: dict) -> None:
        now = _now()
        with db.session() as c:
            c.execute(
                "INSERT OR REPLACE INTO authors (key, name, openalex, orcid, wikidata, institution, inst_domain,"
                " personal, citations, h_index, score, rank, rarity, papers, status, picked_at, updated_at, quest)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    person["key"],
                    person["name"],
                    person.get("openalex"),
                    person.get("orcid"),
                    person.get("wikidata"),
                    person.get("institution"),
                    person.get("inst_domain"),
                    person["personal"],
                    person.get("citations"),
                    person.get("h_index"),
                    person.get("score", 0),
                    person["rank"],
                    person["rarity"],
                    json.dumps([p["id"] for p in person["papers"]]),
                    "review" if found else "no_photo",
                    now,
                    now,
                    json.dumps(quest),
                ),
            )
            for row in found:
                c.execute(
                    "INSERT INTO photos (author, source, match, file, page_url, image_url, license, license_url,"
                    " artist, width, height) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        person["key"],
                        row["source"],
                        row.get("match", ""),
                        row["file"],
                        row.get("page_url", ""),
                        row.get("image_url", ""),
                        row.get("license", ""),
                        row.get("license_url", ""),
                        row.get("artist", ""),
                        row.get("width"),
                        row.get("height"),
                    ),
                )

    def due() -> bool:
        last = state.get("last_run")
        if not last:
            return True
        days = int(plugin.settings.get("every_days") or 7)
        return datetime.now(timezone.utc) - datetime.fromisoformat(last) >= timedelta(days=days)

    @plugin.job("run", retries=2)
    def run_job(extra: int = 0, milestone: str = "") -> None:
        run(extra)
        if milestone:  # the milestone's extra author came: given
            with db.session() as c:
                c.execute("UPDATE milestones SET used = 1 WHERE id = ?", (milestone,))

    @plugin.schedule("check", every="1h")
    def check() -> None:
        if due():
            plugin.jobs.enqueue("run", key="run")
        plugin.jobs.enqueue("evaluate", key="evaluate")

    # ------------------------------------------------------------------ quests and milestones
    @plugin.job("evaluate", retries=1)
    def evaluate() -> None:
        """Bring quests and milestones up to date; unlock what is earned."""
        snap, _ = snapshot()
        now = _now()
        authors = db.query("SELECT * FROM authors WHERE status != 'rejected' AND unlocked_at IS NULL")
        with db.session() as c:
            for nth, a in enumerate(authors):
                if not a["quest"]:
                    # picked before quests existed (an earlier version): give it one now
                    quest = achievements.new_quest(a["key"], nth, snap, a["rarity"])
                    c.execute("UPDATE authors SET quest = ? WHERE key = ?", (json.dumps(quest), a["key"]))
                else:
                    quest = json.loads(a["quest"])
                    if not quest.get("sized"):  # given before quests grew with rarity
                        quest = achievements.resize_quest(a["key"], quest, a["rarity"], snap)
                        c.execute("UPDATE authors SET quest = ? WHERE key = ?", (json.dumps(quest), a["key"]))
                progress = achievements.quest_progress(a["key"], quest, snap)
                unlock = progress >= quest.get("goal", 1) and a["status"] == "made"
                c.execute(
                    "UPDATE authors SET quest_progress = ?, unlocked_at = ? WHERE key = ?",
                    (progress, now if unlock else None, a["key"]),
                )
        values = achievements.milestone_values(snap, db.query("SELECT * FROM authors"))
        earned = {r["id"] for r in db.query("SELECT id FROM milestones")}
        for m in achievements.MILESTONES:
            if m.id in earned or values.get(m.id, 0) < m.goal:
                continue
            with db.session() as c:
                c.execute("INSERT INTO milestones (id, earned_at, reward) VALUES (?, ?, ?)", (m.id, now, m.reward))
            plugin.log.info("Milestone earned: %s", m.title)
        # Extra authors earned and not given yet: a run that failed (no network, say) is tried
        # again, at most once a day, so a failing search does not spend the photo search's quota.
        tried = dict(state.get("extra_tried") or {})
        for row in db.query("SELECT id FROM milestones WHERE reward = 'extra' AND used = 0"):
            last = tried.get(row["id"])
            if last and datetime.fromisoformat(last) > datetime.now(timezone.utc) - timedelta(days=1):
                continue
            tried[row["id"]] = now
            plugin.jobs.enqueue("run", 1, row["id"], key=f"extra-{row['id']}")
        state.set("extra_tried", tried)

    @plugin.on("note.saved")
    def note_saved(event: dict) -> None:
        if event.get("by") == "app":  # the user's own writing, not Claude's edits
            with db.session() as c:
                c.execute(
                    "INSERT OR IGNORE INTO note_days (day) VALUES (?)",
                    (datetime.now().astimezone().date().isoformat(),),
                )
        plugin.jobs.enqueue("evaluate", key="evaluate", delay=5)

    @plugin.on("item.added")
    def item_added(event: dict) -> None:
        plugin.jobs.enqueue("evaluate", key="evaluate", delay=5)

    # ------------------------------------------------------------------ routes
    @plugin.route("/status")
    def status():
        authors = db.query("SELECT * FROM authors ORDER BY picked_at DESC, rank")
        by_author: dict[str, list[dict]] = {}
        for p in db.query("SELECT * FROM photos ORDER BY id"):
            by_author.setdefault(p["author"], []).append(
                {
                    k: p[k]
                    for k in ("id", "source", "match", "file", "page_url", "license", "license_url", "artist", "chosen")
                }
            )
        for a in authors:
            a["papers"] = json.loads(a["papers"])
            a["photos"] = by_author.get(a["key"], [])
            quest = json.loads(a.pop("quest") or "null")
            a["quest"] = (
                {"text": achievements.quest_text(quest), "goal": quest.get("goal", 1), "progress": a["quest_progress"]}
                if quest
                else None
            )
        jobs = {j["name"] for j in plugin.jobs.pending()}
        last = state.get("last_run")
        days = int(plugin.settings.get("every_days") or 7)
        runs = db.query("SELECT id, note FROM runs ORDER BY id DESC LIMIT 1")
        return {
            "last_run": last,
            "next_run": (datetime.fromisoformat(last) + timedelta(days=days)).isoformat() if last else None,
            "running": "run" in jobs,
            "making": "make" in jobs,
            "runs": runs[0]["id"] if runs else 0,
            "last_note": runs[0]["note"] if runs else "",
            "web_search": plugin.settings.get("web_search"),
            "serpapi_key_set": bool(secrets.get("serpapi_key")),
            "model_status": state.get("model_status") or "",
            "night": [plugin.settings.get("night_start"), plugin.settings.get("night_end")],
            "authors": authors,
        }

    @plugin.route("/run", methods=("POST",))
    def run_now():
        plugin.jobs.enqueue("run", key="run")
        return {"queued": True}

    @plugin.route("/serpapi-key", methods=("PUT",))
    def set_key():
        from flask import request

        key = str((request.get_json(silent=True) or {}).get("key") or "").strip()
        if key and (len(key) > 200 or not key.isalnum()):
            raise PluginError("That does not look like a SerpApi key (letters and digits).")
        if key:
            secrets.set("serpapi_key", key)
        else:
            secrets.delete("serpapi_key")
        return {"serpapi_key_set": bool(key)}

    # ------------------------------------------------------------------ review and portraits
    def author(key: str) -> dict:
        rows = db.query("SELECT * FROM authors WHERE key = ?", (key,))
        if not rows:
            raise PluginError("No such author")
        return rows[0]

    def set_status(key: str, status: str, **fields) -> None:
        cols = {"status": status, "updated_at": _now(), **fields}
        with db.session() as c:
            c.execute(
                f"UPDATE authors SET {', '.join(f'{k} = ?' for k in cols)} WHERE key = ?",
                (*cols.values(), key),
            )

    def drop_files(key: str, *, candidates: bool, made: bool) -> None:
        stem = photos.file_stem(key)
        if candidates:
            for row in db.query("SELECT file FROM photos WHERE author = ?", (key,)):
                (photo_dir / row["file"]).unlink(missing_ok=True)
            with db.session() as c:
                c.execute("DELETE FROM photos WHERE author = ?", (key,))
        if made:
            (prepared_dir / f"{stem}.jpg").unlink(missing_ok=True)
            for folder in (figure_dir, silhouette_dir):
                for f in folder.glob(f"{stem}.*"):
                    f.unlink()

    def night() -> bool:
        return portrait.in_window(
            int(plugin.settings.get("night_start") or 0), int(plugin.settings.get("night_end") or 0)
        )

    def save_image(folder, key: str, image: bytes) -> str:
        """Write ``image`` as the author's file in ``folder`` (replacing any older one); its name."""
        stem = photos.file_stem(key)
        folder.mkdir(parents=True, exist_ok=True)
        for old in folder.glob(f"{stem}.*"):
            old.unlink()
        name = f"{stem}{photos.ext_of(image) or '.png'}"
        (folder / name).write_bytes(image)
        return name

    def silhouettes_waiting() -> list[dict]:
        return db.query(
            "SELECT key, seed, figure FROM authors WHERE status = 'made' AND unlocked_at IS NULL"
            " AND silhouette IS NULL AND figure IS NOT NULL ORDER BY made_at"
        )

    @plugin.job("make", retries=0)
    def make_job(force: bool = False) -> None:
        """Make the portraits waiting, oldest pick first, then the silhouettes of the locked ones,
        while the night lasts (or all, ``force``)."""
        base, model = portrait.server(plugin), plugin.settings.get("image_model") or "flux-kontext"
        waiting = db.query("SELECT key, seed FROM authors WHERE status = 'confirmed' ORDER BY confirmed_at")
        if not waiting and not silhouettes_waiting():
            return
        ok, message = portrait.status(plugin.http, base, model)
        state.set("model_status", message)
        if not ok:
            plugin.log.warning("Portraits wait: %s", message)
            return
        for row in waiting:
            if not force and not night():
                return
            stem = photos.file_stem(row["key"])
            try:
                image = portrait.make(
                    plugin.http, base, model, (prepared_dir / f"{stem}.jpg").read_bytes(), row["seed"]
                )
            except (HttpError, OSError) as e:
                set_status(row["key"], "confirmed", error=str(e))
                plugin.log.warning("Portrait of %s failed: %s", row["key"], e)
                continue
            name = save_image(figure_dir, row["key"], image)
            set_status(row["key"], "made", figure=name, made_at=_now(), error="", notified=1, silhouette=None)
            plugin.jobs.enqueue("evaluate", key="evaluate")
            plugin.log.info("Portrait of %s made", row["key"])
        # A silhouette is only a nicer "locked": one that fails is tried again the next night and
        # the shelf shows a question mark meanwhile.
        for row in silhouettes_waiting():
            if not force and not night():
                return
            try:
                image = portrait.make(
                    plugin.http,
                    base,
                    model,
                    (figure_dir / row["figure"]).read_bytes(),
                    row["seed"],
                    portrait.SILHOUETTE_PROMPT,
                )
            except (HttpError, OSError) as e:
                plugin.log.warning("Silhouette of %s failed: %s", row["key"], e)
                continue
            name = save_image(silhouette_dir, row["key"], image)
            with db.session() as c:
                c.execute("UPDATE authors SET silhouette = ? WHERE key = ?", (name, row["key"]))

    @plugin.schedule("night", every="10m")
    def at_night() -> None:
        if night() and (db.query("SELECT 1 FROM authors WHERE status = 'confirmed' LIMIT 1") or silhouettes_waiting()):
            plugin.jobs.enqueue("make", key="make")

    def body() -> dict:
        from flask import request

        return request.get_json(silent=True) or {}

    @plugin.route("/authors/<key>/choose", methods=("POST",))
    def choose(key: str):
        """The photo is right: ``image`` is it cropped to portrait.SIZE by the app (JPEG, base64);
        ``photo_id`` the candidate it came from (none for a photo the user added)."""
        a, data = author(key), body()
        if a["status"] not in ("review", "no_photo", "confirmed", "made"):
            raise PluginError(f"{a['name']} was skipped.")
        try:
            image = base64.b64decode(str(data.get("image") or ""), validate=True)
        except (binascii.Error, ValueError):
            image = b""
        if not image.startswith(b"\xff\xd8\xff") or len(image) > 8 * 1024 * 1024:
            raise PluginError("The photo must be a JPEG of at most 8 MB.")
        photo_id = data.get("photo_id")
        with db.session() as c:
            if photo_id is None:
                # the user's own photo: kept as a candidate too, so Settings and the card show it
                photo_dir.mkdir(parents=True, exist_ok=True)
                name = f"{photos.file_stem(key)}-upload-{int(datetime.now().timestamp())}.jpg"
                (photo_dir / name).write_bytes(image)
                photo_id = c.execute(
                    "INSERT INTO photos (author, source, file) VALUES (?, 'upload', ?)", (key, name)
                ).lastrowid
            c.execute("UPDATE photos SET chosen = COALESCE(id = ?, 0) WHERE author = ?", (photo_id, key))
        prepared_dir.mkdir(parents=True, exist_ok=True)
        (prepared_dir / f"{photos.file_stem(key)}.jpg").write_bytes(image)
        set_status(key, "confirmed", confirmed_at=_now(), error="", notified=1, silhouette=None)
        return {"status": "confirmed"}

    @plugin.route("/authors/<key>/photo-from-link", methods=("POST",))
    def photo_from_link(key: str):
        """A photo the user found on the web, by its address: fetched like a search result
        (public websites only, an image only) and kept as one of the author's photos, for the app
        to crop and choose."""
        a, url = author(key), str(body().get("url") or "").strip()
        if a["status"] == "rejected":
            raise PluginError(f"{a['name']} was skipped.")
        if not url.lower().startswith(("http://", "https://")) or len(url) > 2000:
            raise PluginError("Give the address of an image, starting with https://.")
        try:
            content = plugin.http.get_image(url).content
        except HttpError as e:
            raise PluginError(f"That image could not be fetched: {e}") from e
        ext = photos.ext_of(content)
        if not ext:
            raise PluginError("That address does not point to a JPEG, PNG or WebP image.")
        photo_dir.mkdir(parents=True, exist_ok=True)
        name = f"{photos.file_stem(key)}-link-{int(datetime.now().timestamp())}{ext}"
        (photo_dir / name).write_bytes(content)
        with db.session() as c:
            photo_id = c.execute(
                "INSERT INTO photos (author, source, file, page_url, image_url) VALUES (?, 'link', ?, ?, ?)",
                (key, name, url, url),
            ).lastrowid
        return {"id": photo_id, "file": name}

    @plugin.route("/authors/<key>/none", methods=("POST",))
    def none_right(key: str):
        """None of the photos is this person: they are deleted; the user may add one."""
        author(key)
        drop_files(key, candidates=True, made=False)
        set_status(key, "no_photo", notified=1)
        return {"status": "no_photo"}

    @plugin.route("/authors/<key>/skip", methods=("POST",))
    def skip(key: str):
        """Skip this author, or remove a figurine of the wrong person: never picked again."""
        author(key)
        drop_files(key, candidates=True, made=True)
        set_status(key, "rejected", figure=None)
        return {"status": "rejected"}

    @plugin.route("/authors/<key>/unknown", methods=("POST",))
    def unknown(key: str):
        """The user does not know them: removed like a skip, and another author comes now."""
        skip(key)
        plugin.jobs.enqueue("run", 1, key=f"replace-{key}")
        return {"status": "rejected"}

    @plugin.route("/authors/<key>/regenerate", methods=("POST",))
    def regenerate(key: str):
        a = author(key)
        if not (prepared_dir / f"{photos.file_stem(key)}.jpg").is_file():
            raise PluginError(f"Pick a photo of {a['name']} first.")
        set_status(key, "confirmed", seed=int(a["seed"] or 1) + 1, confirmed_at=_now(), error="", silhouette=None)
        return {"status": "confirmed"}

    @plugin.route("/make-now", methods=("POST",))
    def make_now():
        plugin.jobs.enqueue("make", True, key="make-now")
        return {"queued": True}

    @plugin.route("/model-status")
    def model_status():
        base, model = portrait.server(plugin), plugin.settings.get("image_model") or "flux-kontext"
        ok, message = portrait.status(plugin.http, base, model)
        state.set("model_status", message)
        return {"ok": ok, "message": message}

    @plugin.route("/notified", methods=("POST",))
    def notified():
        """The app told the user about these authors (``keys``) at this ``stage``: 1 photos to pick,
        2 figurine made, 3 unlocked."""
        data = body()
        stage = data.get("stage") if data.get("stage") in (1, 2, 3) else 1
        keys = [str(k) for k in data.get("keys") or []][:100]
        with db.session() as c:
            c.executemany(
                "UPDATE authors SET notified = ? WHERE key = ? AND notified < ?", [(stage, k, stage) for k in keys]
            )
        return None

    @plugin.route("/achievements")
    def milestones():
        snap, _ = snapshot()
        values = achievements.milestone_values(snap, db.query("SELECT * FROM authors"))
        earned = {r["id"]: r for r in db.query("SELECT * FROM milestones")}
        return {
            "milestones": [
                {
                    "id": m.id,
                    "title": m.title,
                    "text": m.text,
                    "goal": m.goal,
                    "value": min(values.get(m.id, 0), m.goal),
                    "reward": m.reward,
                    "earned_at": (earned.get(m.id) or {}).get("earned_at"),
                    "used": bool((earned.get(m.id) or {}).get("used")),
                    "notified": bool((earned.get(m.id) or {}).get("notified")),
                }
                for m in achievements.MILESTONES
            ]
        }

    @plugin.route("/milestones/notified", methods=("POST",))
    def milestones_notified():
        ids = [str(i) for i in body().get("ids") or []][:50]
        with db.session() as c:
            c.executemany("UPDATE milestones SET notified = 1 WHERE id = ?", [(i,) for i in ids])
        return None

    @plugin.route("/authors/<key>/frame", methods=("POST",))
    def frame(key: str):
        """Spend an upgrade on this figurine: a gold frame, then a holographic one."""
        a = author(key)
        if not a.get("unlocked_at"):
            raise PluginError(f"Unlock {a['name']} first.")
        if a.get("frame") == achievements.FRAMES[-1]:
            raise PluginError(f"{a['name']} already has the best frame.")
        spare = db.query("SELECT id FROM milestones WHERE reward = 'upgrade' AND used = 0 ORDER BY earned_at LIMIT 1")
        if not spare:
            raise PluginError("No upgrade left: earn one with a milestone.")
        new = (
            achievements.FRAMES[achievements.FRAMES.index(a["frame"]) + 1] if a.get("frame") else achievements.FRAMES[0]
        )
        with db.session() as c:
            c.execute("UPDATE milestones SET used = 1 WHERE id = ?", (spare[0]["id"],))
            c.execute("UPDATE authors SET frame = ? WHERE key = ?", (new, key))
        return {"frame": new}

    def send_image(folder, name: str | None, missing: str):
        from flask import send_file

        path = folder / name if name else None
        if not path or not path.is_file() or path.parent != folder:
            raise PluginError(missing)
        response = send_file(path, max_age=3600)
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @plugin.route("/figure/<key>")
    def figure(key: str):
        return send_image(figure_dir, author(key).get("figure"), "No figurine yet")

    @plugin.route("/silhouette/<key>")
    def silhouette(key: str):
        return send_image(silhouette_dir, author(key).get("silhouette"), "No silhouette yet")

    @plugin.route("/authors/<key>/card")
    def card(key: str):
        """What the figurine's card shows besides /status: the author's papers in the library
        (best first) and the notes citing them."""
        a = author(key)
        ids = json.loads(a["papers"])
        items = {i["id"]: i for i in plugin.library.items(ids)}
        keys = {(items[i].get("citation_key") or "").lower(): i for i in ids if i in items}
        keys.pop("", None)
        graph = plugin.library.citation_graph()
        cited = {n["item_id"]: n.get("cited_by_library", 0) for n in graph.get("nodes", []) if n.get("item_id")}
        in_notes: dict[str, set[str]] = {}
        for link in plugin.notes.links():
            target = str(link.get("target") or "").lower()
            if link.get("kind") == "cite" and target in keys and link.get("source"):
                in_notes.setdefault(keys[target], set()).add(str(link["source"]))
        titles = {n["path"]: n.get("title") or n["path"] for n in plugin.notes.list()}
        notes = sorted({path for paths in in_notes.values() for path in paths})
        return {
            "papers": [
                {
                    "id": i,
                    "title": items[i].get("title") or "",
                    "year": items[i].get("year"),
                    "cited_by_library": cited.get(i, 0),
                    "notes": len(in_notes.get(i, ())),
                }
                for i in ids
                if i in items
            ][:5],
            "notes": [{"path": n, "title": titles.get(n, n)} for n in notes][:8],
            "note_count": len(notes),
        }

    @plugin.route("/photo/<int:photo_id>")
    def photo(photo_id: int):
        from flask import send_file

        rows = db.query("SELECT file FROM photos WHERE id = ?", (photo_id,))
        path = (photo_dir / rows[0]["file"]) if rows else None
        if not path or not path.is_file() or path.parent != photo_dir:
            raise PluginError("No such photo")
        response = send_file(path, max_age=86400)
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    # Quests and milestones as they stand now, not only at the next hourly check (an author picked
    # by an earlier version gets its quest at once).
    plugin.jobs.enqueue("evaluate", key="evaluate", delay=5)
