"""The Author Figurines plugin (plugins/author-figurines) against fake OpenAlex, Wikidata, Commons
and SerpApi answers: who is ranked first, how people are told apart, which photos are kept."""

import base64
import importlib
import json
import time
from urllib.parse import parse_qs, urlsplit

import pytest

from backend.plugins import http as H

PID = "author-figurines"
ranking = importlib.import_module("plugins.author-figurines.backend.ranking")
portrait = importlib.import_module("plugins.author-figurines.backend.portrait")
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 300
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 500


class FakeResp:
    def __init__(self, status, body, headers=None):
        self.status_code = status
        self.reason = "OK" if status < 400 else "Error"
        self.headers = headers or {"Content-Type": "application/json"}
        self._body = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.encoding = "utf-8"

    def iter_content(self, n):
        yield self._body

    def close(self):
        pass


def authorship(aid, name, orcid=None):
    return {
        "author": {"id": f"https://openalex.org/{aid}", "display_name": name, "orcid": orcid},
        "raw_author_name": name,
    }


class Web:
    """The services, for a small library on Ising models: Jane Doe is the influential author."""

    def __init__(self):
        doe = authorship("A1", "Jane Doe", "https://orcid.org/0000-0001-0000-0001")
        roe = authorship("A2", "Richard Roe")
        self.works = {
            "10.1000/ising.1": [doe, roe],
            "10.1000/ising.2": [doe, authorship("A3", "Mary Major")],
            "10.1000/ising.3": [roe, doe],
        }
        self.serp_status = 200
        self.models = ["flux-kontext"]
        self.generated: list[dict] = []
        self.calls: list[tuple[str, str, dict]] = []

    def __call__(self, method, url, headers=None, **kw):
        parts = urlsplit(url)
        q = {k: v[0] for k, v in parse_qs(parts.query).items()}
        host, path = parts.hostname, parts.path
        self.calls.append((host, path, q))
        if host == "api.openalex.org" and path == "/works":
            dois = q["filter"].removeprefix("doi:").split("|")
            return FakeResp(
                200,
                {
                    "results": [
                        {"doi": f"https://doi.org/{d}", "authorships": self.works[d]} for d in dois if d in self.works
                    ]
                },
            )
        if host == "api.openalex.org" and path.startswith("/authors/"):
            aid = path.rsplit("/", 1)[1]
            cites = {"A1": 5000, "A2": 40, "A3": 10}[aid]
            return FakeResp(
                200,
                {
                    "orcid": "https://orcid.org/0000-0001-0000-0001" if aid == "A1" else None,
                    "cited_by_count": cites,
                    "summary_stats": {"h_index": 30},
                    "last_known_institutions": [
                        {"id": "https://openalex.org/I1", "display_name": "Example University"}
                    ],
                },
            )
        if host == "api.openalex.org" and path == "/institutions/I1":
            return FakeResp(200, {"homepage_url": "https://www.example.edu/"})
        if host == "www.wikidata.org":
            if q["action"] == "query":
                hits = {"haswbstatement:P496=0000-0001-0000-0001": ["Q1"]}.get(q["srsearch"], [])
                return FakeResp(200, {"query": {"search": [{"title": t} for t in hits]}})
            entities = {
                "Q1": {
                    "labels": {"en": {"value": "Jane Doe"}},
                    "claims": {
                        "P18": [{"mainsnak": {"datavalue": {"value": "Jane Doe 2019.jpg"}}}],
                        "P569": [{"mainsnak": {"datavalue": {"value": {"time": "+1970-01-01T00:00:00Z"}}}}],
                    },
                }
            }
            return FakeResp(200, {"entities": {i: entities[i] for i in q["ids"].split("|") if i in entities}})
        if host == "commons.wikimedia.org":
            info = {
                "mime": "image/jpeg",
                "width": 2000,
                "height": 2500,
                "thumburl": "https://upload.wikimedia.org/thumb/jane.jpg",
                "descriptionurl": "https://commons.wikimedia.org/wiki/File:Jane_Doe_2019.jpg",
                "extmetadata": {
                    "LicenseShortName": {"value": "CC BY-SA 4.0"},
                    "LicenseUrl": {"value": "https://creativecommons.org/licenses/by-sa/4.0"},
                    "Artist": {"value": '<a href="x">A. Photographer</a>'},
                    "Categories": {"value": "Physicists|Portraits"},
                },
            }
            return FakeResp(200, {"query": {"pages": {"1": {"imageinfo": [info]}}}})
        if host == "serpapi.com":
            if self.serp_status != 200:
                return FakeResp(self.serp_status, {"error": "Invalid API key"})
            results = [
                {"original": "https://news.example.com/wide.jpg", "original_width": 1600, "original_height": 600},
                {"original": "https://news.example.com/doe.jpg", "original_width": 800, "original_height": 1000},
                {"original": "https://broken.example.com/doe.jpg", "original_width": 800, "original_height": 1000},
                {
                    "original": "https://people.example.edu/doe.jpg",
                    "original_width": 600,
                    "original_height": 800,
                    "link": "https://people.example.edu/doe",
                },
            ]
            return FakeResp(200, {"images_results": results})
        if host in ("upload.wikimedia.org", "news.example.com", "people.example.edu"):
            return FakeResp(200, JPEG, {"Content-Type": "image/jpeg"})
        if host == "127.0.0.1" and path == "/v1/models":
            return FakeResp(200, {"data": [{"id": m} for m in self.models]})
        if host == "127.0.0.1" and path == "/v1/images/generations":
            self.generated.append(kw["json"])
            return FakeResp(200, {"data": [{"b64_json": base64.b64encode(PNG).decode()}]})
        if host == "broken.example.com":
            return FakeResp(200, b"<html>", {"Content-Type": "text/html"})
        raise AssertionError(url)


@pytest.fixture(autouse=True)
def _bundled(bundled):
    """This plugin comes with Synapse (plugins/)."""


@pytest.fixture
def web(monkeypatch):
    w = Web()
    monkeypatch.setattr(H.requests, "request", w)
    monkeypatch.setattr(H, "_local_request", w)  # LocalAI, on this computer
    monkeypatch.setattr(H, "DEFAULT_GAP", 0)
    return w


def library(client):
    for n, authors in (
        (1, "Doe, Jane; Roe, Richard"),
        (2, "Doe, Jane; Major, Mary"),
        (3, "Roe, Richard; Doe, J."),
        (4, "Major, Mary; Smith, Ann; Doe, Jane"),
    ):
        client.post(
            "/api/items",
            json={"title": f"Ising paper {n}", "authors": authors, "doi": f"10.1000/ising.{n}", "year": 2015 + n},
        )


def wait_for(client, cond, timeout=8.0):
    end = time.time() + timeout
    while time.time() < end:
        st = client.get(f"/api/plugins/{PID}/status").get_json()
        if cond(st):
            return st
        time.sleep(0.1)
    raise AssertionError(st)


def start(client, svc, **settings):
    """Turn the plugin on (its first run, on an empty library, finds nothing) and set it up."""
    svc.plugins.private_network = True  # no name lookups for the fake hosts
    if settings:
        client.put(f"/api/plugin-host/{PID}/settings", json=settings)
    assert client.post(f"/api/plugin-host/{PID}/enable").get_json()["plugin"]["running"]
    return wait_for(client, lambda s: s["last_run"] and not s["running"])


def run(client, key=None):
    """Fill the library and run again, as Find Now does."""
    if key:
        assert client.put(f"/api/plugins/{PID}/serpapi-key", json={"key": key}).get_json()["serpapi_key_set"]
    before = client.get(f"/api/plugins/{PID}/status").get_json()["runs"]
    client.post(f"/api/plugins/{PID}/run")
    return wait_for(client, lambda s: s["runs"] > before and not s["running"])


def test_it_is_bundled_and_off(client):
    p = next(p for p in client.get("/api/plugin-host").get_json()["plugins"] if p["id"] == PID)
    assert p["source"] == "bundled" and not p["enabled"]


def test_ranking_identity_and_photos(client, svc, web):
    start(client, svc, per_run=1, own_names=["Ann Smith"])
    library(client)
    st = run(client, key="abc123")
    (doe,) = st["authors"]
    assert doe["name"] == "Jane Doe" and doe["rank"] == 1 and doe["rarity"] == "legendary"
    assert doe["institution"] == "Example University" and doe["citations"] == 5000 and len(doe["papers"]) == 4
    assert doe["status"] == "review"
    sources = [(p["source"], p["match"]) for p in doe["photos"]]
    # Commons first (found by ORCID), then Google results on the institution's own site first;
    # the wide one and the page that is not an image are skipped
    assert sources[0] == ("wikimedia", "orcid") and doe["photos"][0]["license"] == "CC BY-SA 4.0"
    assert doe["photos"][0]["artist"] == "A. Photographer"
    assert [p["page_url"] for p in doe["photos"][1:]] == ["https://people.example.edu/doe", ""]
    image = client.get(f"/api/plugins/{PID}/photo/{doe['photos'][0]['id']}")
    assert image.status_code == 200 and image.data == JPEG
    # the key never comes back, and the search was for the name and the institution
    assert "abc123" not in json.dumps(st)
    (serp,) = [q for host, _, q in web.calls if host == "serpapi.com"]
    assert serp["q"] == '"Jane Doe" Example University' and serp["engine"] == "google_images"
    # the run is not repeated before it is due
    calls = len(web.calls)
    client.post(f"/api/plugin-host/{PID}/disable")
    assert client.post(f"/api/plugin-host/{PID}/enable").get_json()["plugin"]["running"]
    time.sleep(0.5)
    assert len(web.calls) == calls


def test_next_run_skips_picked_and_handles_a_refused_key(client, svc, web):
    web.serp_status = 401
    start(client, svc, per_run=2)
    library(client)
    st = run(client, key="wrong1")
    by_name = {a["name"]: a for a in st["authors"]}
    assert by_name["Jane Doe"]["status"] == "review" and [p["source"] for p in by_name["Jane Doe"]["photos"]] == [
        "wikimedia"
    ]
    assert by_name["Richard Roe"]["status"] == "no_photo"
    assert "refused the API key" in st["last_note"]
    # nobody is picked twice
    st = run(client)
    assert sorted(a["name"] for a in st["authors"]) == ["Jane Doe", "Mary Major", "Richard Roe"]


def test_bad_keys_and_photo_ids_are_refused(client, svc, web):
    start(client, svc, web_search="none")
    assert client.put(f"/api/plugins/{PID}/serpapi-key", json={"key": "not a key!"}).status_code == 400
    assert client.get(f"/api/plugins/{PID}/photo/99").status_code == 400
    assert not [c for c in web.calls if c[0] == "serpapi.com"]


# ----------------------------------------------------------------- the parts, without the app
def test_candidates_weigh_position_library_and_note_citations():
    items = [
        {"id": "a", "authors": "Doe, Jane; Roe, Richard; Poe, Ed", "citation_key": "doe1"},
        {"id": "b", "authors": "Poe, Ed; Doe, Jane", "citation_key": "doe2"},
        {"id": "c", "authors": "Roe, Richard; Poe, Ed", "citation_key": "roe1"},
        {"id": "d", "authors": "; ".join(f"Big{i}, A" for i in range(25)) + "; Doe, Jane"},
    ]
    people = ranking.candidates(items, {"a": 2}, {"doe2": 3}, leave_out={"poe|e"})
    scores = {p["name"]: p["personal"] for p in people}
    # Doe: first on a (1 * (1 + 0.5*2)), last on b (1 * (1 + 3)), in a team of 26 on d (0.1)
    assert scores == {"Jane Doe": 6.1, "Richard Roe": 2.0}
    assert (
        ranking.rarity(1, 3) == "legendary" and ranking.rarity(2, 10) == "epic" and ranking.rarity(10, 10) == "common"
    )
    assert ranking.key_of_display("José Álvarez-Ruiz") == "alvarezruiz|j"


# ----------------------------------------------------------------- review and portraits
def test_pick_a_photo_and_make_the_figurine(client, svc, web):
    start(client, svc, per_run=1)
    library(client)
    (doe,) = run(client)["authors"]
    url = f"/api/plugins/{PID}/authors/doe%7Cj"
    assert client.post(f"{url}/choose", json={"image": base64.b64encode(b"<html>").decode()}).status_code == 400
    picked = base64.b64encode(JPEG).decode()
    assert client.post(f"{url}/choose", json={"photo_id": doe["photos"][0]["id"], "image": picked}).status_code == 200
    st = client.get(f"/api/plugins/{PID}/status").get_json()
    assert st["authors"][0]["status"] == "confirmed" and st["authors"][0]["photos"][0]["chosen"] == 1
    assert client.get(f"/api/plugins/{PID}/model-status").get_json()["ok"]
    client.post(f"/api/plugins/{PID}/make-now")
    st = wait_for(client, lambda s: s["authors"][0]["status"] == "made")
    (sent,) = web.generated
    assert sent["model"] == "flux-kontext" and sent["size"] == "944x1104" and sent["ref_images"] == [picked]
    assert sent["seed"] == 1 and "Pixar-like" in sent["prompt"] and "beard" not in sent["prompt"]
    assert client.get(f"/api/plugins/{PID}/figure/doe%7Cj").data == PNG
    # again with another seed, at the next night
    client.post(f"{url}/regenerate")
    assert client.get(f"/api/plugins/{PID}/status").get_json()["authors"][0]["status"] == "confirmed"
    client.post(f"/api/plugins/{PID}/make-now")
    wait_for(client, lambda s: s["authors"][0]["status"] == "made")
    assert web.generated[-1]["seed"] == 2
    # the wrong person: removed, and never picked again
    client.post(f"{url}/skip")
    assert client.get(f"/api/plugins/{PID}/figure/doe%7Cj").status_code == 400
    assert client.get(f"/api/plugins/{PID}/status").get_json()["authors"][0]["status"] == "rejected"


def test_none_of_these_and_a_missing_model(client, svc, web):
    web.models = ["qwen2.5-coder-1.5b"]
    start(client, svc, per_run=1)
    library(client)
    run(client)
    url = f"/api/plugins/{PID}/authors/doe%7Cj"
    client.post(f"{url}/none")
    st = client.get(f"/api/plugins/{PID}/status").get_json()
    assert st["authors"][0]["status"] == "no_photo" and st["authors"][0]["photos"] == []
    # a photo the user adds
    client.post(f"{url}/choose", json={"image": base64.b64encode(JPEG).decode()})
    client.post(f"/api/plugins/{PID}/make-now")
    st = wait_for(client, lambda s: "no model named flux-kontext" in s["model_status"])
    assert st["authors"][0]["status"] == "confirmed" and not web.generated


def test_the_night_window():
    from datetime import datetime

    at = lambda h: datetime(2026, 12, 14, h, 30)  # noqa: E731
    assert portrait.in_window(3, 6, at(3)) and portrait.in_window(3, 6, at(5)) and not portrait.in_window(3, 6, at(6))
    assert (
        portrait.in_window(22, 5, at(23)) and portrait.in_window(22, 5, at(2)) and not portrait.in_window(22, 5, at(12))
    )
