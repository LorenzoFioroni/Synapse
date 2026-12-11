"""Private folders (backend/library/private.py): what a device that has not unlocked them sees."""

import json

import pytest

from backend.companion.prompt import UnknownContext
from backend.companion.prompt import build as build_prompt
from backend.library import private
from backend.mcp import build_server
from backend.plugins.library import LibraryReader

from .conftest import make_pdf

PASSWORD = "hunter22"


@pytest.fixture
def lib(client, svc):
    """A private folder "Reviews" (subfolder "Round 2") with one paper, and a public paper."""
    svc.note_password.set(PASSWORD)
    secret = svc.papers.create(
        {
            "title": "Zebracorn manuscript under review",
            "authors": "Hidden, Ann",
            "year": 2026,
            "citation_key": "hidden2026",
        }
    )
    public = svc.papers.create(
        {"title": "Open quantum dynamics", "authors": "Smith, John", "citation_key": "smith2021"}
    )
    make_pdf(svc.config.pdf_dir / "manuscript.pdf", "zebracorn")
    att = svc.papers.add_attachment(secret["id"], "Manuscript", "manuscript.pdf")
    reviews = svc.folders.create("Reviews")
    round2 = svc.folders.create("Round 2", reviews["id"])
    svc.folders.change_items([secret["id"]], add=[round2["id"]])
    svc.tags.add([secret["id"]], ["referee-report"])
    svc.tags.add([public["id"]], ["quantum"])
    pn = svc.note_service.create(item_id=secret["id"])
    svc.note_service.save(pn["path"], pn["text"] + "Zebracorn verdict: cites [@smith2021], reject.\n", pn["hash"])
    svc.note_service.create(path="public.md", title="Public", text="# Public\n\nSee [@smith2021].\n")
    r = client.put(f"/api/folders/{reviews['id']}/private", json={"private": True})
    assert r.status_code == 200, r.get_json()
    assert r.get_json()["unlocked"] is False  # making a folder private does not unlock it
    return {
        "secret": secret,
        "public": public,
        "att": att,
        "reviews": reviews,
        "round2": round2,
        "note": pn["path"],
    }


def unlock(client, password=PASSWORD):
    return client.post("/api/private/unlock", json={"password": password})


def test_nothing_of_a_private_folder_shows_until_unlocked(client, svc, lib):
    secret, reviews = lib["secret"], lib["reviews"]
    res = client.get("/api/items").get_json()
    assert [p["id"] for p in res["items"]] == [lib["public"]["id"]]
    assert res["counts"]["library"] == 1
    folders = {f["id"]: f for f in res["sidebar"]["folders"]}
    assert folders[reviews["id"]]["locked"] is True and folders[reviews["id"]]["count"] == 0
    assert lib["round2"]["id"] not in folders  # its subfolders are not listed
    assert [t["name"] for t in res["sidebar"]["tags"]] == ["quantum"]  # a tag only it has is not listed
    body = json.dumps(res)
    assert "Zebracorn" not in body and "hidden2026" not in body
    assert client.get(f"/api/items/{secret['id']}").status_code == 404
    assert client.get(f"/api/items?view=folder:{lib['round2']['id']}").status_code == 423
    assert client.get("/api/items?q=zebracorn&mode=fulltext").get_json()["items"] == []
    assert client.get("/pdfs/manuscript.pdf").status_code == 404
    assert client.get(f"/api/attachments/{lib['att']['id']}/annotations").status_code == 404
    assert client.patch(f"/api/items/{secret['id']}", json={"title": "x"}).status_code == 404
    # its paper note is not there at all, and nothing of it shows elsewhere
    assert client.get(f"/api/notes/note?path={lib['note']}").status_code == 404
    assert lib["note"] not in [n["path"] for n in client.get("/api/notes").get_json()["notes"]]
    assert client.get("/api/notes/search?q=zebracorn").get_json()["results"] == []
    citing = client.get(f"/api/items/{lib['public']['id']}/notes").get_json()["citing"]
    assert [c["path"] for c in citing] == ["public.md"]
    token = private.set_scope("this-computer")  # as a request of this computer
    try:
        assert "hidden2026" not in svc.notes.key_summary()
        assert all(e["source"] != lib["note"] for e in svc.notes.link_graph())
    finally:
        private.reset_scope(token)
    export = client.post("/api/export", json={"format": "export-formats.bibtex"})
    assert "Zebracorn" not in export.get_data(as_text=True)


def test_unlocking_shows_everything_on_this_device_until_it_locks(client, svc, lib):
    assert unlock(client, "wrong").status_code == 403
    r = unlock(client)
    assert r.status_code == 200 and r.get_json()["unlocked"] is True
    res = client.get("/api/items").get_json()
    assert {p["id"] for p in res["items"]} == {lib["secret"]["id"], lib["public"]["id"]}
    folders = {f["id"]: f for f in res["sidebar"]["folders"]}
    assert folders[lib["reviews"]["id"]]["private"] is True and "locked" not in folders[lib["reviews"]["id"]]
    assert lib["round2"]["id"] in folders
    assert (
        client.get(f"/api/items?view=folder:{lib['round2']['id']}").get_json()["items"][0]["id"] == lib["secret"]["id"]
    )
    assert client.get("/pdfs/manuscript.pdf").status_code == 200
    assert "Zebracorn" in client.get(f"/api/notes/note?path={lib['note']}").get_json()["text"]
    assert client.post("/api/private/lock").get_json()["unlocked"] is False
    assert client.get(f"/api/items/{lib['secret']['id']}").status_code == 404


def test_the_unlock_runs_out_unless_the_device_is_used(client, svc, lib):
    now = [1000.0]
    svc.private.clock = lambda: now[0]
    svc.settings.update({"private_lock_minutes": 1})
    assert unlock(client).get_json()["unlocked_for"] == 60
    now[0] += 50
    assert client.post("/api/private/touch").get_json()["unlocked_for"] == 60  # used: a minute from now
    now[0] += 50
    assert client.get(f"/api/items/{lib['secret']['id']}").status_code == 200
    now[0] += 11  # reading did not postpone it
    assert client.get(f"/api/items/{lib['secret']['id']}").status_code == 404
    assert client.post("/api/private/touch").get_json()["unlocked"] is False


def test_a_hidden_private_folder_is_not_listed_while_locked(client, svc, lib):
    fid = lib["reviews"]["id"]
    unlock(client)
    assert client.put(f"/api/folders/{fid}/private", json={"private": True, "hidden": True}).status_code == 200
    shown = {f["id"]: f for f in client.get("/api/folders").get_json()["folders"]}
    assert shown[fid]["hidden"] is True
    client.post("/api/private/lock")
    assert fid not in [f["id"] for f in client.get("/api/folders").get_json()["folders"]]
    assert client.get(f"/api/items?view=folder:{fid}").status_code == 423


def test_changing_a_private_folder_needs_the_device_to_have_unlocked(client, svc, lib):
    fid = lib["reviews"]["id"]
    for r in (
        client.patch(f"/api/folders/{fid}", json={"name": "Not reviews"}),
        client.delete(f"/api/folders/{fid}"),
        client.patch(f"/api/folders/{lib['round2']['id']}", json={"parent_id": None}),  # out of it
        client.put(f"/api/folders/{fid}/private", json={"private": False}),
    ):
        assert r.status_code == 423 and r.get_json()["private_locked"] is True
    unlock(client)
    assert client.put(f"/api/folders/{fid}/private", json={"private": False}).status_code == 200
    client.post("/api/private/lock")
    assert client.get(f"/api/items/{lib['secret']['id']}").status_code == 200  # not private any more


def test_making_a_folder_private_needs_a_password(client, svc):
    f = svc.folders.create("Reviews")
    r = client.put(f"/api/folders/{f['id']}/private", json={"private": True})
    assert r.status_code == 409 and "password" in r.get_json()["error"]


def test_deleting_a_private_folder_forgets_that_it_was(client, svc, lib):
    unlock(client)
    assert client.delete(f"/api/folders/{lib['reviews']['id']}").status_code == 200
    assert svc.private.folders() == {}


def test_ai_apps_and_plugins_never_see_private_items(client, svc, lib, monkeypatch):
    unlock(client)  # even while this computer has them unlocked
    # the MCP server process
    monkeypatch.setitem(private._process, "restricted", True)
    server = build_server(svc)
    reply = server.handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "search_library", "arguments": {"query": "zebracorn"}},
        }
    )
    assert "Zebracorn" not in json.dumps(reply)
    reply = server.handle(
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "list_collections", "arguments": {}}}
    )
    assert "Reviews" not in json.dumps(reply)  # not even the folder's name
    monkeypatch.setitem(private._process, "restricted", False)
    # plugins, in the background (no request)
    reader = LibraryReader(svc)
    assert [p["id"] for p in reader.items()] == [lib["public"]["id"]]
    assert reader.get(lib["secret"]["id"]) is None
    assert "Reviews" not in [f["name"] for f in reader.folders()]
    # Ask AI, from a device that unlocked
    token = private.set_scope("this-computer")
    try:
        assert svc.private.may_see()
        with pytest.raises(UnknownContext):
            build_prompt(
                "What is it about?",
                {"kind": "paper", "item": lib["secret"]["id"]},
                notes=svc.note_service,
                papers=svc.papers,
            )
    finally:
        private.reset_scope(token)


def test_ai_apps_over_http_never_see_private_items(client, svc, lib):
    token = client.post("/api/mcp/tokens", json={"name": "Laptop"}).get_json()["token"]
    unlock(client)
    r = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "search_library", "arguments": {"query": "zebracorn"}},
        },
        headers={"Authorization": f"Bearer {token}"},
    )
    assert r.status_code == 200 and "Zebracorn" not in r.get_data(as_text=True)


def test_background_reference_fetching_skips_private_items(svc, lib):
    fetched = []
    svc.citations.reference_sources = lambda *a, **k: fetched.append(a) or ("x", [])
    svc.citations.enqueue([lib["secret"]["id"]])
    svc.citations.wait(10)
    assert fetched == []


def test_tabs_left_open_learn_what_to_close(client, svc, lib):
    pdfs = ["/pdfs/manuscript.pdf", f"/api/attachments/{lib['att']['id']}/remote", "/pdfs/other.pdf"]
    r = client.post("/api/private/gone", json={"pdfs": pdfs, "notes": [lib["note"], "public.md"]}).get_json()
    assert r == {"pdfs": pdfs[:2], "notes": [lib["note"]]}
    unlock(client)
    assert client.post("/api/private/gone", json={"pdfs": pdfs, "notes": [lib["note"]]}).get_json() == {
        "pdfs": [],
        "notes": [],
    }


def test_the_notes_history_leaves_private_papers_notes_out(client, svc, lib):
    if not svc.note_service.history.enabled:
        pytest.skip("Git is not installed")
    svc.note_service.checkpoint()
    log = client.get("/api/notes/history/log").get_json()
    paths = [f["path"] for e in log["entries"] for f in e.get("files") or []]
    assert lib["note"] not in paths and "public.md" in paths
    assert client.get(f"/api/notes/history?path={lib['note']}").status_code == 404
    unlock(client)
    log = client.get("/api/notes/history/log").get_json()
    assert lib["note"] in [f["path"] for e in log["entries"] for f in e.get("files") or []]


def test_smart_folders_and_the_trash_leave_private_items_out(client, svc, lib):
    svc.papers.trash([lib["secret"]["id"]])
    assert client.get("/api/items?view=trash").get_json()["items"] == []
    assert client.get("/api/items").get_json()["counts"]["trash"] == 0
    sf = client.post("/api/smart", json={"name": "All", "query": "zebracorn", "mode": "all"}).get_json()
    assert client.get(f"/api/items?view=smart:{sf['id']}").get_json()["items"] == []
    assert client.get("/api/search/preview?q=zebracorn").get_json()["count"] == 0
    client.post("/api/trash/empty")
    unlock(client)
    assert [p["id"] for p in client.get("/api/items?view=trash").get_json()["items"]] == [lib["secret"]["id"]]


# ---------------------------------------------------------------------- notes folders


@pytest.fixture
def notes(client, svc):
    """A private notes folder "Reviews" (subfolder "Nature"), with a note and a PDF, and a public note."""
    svc.note_password.set(PASSWORD)
    for path in ("Reviews", "Reviews/Nature", "Public"):
        assert client.post("/api/notes/folder", json={"path": path}).status_code == 201
    svc.note_service.create(path="Reviews/Nature/report.md", title="Report", text="# Report\n\nZebracorn: reject.\n")
    svc.note_service.create(path="Public/plain.md", title="Plain", text="# Plain\n\nSee [[report]].\n")
    pdf = make_pdf(svc.config.pdf_dir / "tmp.pdf", "zebracorn manuscript")
    with open(pdf, "rb") as fh:
        added = client.post(
            "/api/notes/pdf",
            data={"folder": "Reviews", "file": (fh, "manuscript.pdf")},
            content_type="multipart/form-data",
        )
    assert added.status_code == 201, added.get_json()
    r = client.put("/api/notes/folder/private", json={"path": "Reviews", "private": True})
    assert r.status_code == 200 and r.get_json()["unlocked"] is False
    return {"pdf": added.get_json()["id"]}


def test_a_private_notes_folder_shows_nothing_until_unlocked(client, svc, notes):
    o = client.get("/api/notes").get_json()
    assert o["private_folders"] == {"Reviews": {"locked": True}}
    assert "Reviews/Nature" not in o["folders"] and "Reviews" in o["folders"]
    assert [n["path"] for n in o["notes"]] == ["Public/plain.md"]
    assert o["pdfs"] == []
    assert "Zebracorn" not in json.dumps(o) and "report" not in json.dumps(o["notes"])
    assert client.get("/api/notes/note?path=Reviews/Nature/report.md").status_code == 404
    assert client.get("/api/notes/search?q=zebracorn").get_json()["results"] == []
    assert client.get("/api/notes/links?path=Public/plain.md").get_json()["backlinks"] == []
    assert client.get(f"/api/note-pdfs/{notes['pdf']}/file").status_code == 404
    log = client.get("/api/notes/history/log").get_json()
    assert all(not f["path"].startswith("Reviews/") for e in log["entries"] for f in e.get("files") or [])
    # nothing can be added to it, or taken out of it, while locked
    assert client.post("/api/notes/note", json={"path": "Reviews/new.md", "text": "x"}).status_code == 423
    assert client.post("/api/notes/folder", json={"path": "Reviews/More"}).status_code == 423
    assert client.post("/api/notes/trash", json={"folders": ["Reviews"]}).status_code == 423
    assert client.post("/api/notes/folder/move", json={"path": "Reviews", "to": "Elsewhere"}).status_code == 423
    assert client.put("/api/notes/folder/private", json={"path": "Reviews", "private": False}).status_code == 423
    # unlocked: everything, marked private (never kept offline)
    unlock(client)
    o = client.get("/api/notes", headers={}).get_json()
    assert o["private_folders"] == {"Reviews": {"hidden": False}}
    assert {n["path"]: n.get("private") for n in o["notes"]} == {
        "Public/plain.md": None,
        "Reviews/Nature/report.md": True,
    }
    note = client.get("/api/notes/note?path=Reviews/Nature/report.md")
    assert note.get_json()["private"] is True
    assert note.headers["X-Synapse-Private"] == "1" and note.headers["Cache-Control"] == "no-store"
    f = client.get(f"/api/note-pdfs/{notes['pdf']}/file")
    assert f.status_code == 200 and f.headers["X-Synapse-Private"] == "1"
    # once locked again, a tab showing that PDF or note learns that it closes
    client.post("/api/private/lock")
    gone = client.post(
        "/api/private/gone",
        json={
            "pdfs": [f"/api/note-pdfs/{notes['pdf']}/file"],
            "notes": ["Reviews/Nature/report.md", "Public/plain.md"],
        },
    ).get_json()
    assert gone == {"pdfs": [f"/api/note-pdfs/{notes['pdf']}/file"], "notes": ["Reviews/Nature/report.md"]}


def test_a_hidden_private_notes_folder_is_not_listed_and_moves_stay_private(client, svc, notes):
    unlock(client)
    assert (
        client.put("/api/notes/folder/private", json={"path": "Reviews", "private": True, "hidden": True}).status_code
        == 200
    )
    assert client.post("/api/notes/folder/move", json={"path": "Reviews", "to": "Work/Reviews"}).status_code == 200
    client.post("/api/private/lock")
    o = client.get("/api/notes").get_json()
    assert not any(f.startswith("Work/Reviews") for f in o["folders"]) and o["private_folders"] == {}
    assert client.get("/api/notes/note?path=Work/Reviews/Nature/report.md").status_code == 404


def test_ai_apps_never_see_private_notes_folders(client, svc, notes, monkeypatch):
    unlock(client)
    monkeypatch.setitem(private._process, "restricted", True)
    server = build_server(svc)
    reply = server.handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "get_note", "arguments": {"path": "Reviews/Nature/report.md"}},
        }
    )
    assert "Zebracorn" not in json.dumps(reply)
    assert "Reviews" not in json.dumps(svc.note_service.overview()["folders"])  # not even its name


def test_answers_with_private_items_are_never_kept(client, svc, lib):
    # locked: nothing private in the answers, which may be kept offline
    r = client.get("/api/items")
    assert "X-Synapse-Private" not in r.headers
    pdf = client.get("/pdfs/manuscript.pdf")
    assert pdf.status_code == 404
    unlock(client)
    r = client.get("/api/items")
    assert r.headers["X-Synapse-Private"] == "1" and r.headers["Cache-Control"] == "no-store"
    secret = next(p for p in r.get_json()["items"] if p["id"] == lib["secret"]["id"])
    assert secret["private"] is True
    assert client.get(f"/api/items/{lib['secret']['id']}").get_json()["private"] is True
    assert client.get("/pdfs/manuscript.pdf").headers["X-Synapse-Private"] == "1"
    # the app's own files are kept as usual
    assert "X-Synapse-Private" not in client.get("/api/offline/shell").headers
