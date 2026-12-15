"""Who is influential in this library: offline, from the library's own papers, the stored citation
graph and the notes' citations. OpenAlex's global counts are mixed in later (``final_scores``).

For each library paper p by author a:
    personal(a) = sum over p of w_pos(a, p) * (1 + 0.5 * cited_by_library(p) + 1.0 * notes_citing(p))
with w_pos 1 for the first or last author, 0.5 for a middle one and 0.1 on papers with more than
20 authors, so a large collaboration does not make everyone on it influential.
"""

from __future__ import annotations

import math
import random
import unicodedata

from backend.plugins import scholarly

LIBRARY_CITE = 0.5
NOTE_CITE = 1.0
LARGE_TEAM = 20
MIN_PAPERS = 2
PERSONAL_SHARE = 0.75  # the rest is the author's citations worldwide (log scale)
RARITIES = [(0.05, "legendary"), (0.20, "epic"), (0.50, "rare"), (2.0, "common")]
# How often each rarity comes: the same shares as the bands, so the legendary ones stay rare.
ODDS = {"legendary": 0.05, "epic": 0.15, "rare": 0.30, "common": 0.50}


def fold(text: str) -> str:
    """Lowercase ASCII letters only: accents, case, hyphens and spaces do not tell people apart."""
    plain = unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode()
    return "".join(ch for ch in plain.lower() if ch.isalpha())


def name_key(family: str, given: str) -> str:
    """family|initial, the grouping the library's other author matching uses."""
    return f"{fold(family)}|{fold(given)[:1]}"


def key_of_display(name: str) -> str | None:
    """The key of a name written "Given Family" (a setting), or None for an empty one."""
    family, given = scholarly.parse_display_name(name.strip())
    return name_key(family, given) if fold(family) else None


def position_weight(index: int, count: int) -> float:
    if count > LARGE_TEAM:
        return 0.1
    return 1.0 if index in (0, count - 1) else 0.5


def candidates(
    items: list[dict],
    cited_by_library: dict[str, int],
    note_cites: dict[str, int],
    leave_out: set[str],
) -> list[dict]:
    """Authors with at least MIN_PAPERS papers in the library, best personal score first:
    ``{"key", "name", "personal", "papers": [{"id", "doi", "title", "year", "weight"}]}``."""
    people: dict[str, dict] = {}
    for item in items:
        authors = scholarly.split_authors(item.get("authors") or "")
        cites = cited_by_library.get(item["id"], 0)
        noted = note_cites.get((item.get("citation_key") or "").lower(), 0)
        worth = 1 + LIBRARY_CITE * cites + NOTE_CITE * noted
        seen: set[str] = set()
        for i, (family, given) in enumerate(authors):
            key = name_key(family, given)
            if not fold(family) or key in leave_out or key in seen:
                continue
            seen.add(key)
            weight = position_weight(i, len(authors))
            who = people.setdefault(key, {"key": key, "names": {}, "personal": 0.0, "papers": []})
            full = f"{given} {family}".strip()
            who["names"][full] = who["names"].get(full, 0) + 1
            who["personal"] += weight * worth
            who["papers"].append(
                {
                    "id": item["id"],
                    "doi": scholarly.norm_doi(item.get("doi")),
                    "title": item.get("title") or "",
                    "year": item.get("year"),
                    "weight": weight * worth,
                }
            )
    out = []
    for who in people.values():
        if len(who["papers"]) < MIN_PAPERS:
            continue
        # the most common spelling, the longest on a tie ("Jane Doe" over "J. Doe")
        name = max(who["names"], key=lambda n: (who["names"][n], len(n)))
        papers = sorted(who["papers"], key=lambda p: -p["weight"])
        out.append({"key": who["key"], "name": name, "personal": round(who["personal"], 3), "papers": papers})
    out.sort(key=lambda c: (-c["personal"], c["name"]))
    return out


def final_scores(people: list[dict]) -> list[dict]:
    """Mix the personal score with the worldwide citations (``citations``, None when unknown),
    each scaled to 0–1 over these people (``score``); best first."""
    top_personal = max((p["personal"] for p in people), default=0) or 1
    top_global = max((math.log1p(p.get("citations") or 0) for p in people), default=0) or 1
    for p in people:
        p["score"] = round(
            PERSONAL_SHARE * p["personal"] / top_personal
            + (1 - PERSONAL_SHARE) * math.log1p(p.get("citations") or 0) / top_global,
            4,
        )
    return sorted(people, key=lambda p: (-p["score"], p["name"]))


def rarity(rank: int, total: int) -> str:
    """By rank among the library's candidates: the top 5 % legendary, then 15 % epic, 30 % rare."""
    share = (rank - 1) / max(total, 1)  # the first is always legendary
    return next(name for limit, name in RARITIES if share < limit)


def next_rarity(collected: dict[str, int], available: set[str], rng: random.Random | None = None) -> str | None:
    """The rarity of the next author, among those with authors left (``available``): drawn by
    ODDS, except for the very first author of a collection, who is the rarest (the library's most
    influential author)."""
    left = [r for r in ODDS if r in available]
    if not left:
        return None
    if not sum(collected.values()):
        return left[0]
    return (rng or random).choices(left, weights=[ODDS[r] for r in left])[0]
