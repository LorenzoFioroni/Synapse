"""Changes to papers made on a device while Synapse could not be reached (docs/offline.md): a
paper's fields, tags and folders merge field by field with what changed here meanwhile; the
batch read a device saves papers with."""

import time

OFFLINE = {"X-Synapse-Offline": str(int(time.time() * 1000))}
FORCE = {**OFFLINE, "X-Synapse-Offline-Force": "1"}


def make(client, **data):
    r = client.post("/api/items", json={"item_type": "journalArticle", "title": "Lindblad", **data})
    assert r.status_code == 201, r.json
    return r.json


def test_an_offline_edit_of_a_field_unchanged_here_goes_in(client):
    it = make(client, journal="PRA")
    r = client.patch(
        f"/api/items/{it['id']}", json={"journal": "PRX", "_offline_base": {"journal": "PRA"}}, headers=OFFLINE
    )
    assert r.status_code == 200 and r.json["journal"] == "PRX"


def test_fields_changed_on_both_sides_ask_and_the_others_merge(client):
    it = make(client, journal="PRA", year="2020")
    client.patch(f"/api/items/{it['id']}", json={"journal": "Nature"})  # here, meanwhile
    r = client.patch(
        f"/api/items/{it['id']}",
        json={"journal": "PRX", "year": "2021", "_offline_base": {"journal": "PRA", "year": "2020"}},
        headers=OFFLINE,
    )
    assert r.status_code == 409
    c = r.json["conflict"]
    assert c["fields"]["journal"] == {"mine": "PRX", "theirs": "Nature"} and c["retry"] == {"journal": "PRX"}
    now = client.get(f"/api/items/{it['id']}").json
    assert now["journal"] == "Nature" and str(now["year"]) == "2021"  # year merged, journal untouched
    r = client.patch(f"/api/items/{it['id']}", json=c["retry"], headers=FORCE)  # Keep mine
    assert r.status_code == 200 and r.json["journal"] == "PRX"


def test_the_same_change_on_both_sides_is_no_clash(client):
    it = make(client, journal="PRA")
    client.patch(f"/api/items/{it['id']}", json={"journal": "PRX"})
    r = client.patch(
        f"/api/items/{it['id']}", json={"journal": "PRX", "_offline_base": {"journal": "PRA"}}, headers=OFFLINE
    )
    assert r.status_code == 200


def test_tags_compare_in_any_order(client):
    it = make(client)
    client.patch(f"/api/items/{it['id']}", json={"tags": ["b", "a"]})
    r = client.patch(
        f"/api/items/{it['id']}", json={"tags": ["a", "b", "c"], "_offline_base": {"tags": ["a", "b"]}}, headers=OFFLINE
    )
    assert r.status_code == 200 and sorted(r.json["tags"]) == ["a", "b", "c"]


def test_an_ordinary_edit_ignores_a_base(client):
    it = make(client, journal="PRA")
    client.patch(f"/api/items/{it['id']}", json={"journal": "Nature"})
    r = client.patch(f"/api/items/{it['id']}", json={"journal": "PRX", "_offline_base": {"journal": "PRA"}})
    assert r.status_code == 200 and r.json["journal"] == "PRX"


def test_whole_items_by_ids(client):
    it = make(client, abstract="Open quantum systems.")
    lean = client.get(f"/api/items?ids={it['id']},nope").json
    assert "abstract" not in lean["items"][0] and lean["missing"] == ["nope"]
    full = client.get(f"/api/items?ids={it['id']}&full=1").json
    assert full["items"][0]["abstract"] == "Open quantum systems."
