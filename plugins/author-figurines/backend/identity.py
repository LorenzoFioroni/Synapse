"""Who an author is, from the papers of theirs that the library holds: OpenAlex knows each work's
authors as disambiguated records (an OpenAlex id, often an ORCID), so two people with the same
surname and initial are told apart by their papers, never by name alone."""

from __future__ import annotations

from collections import Counter
from urllib.parse import urlsplit

from backend.plugins import scholarly

from .ranking import name_key

OPENALEX = "https://api.openalex.org"
BATCH = 50  # DOIs in one "a|b|c" filter
PAPERS_PER_AUTHOR = 5


def _short(url: str | None) -> str | None:
    """The last part of an OpenAlex or ORCID address: A5023888391, 0000-0002-1825-0097."""
    return url.rstrip("/").rsplit("/", 1)[-1] if url else None


def works_by_doi(http, dois: list[str]) -> dict[str, list[dict]]:
    """{DOI: the work's authorships} for the DOIs OpenAlex knows."""
    out: dict[str, list[dict]] = {}
    wanted = sorted({d for d in dois if d and "|" not in d and "," not in d})
    for i in range(0, len(wanted), BATCH):
        chunk = wanted[i : i + BATCH]
        r = http.get(
            f"{OPENALEX}/works",
            params={"filter": "doi:" + "|".join(chunk), "per-page": BATCH, "select": "doi,authorships"},
        )
        for w in r.json().get("results") or []:
            doi = scholarly.norm_doi(w.get("doi"))
            if doi:
                out[doi] = w.get("authorships") or []
    return out


def _authorship_key(a: dict) -> set[str]:
    keys = set()
    for name in ((a.get("author") or {}).get("display_name"), a.get("raw_author_name")):
        if name:
            family, given = scholarly.parse_display_name(name)
            keys.add(name_key(family, given))
    return keys


def resolve(http, person: dict, works: dict[str, list[dict]], institutions: dict[str, str | None]) -> dict:
    """OpenAlex's record of ``person`` (a candidate from ranking.py): ``openalex``, ``orcid``,
    ``citations``, ``h_index``, ``institution``, ``inst_domain`` and ``ambiguous`` (their papers
    point at two different people). Empty values when OpenAlex does not know them."""
    found: Counter[str] = Counter()
    orcids: dict[str, str] = {}
    for paper in person["papers"][:PAPERS_PER_AUTHOR]:
        for a in works.get(paper["doi"] or "", []):
            if person["key"] in _authorship_key(a):
                aid = _short((a.get("author") or {}).get("id"))
                if aid:
                    found[aid] += 1
                    if (a.get("author") or {}).get("orcid"):
                        orcids[aid] = _short(a["author"]["orcid"]) or ""
    info: dict = {"openalex": None, "orcid": None, "citations": None, "h_index": None}
    info.update(institution=None, inst_domain=None, ambiguous=False)
    if not found:
        return info
    (best, n), *rest = found.most_common()
    info["ambiguous"] = bool(rest) and rest[0][1] * 2 >= n
    info["openalex"] = best
    r = http.get(
        f"{OPENALEX}/authors/{best}",
        params={"select": "id,orcid,cited_by_count,summary_stats,last_known_institutions"},
    )
    a = r.json()
    info["orcid"] = _short(a.get("orcid")) or orcids.get(best)
    info["citations"] = a.get("cited_by_count")
    info["h_index"] = (a.get("summary_stats") or {}).get("h_index")
    inst = next(iter(a.get("last_known_institutions") or []), None)
    if inst:
        info["institution"] = inst.get("display_name")
        iid = _short(inst.get("id"))
        if iid and iid not in institutions:
            home = http.get(f"{OPENALEX}/institutions/{iid}", params={"select": "homepage_url"}).json()
            host = (urlsplit(home.get("homepage_url") or "").hostname or "").lower()
            institutions[iid] = host.removeprefix("www.") or None
        info["inst_domain"] = institutions.get(iid) if iid else None
    return info
