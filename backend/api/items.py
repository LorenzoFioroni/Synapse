"""Items: list/search, create, edit, trash."""

from __future__ import annotations

from flask import Blueprint, jsonify, request

from .. import replay
from ..library import search as search_mod
from ..library.fields import FIELD_MAP, schema_payload, validate_create_fields
from ..library.private import PrivateError
from ..library.repository import NotFound
from ..plugins import PluginError
from . import body, error, failure, ids_from_body, svc

bp = Blueprint("items", __name__, url_prefix="/api")


@bp.get("/schema")
def schema():
    return jsonify(schema_payload())


def search_context(s) -> dict:
    from ..library.fields import ITEM_TYPE_LABELS

    return {
        "folder_paths": s.folders.paths(),
        "type_labels": ITEM_TYPE_LABELS,
        "field_filters": s.plugins.fields.search_filters(),  # plugins' fields: citations:>100
    }


def notes_matcher(s):
    """What the search uses to find items through the notes (None while notes are turned off)."""
    return s.note_service.text_matcher() if s.settings.get("notes_enabled") else None


def items_for_view(s, view: str, library: list[dict]) -> tuple[list[dict], str | None, str | None]:
    """Resolve a view name to its items. Returns (items, smart_query, smart_mode)."""
    if view == "library":
        return library, None, None
    if view.startswith("folder:"):
        fid = int(view.split(":", 1)[1])
        s.folders.get(fid)
        if not s.private.folder_shown(fid):
            raise PrivateError("This folder is private. Unlock private folders to see what is in it.", 423)
        ids = s.folders.descendants(fid) if s.settings.get("show_subfolder_items") else {fid}
        return [p for p in library if ids & set(p.get("folder_ids") or [])], None, None
    if view.startswith("source:"):  # a list of outside papers a plugin offers
        return s.plugins.sources.items(view[len("source:") :]), None, None
    if view.startswith("smart:"):
        sf = s.smart.get(int(view.split(":", 1)[1]))
        return library, sf["query"], sf["mode"]
    return s.papers.list(view), None, None


def sidebar(s) -> dict:
    return {"folders": s.folders.tree(), "tags": s.tags.list(), "smart": s.smart.list()}


# The list in the browser needs neither the abstracts nor the empty fields: with ?lean=1 they are
# left out (the item pane fetches the whole item). In a library with abstracts that is most of it.
LEAN_DROP = {"abstract"}


def lean(p: dict) -> dict:
    if p.get("_outside"):  # a paper outside the library: the item pane has only what the list sends
        return {k: v for k, v in p.items() if v is not None and v != ""}
    return {k: v for k, v in p.items() if k not in LEAN_DROP and v is not None and v != ""}


@bp.get("/items")
def list_items():
    s = svc()
    if request.args.get("ids") is not None:
        return items_by_ids()
    view = request.args.get("view", "library")
    q = request.args.get("q", "").strip()
    mode = request.args.get("mode") or s.settings.get("default_search_mode")
    tag_filter = [t for t in request.args.get("tags", "").split(",") if t.strip()]
    library = s.papers.list()
    try:
        items, smart_q, smart_mode = items_for_view(s, view, library)
    except PluginError as e:  # a plugin's list failed: say why, the page keeps what it shows
        return failure(e, 502)
    ctx = search_context(s)
    hits: dict[str, dict] = {}
    notes = notes_matcher(s) if q or smart_q else None
    if smart_q:
        items, hits = search_mod.search(items, smart_q, smart_mode or "basic", s.fulltext, ctx, notes=notes)
    if tag_filter:
        want = {search_mod.normalize(t) for t in tag_filter}
        items = [p for p in items if want <= {search_mod.normalize(t) for t in p.get("tags") or []}]
    if q:
        items, more = search_mod.search(items, q, mode, s.fulltext, ctx, notes=notes)
        hits = {**{k: v for k, v in hits.items() if k in {p["id"] for p in items}}, **more}
    if request.args.get("lean") in ("1", "true"):
        items = s.plugins.fields.attach([lean(p) for p in items])  # plugins' fields as _f, for columns
    return jsonify(items=items, hits=hits, counts=s.papers.counts(library), mode=mode, query=q, sidebar=sidebar(s))


def items_by_ids():
    """Just these items (lean), with counts and sidebar: what the browser needs after changing
    a few items, instead of the whole list. Unknown ids come back in `missing`. With ``full=1``
    the whole items, as ``GET /items/<id>`` gives them (a device saving them for offline use)."""
    s = svc()
    ids = [i for i in request.args.get("ids", "").split(",") if i][:500]
    full = request.args.get("full") in ("1", "true")
    items, missing = [], []
    for i in ids:
        try:
            p = s.papers.get(i)
            items.append(p if full else lean(p))
        except NotFound:
            missing.append(i)
    return jsonify(items=s.plugins.fields.attach(items), missing=missing, counts=s.papers.counts(), sidebar=sidebar(s))


@bp.get("/search/preview")
def search_preview():
    """Count matches for a query (used by the smart-folder editor)."""
    s = svc()
    q = request.args.get("q", "").strip()
    mode = request.args.get("mode", "all")
    items = (
        search_mod.search(s.papers.list(), q, mode, s.fulltext, search_context(s), notes=notes_matcher(s))[0]
        if q
        else []
    )
    return jsonify(
        count=len(items),
        sample=[
            {"id": p["id"], "title": p.get("title"), "year": p.get("year"), "authors": p.get("authors")}
            for p in items[:6]
        ],
    )


@bp.post("/items")
def create_item():
    data = body()
    try:
        validate_create_fields(data)
    except ValueError as e:
        return failure(e)
    item = svc().papers.create(data)
    return jsonify(item), 201


@bp.get("/items/<item_id>")
def get_item(item_id):
    s = svc()
    return jsonify(s.plugins.fields.attach([s.papers.get(item_id)])[0])


def _same(field: str, a, b) -> bool:
    """Whether two values of ``field`` are the same to the user (tags and folders in any order)."""
    if field == "tags":
        return {search_mod.normalize(t) for t in a or []} == {search_mod.normalize(t) for t in b or []}
    if field == "folder_ids":
        return {int(f) for f in a or []} == {int(f) for f in b or []}
    return str(a if a is not None else "").strip() == str(b if b is not None else "").strip()


def offline_clashes(current: dict, changes: dict, base: dict) -> dict:
    """For a change made offline (``base``: the values the device had): the fields changed here
    meanwhile to something else, ``{field: {"mine", "theirs"}}``. The other fields merge."""
    return {
        k: {"mine": v, "theirs": current.get(k)}
        for k, v in changes.items()
        if k in base and not _same(k, current.get(k), base[k]) and not _same(k, current.get(k), v)
    }


@bp.patch("/items/<item_id>")
def update_item(item_id):
    s = svc()
    data = body()
    base = data.pop("_offline_base", None)
    current = s.papers.get(item_id)
    clashes = {}
    if replay.replayed_at() is not None and isinstance(base, dict) and not replay.forced():
        # changed offline (docs/offline.md): fields also changed here meanwhile ask; the rest merge
        clashes = offline_clashes(current, data, base)
        data = {k: v for k, v in data.items() if k not in clashes}
    if "tags" in data:
        s.tags.set_for_item(item_id, data.pop("tags") or [])
    if "folder_ids" in data:  # replaces the item's folder memberships
        s.folders.set_item_folders(item_id, data.pop("folder_ids") or [])
    item = s.papers.update(item_id, data)
    if clashes:
        names = ", ".join(FIELD_MAP[k].label.lower() if k in FIELD_MAP else k.replace("_", " ") for k in clashes)
        return replay.conflict(
            f"“{item.get('title') or 'Untitled'}” was also changed in Synapse while you were offline ({names}).",
            retry={k: v["mine"] for k, v in clashes.items()},
            fields=clashes,
            item=item,
        )
    return jsonify(item)


@bp.post("/items/trash")
def trash():
    ids = ids_from_body()
    svc().papers.trash(ids)
    return jsonify(ok=True, count=len(ids))


@bp.post("/items/restore")
def restore():
    ids = ids_from_body()
    svc().papers.restore(ids)
    return jsonify(ok=True, count=len(ids))


@bp.post("/items/delete")
def delete_permanently():
    s = svc()
    ids = s.papers.visible(ids_from_body())  # never private items this device has not unlocked
    if ids:
        s.backups.before("deleting items for good")
    removed = s.papers.delete_permanently(ids)
    s.fulltext.remove(removed)
    s.citations.store.remove(ids)
    return jsonify(ok=True, count=len(ids))


@bp.post("/trash/empty")
def empty_trash():
    s = svc()
    ids = s.papers.trashed_ids()
    if ids:
        s.backups.before("emptying the Trash")
    removed = s.papers.delete_permanently(ids)
    s.fulltext.remove(removed)
    s.citations.store.remove(ids)
    return jsonify(ok=True, count=len(ids))


@bp.post("/items/citekeys")
def regenerate_citekeys():
    ids = ids_from_body()
    if not ids:
        return error("No items given")
    if len(ids) > 10:
        svc().backups.before("regenerating citation keys")
    return jsonify(keys=svc().papers.regenerate_citekeys(ids))


@bp.get("/stats")
def stats():
    s = svc()
    atts = s.papers.all_attachments()
    return jsonify(
        counts=s.papers.counts(),
        attachments=len(atts),
        fulltext=s.fulltext.stats(),
        indexer=s.indexer.status,
        data_dir=str(s.config.data_dir),
    )


@bp.post("/fulltext/rebuild")
def rebuild_fulltext():
    svc().indexer.rebuild()
    return jsonify(ok=True)


@bp.post("/fulltext/sync")
def sync_fulltext():
    svc().indexer.sync()
    return jsonify(ok=True)
