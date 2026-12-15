"""Candidate portrait photos of one author, for the user to pick from.

1. Wikimedia Commons, through Wikidata: the person is found from an identifier, never by name
   alone: their ORCID (property P496), or a paper of theirs in the library (the article's DOI,
   P356, and its authors, P50). Their image (P18) is used if its licence is free (public domain,
   CC0, CC BY, CC BY-SA); its licence and author are kept for the credit line.
2. Google Images, through SerpApi (the user's own key): "Given Family" and the institution, with
   Google's face filter; results on the institution's own web site first.
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from urllib.parse import urlsplit

from backend.plugins import HttpError, PluginError, scholarly

from .ranking import fold, name_key

WIKIDATA = "https://www.wikidata.org/w/api.php"
COMMONS = "https://commons.wikimedia.org/w/api.php"
SERPAPI = "https://serpapi.com/search.json"
FREE_LICENSE = re.compile(r"^(public domain|pd\b|pd-|cc0|cc[ -]by(-sa)?\b)", re.I)
NOT_A_PORTRAIT = re.compile(r"signature|autograph|drawing|diagram|graph|plot|logo|grave|tomb|group|team", re.I)
MIN_SIDE = 400
WIDEST, TALLEST = 1.25, 1 / 1.8  # width / height of a usable portrait
MAX_CANDIDATES = 4
MAGIC = {b"\xff\xd8\xff": ".jpg", b"\x89PNG": ".png", b"RIFF": ".webp"}


def ext_of(content: bytes) -> str | None:
    return next((ext for head, ext in MAGIC.items() if content.startswith(head)), None)


def file_stem(key: str) -> str:
    """A safe file name for an author key (family|initial)."""
    return f"{fold(key.split('|')[0])[:30] or 'author'}-{hashlib.sha1(key.encode()).hexdigest()[:8]}"


# ----------------------------------------------------------------------------- Wikimedia
def _claims(entity: dict, prop: str) -> list:
    out = []
    for c in (entity.get("claims") or {}).get(prop) or []:
        value = ((c.get("mainsnak") or {}).get("datavalue") or {}).get("value")
        if value is not None:
            out.append(value)
    return out


def _year(entity: dict, prop: str) -> int | None:
    for v in _claims(entity, prop):
        m = re.match(r"[+-]?(\d{1,4})-", str(v.get("time", "")) if isinstance(v, dict) else "")
        if m:
            return int(m.group(1))
    return None


def _search(http, statement: str) -> list[str]:
    r = http.get(
        WIKIDATA,
        params={"action": "query", "list": "search", "srsearch": f"haswbstatement:{statement}", "format": "json"},
    )
    return [hit["title"] for hit in (r.json().get("query") or {}).get("search") or [] if hit.get("title")]


def _entities(http, ids: list[str]) -> dict[str, dict]:
    if not ids:
        return {}
    r = http.get(
        WIKIDATA,
        params={
            "action": "wbgetentities",
            "ids": "|".join(ids[:50]),
            "props": "claims|labels",
            "languages": "en",
            "format": "json",
        },
    )
    return r.json().get("entities") or {}


def _label(entity: dict) -> str:
    return ((entity.get("labels") or {}).get("en") or {}).get("value") or ""


def _is_them(entity: dict, person: dict) -> bool:
    family, given = scholarly.parse_display_name(_label(entity))
    if name_key(family, given) != person["key"]:
        return False
    years = [p["year"] for p in person["papers"] if isinstance(p.get("year"), int)]
    born, died = _year(entity, "P569"), _year(entity, "P570")
    if years and born and born > min(years) - 18:
        return False
    return not (years and died and died < max(years) - 5)


def wikidata_person(http, person: dict, orcid: str | None) -> tuple[dict | None, str]:
    """(the Wikidata entity of ``person``, how it was found: "orcid" | "doi"), or (None, "")
    when it is not found, or two routes find two different people."""
    by_orcid = _search(http, f"P496={orcid}") if orcid else []
    by_doi: list[str] = []
    for paper in person["papers"][:3]:
        if not paper.get("doi"):
            continue
        articles = _search(http, f"P356={paper['doi'].upper()}")
        for article in _entities(http, articles[:1]).values():
            by_doi += [v["id"] for v in _claims(article, "P50") if isinstance(v, dict) and v.get("id")]
        if by_doi:
            break
    found = _entities(http, list(dict.fromkeys(by_orcid[:2] + by_doi)))
    orcid_hits = [q for q in by_orcid[:2] if q in found and _is_them(found[q], person)]
    doi_hits = list(dict.fromkeys(q for q in by_doi if q in found and _is_them(found[q], person)))
    if len(set(orcid_hits)) > 1 or len(doi_hits) > 1 or (orcid_hits and doi_hits and orcid_hits[0] != doi_hits[0]):
        return None, ""
    if orcid_hits:
        return {**found[orcid_hits[0]], "id": orcid_hits[0]}, "orcid"
    if doi_hits:
        return {**found[doi_hits[0]], "id": doi_hits[0]}, "doi"
    return None, ""


def _plain(html: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html or "")).strip()


def commons_photo(http, filename: str) -> dict | None:
    """The 1024 px copy of a Commons file with its licence, or None if it is not a free photo."""
    r = http.get(
        COMMONS,
        params={
            "action": "query",
            "titles": f"File:{filename}",
            "prop": "imageinfo",
            "iiprop": "url|mime|size|extmetadata",
            "iiurlwidth": 1024,
            "format": "json",
        },
    )
    pages = (r.json().get("query") or {}).get("pages") or {}
    info = next((p.get("imageinfo", [None])[0] for p in pages.values() if p.get("imageinfo")), None)
    if not info or info.get("mime") != "image/jpeg":
        return None
    meta = {k: (v or {}).get("value", "") for k, v in (info.get("extmetadata") or {}).items()}
    license_name = _plain(meta.get("LicenseShortName", ""))
    if not FREE_LICENSE.match(license_name):
        return None
    if NOT_A_PORTRAIT.search(filename) or NOT_A_PORTRAIT.search(meta.get("Categories", "")):
        return None
    width, height = info.get("width") or 0, info.get("height") or 0
    if min(width, height) < MIN_SIDE:
        return None
    return {
        "image_url": info.get("thumburl") or info.get("url"),
        "page_url": info.get("descriptionurl") or "",
        "license": license_name,
        "license_url": meta.get("LicenseUrl", ""),
        "artist": _plain(meta.get("Artist", "")),
        "width": width,
        "height": height,
    }


# ----------------------------------------------------------------------------- Google Images
def google_results(http, name: str, institution: str | None, key: str) -> list[dict]:
    """SerpApi's Google Images results for the person: ``original``, its size, ``link`` (the page)."""
    query = f'"{name}"' + (f" {institution}" if institution else "")
    r = http.get(
        SERPAPI,
        params={"engine": "google_images", "q": query, "tbs": "itp:face", "api_key": key},
        cache=False,
        raise_for_status=False,
    )
    if r.status in (401, 403):
        raise PluginError("SerpApi refused the API key: check it in the plugin's settings.")
    if r.status == 429:
        raise HttpError("SerpApi: this month's searches are used up.", 429)
    if r.status >= 400:
        raise HttpError(f"SerpApi answered {r.status}", r.status)
    return [x for x in r.json().get("images_results") or [] if isinstance(x, dict) and x.get("original")]


def usable(result: dict) -> bool:
    w, h = result.get("original_width") or 0, result.get("original_height") or 0
    return min(w, h) >= MIN_SIDE and TALLEST <= w / h <= WIDEST


def on_domain(url: str, domain: str | None) -> bool:
    host = (urlsplit(url or "").hostname or "").lower()
    return bool(domain) and (host == domain or host.endswith(f".{domain}"))


# ----------------------------------------------------------------------------- together
def find(http, person: dict, info: dict, folder: Path, serpapi_key: str | None) -> list[dict]:
    """Up to MAX_CANDIDATES photos of ``person`` saved in ``folder``, best first, each a row for
    the ``photos`` table (without ``author``)."""
    folder.mkdir(parents=True, exist_ok=True)
    stem = file_stem(person["key"])
    out: list[dict] = []

    def save(content: bytes, row: dict) -> None:
        ext = ext_of(content)
        if ext:
            name = f"{stem}-{len(out) + 1}{ext}"
            (folder / name).write_bytes(content)
            out.append({**row, "file": name})

    entity, how = wikidata_person(http, person, info.get("orcid"))
    if entity:
        info["wikidata"] = entity["id"]
        for filename in _claims(entity, "P18")[:1]:
            photo = commons_photo(http, filename)
            if photo and photo["image_url"]:
                try:
                    save(http.get(photo["image_url"]).content, {"source": "wikimedia", "match": how, **photo})
                except (HttpError, PluginError):
                    pass  # Commons failing for one photo: the web search may still find some
    if serpapi_key and len(out) < MAX_CANDIDATES:
        results = [x for x in google_results(http, person["name"], info.get("institution"), serpapi_key) if usable(x)]
        results.sort(key=lambda x: not on_domain(x.get("link", ""), info.get("inst_domain")))
        for x in results:
            if len(out) >= MAX_CANDIDATES:
                break
            try:
                got = http.get_image(x["original"])
            except (HttpError, PluginError):
                continue  # a site that refuses or sends something else: try the next result
            row = {
                "source": "google",
                "match": "search",
                "image_url": x["original"],
                "page_url": x.get("link") or "",
                "width": x.get("original_width"),
                "height": x.get("original_height"),
            }
            save(got.content, row)
    return out
