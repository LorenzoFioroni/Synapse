"""Author Figurines: every few days, the most influential authors of the library not yet collected,
each with candidate portrait photos for the user to pick from (the figurine itself is made from
the photo they pick, in a later step).

A run, at most once every ``every_days``:
1. rank the library's authors (ranking.py), leaving out the user's own names, the "never" list
   and everyone already picked;
2. for the 30 best, ask OpenAlex who they are (identity.py) and mix in their citations;
3. down the final ranking, look for photos (photos.py) until ``per_run`` authors have some;
   those without any are recorded as "no photo" (the user can add one) and the run moves on.

The SerpApi key is kept in the plugin's own data, never in its settings, and is never sent back to
the app: the settings answer to every paired device.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from backend.plugins import Plugin, PluginError

from . import identity, photos, ranking
from .store import SCHEMA

TOP = 30  # candidates asked of OpenAlex in one run
TRIES_PER_PICK = 3  # authors looked at for each one wanted, at most


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def activate(plugin: Plugin) -> None:
    db = plugin.storage.sqlite("figurines", migrations=SCHEMA)
    state = plugin.storage.json("state")
    secrets = plugin.storage.json("secrets")
    photo_dir = plugin.storage.dir / "photos"

    def serpapi_key() -> str | None:
        if plugin.settings.get("web_search") != "serpapi":
            return None
        return secrets.get("serpapi_key") or None

    def leave_out() -> set[str]:
        names = list(plugin.settings.get("own_names") or []) + list(plugin.settings.get("never") or [])
        keys = {ranking.key_of_display(n) for n in names if isinstance(n, str)}
        keys |= {r["key"] for r in db.query("SELECT key FROM authors")}
        return {k for k in keys if k}

    def note_cites() -> dict[str, int]:
        """{citation key (lowercase): how many notes cite it}."""
        per_key: dict[str, set[str]] = {}
        for link in plugin.notes.links():
            if link.get("kind") == "cite" and link.get("target"):
                per_key.setdefault(str(link["target"]).lower(), set()).add(link.get("source") or "")
        return {k: len(v) for k, v in per_key.items()}

    def run() -> dict:
        """One run (see the module's text); returns what it picked."""
        started = _now()
        items = plugin.library.items()
        graph = plugin.library.citation_graph()
        cited = {n["item_id"]: n.get("cited_by_library", 0) for n in graph.get("nodes", []) if n.get("item_id")}
        people = ranking.candidates(items, cited, note_cites(), leave_out())
        total = len(people) + len(db.query("SELECT key FROM authors"))
        top = people[:TOP]
        works = identity.works_by_doi(plugin.http, [p["doi"] for c in top for p in c["papers"][:5] if p["doi"]])
        institutions: dict[str, str | None] = {}
        for person in top:
            person.update(identity.resolve(plugin.http, person, works, institutions))
        ranked = ranking.final_scores(top)
        want = int(plugin.settings.get("per_run") or 2)
        key = serpapi_key()
        picked: list[str] = []
        notes: list[str] = []
        for person in ranked[: want * TRIES_PER_PICK]:
            if len(picked) >= want:
                break
            if person.get("ambiguous"):
                notes.append(f"{person['name']}: their papers point at two different people")
                continue
            try:
                found = photos.find(plugin.http, person, person, photo_dir, key)
            except PluginError as e:  # the search key was refused: say so, keep the Wikimedia part
                notes.append(str(e))
                key = None
                found = photos.find(plugin.http, person, person, photo_dir, None)
            save_author(person, found, rank=person["rank"], total=total)
            if found:
                picked.append(person["key"])
        with db.session() as c:
            c.execute(
                "INSERT INTO runs (started_at, finished_at, picked, note) VALUES (?, ?, ?, ?)",
                (started, _now(), json.dumps(picked), "; ".join(notes)),
            )
        state.set("last_run", started)
        plugin.log.info("Run done: %d authors with photos, %d without", len(picked), len(notes))
        return {"picked": picked, "notes": notes}

    def save_author(person: dict, found: list[dict], *, rank: int, total: int) -> None:
        now = _now()
        with db.session() as c:
            c.execute(
                "INSERT OR REPLACE INTO authors (key, name, openalex, orcid, wikidata, institution, inst_domain,"
                " personal, citations, h_index, score, rank, rarity, papers, status, picked_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
                    rank,
                    ranking.rarity(rank, total),
                    json.dumps([p["id"] for p in person["papers"]]),
                    "review" if found else "no_photo",
                    now,
                    now,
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
    def run_job() -> None:
        run()

    @plugin.schedule("check", every="1h")
    def check() -> None:
        if due():
            plugin.jobs.enqueue("run", key="run")

    # ------------------------------------------------------------------ routes
    @plugin.route("/status")
    def status():
        authors = db.query("SELECT * FROM authors ORDER BY picked_at DESC, rank")
        by_author: dict[str, list[dict]] = {}
        for p in db.query("SELECT * FROM photos ORDER BY id"):
            by_author.setdefault(p["author"], []).append(
                {k: p[k] for k in ("id", "source", "match", "page_url", "license", "license_url", "artist", "chosen")}
            )
        for a in authors:
            a["papers"] = json.loads(a["papers"])
            a["photos"] = by_author.get(a["key"], [])
        last = state.get("last_run")
        days = int(plugin.settings.get("every_days") or 7)
        runs = db.query("SELECT id, note FROM runs ORDER BY id DESC LIMIT 1")
        return {
            "last_run": last,
            "next_run": (datetime.fromisoformat(last) + timedelta(days=days)).isoformat() if last else None,
            "running": bool(plugin.jobs.pending()),
            "runs": runs[0]["id"] if runs else 0,
            "last_note": runs[0]["note"] if runs else "",
            "web_search": plugin.settings.get("web_search"),
            "serpapi_key_set": bool(secrets.get("serpapi_key")),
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
