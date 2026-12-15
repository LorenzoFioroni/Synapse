"""How figurines are earned.

Each author picked gets a **quest** tied to their own work: cite one of their papers in a note,
annotate one of their PDFs, add another paper of theirs, or fetch the references of some of their
papers. Its figurine is unlocked when the quest is done and the portrait is made. Quests count only
what happens after they start (a ``baseline`` is kept), and distinct papers or notes, so saving the
same note again earns nothing.

**Milestones** reward research habits once each: an *upgrade* (a gold, then holographic frame for
a figurine the user chooses) or an *extra* author outside the weekly schedule.

Everything here works on a ``Snapshot`` of the library and notes, so it can be tested without the
app.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Any

from backend.plugins import scholarly

from .ranking import name_key

QUEST_ORDER = ("cite", "read", "trail", "map")
QUEST_TEXT = {  # for a goal of 1, then for more
    "cite": ("Cite one of their papers in a note", "Cite their papers {goal} times in your notes"),
    "read": ("Highlight or comment on one of their PDFs", "Highlight or comment on {goal} of their PDFs"),
    "trail": ("Add another paper of theirs to the library", "Add {goal} more papers of theirs to the library"),
    "map": ("Fetch the references of one of their papers", "Fetch the references of {goal} of their papers"),
}
# The rarer the figurine, the bigger its quest.
QUEST_SIZE = {"common": 1, "rare": 2, "epic": 3, "legendary": 5}
FRAMES = ("gold", "holo")


@dataclass
class Snapshot:
    """What the plugin reads before checking quests and milestones."""

    items: list[dict]
    cites: list[tuple[str, str]]  # (note path, citation key, lowercase)
    fetched: set[str]  # library items whose references were fetched
    annotations: dict[str, dict]  # item id -> {"count", "last"}
    tasks_done: int | None  # None: the tasks cannot be read
    note_days: set[str]  # ISO dates on which the user saved a note
    _by_author: dict[str, list[dict]] = field(default_factory=dict)

    def papers_of(self, key: str) -> list[dict]:
        """The library items ``key`` (family|initial) wrote."""
        if not self._by_author:
            for item in self.items:
                for family, given in scholarly.split_authors(item.get("authors") or ""):
                    self._by_author.setdefault(name_key(family, given), []).append(item)
        return self._by_author.get(key, [])


def _keys(papers: list[dict]) -> set[str]:
    return {(p.get("citation_key") or "").lower() for p in papers if p.get("citation_key")}


def _has_pdf(paper: dict) -> bool:
    return any((a.get("type") or "pdf") == "pdf" for a in paper.get("attachments") or [])


# ----------------------------------------------------------------------------- quests
def _goal(kind: str, rarity: str | None, papers: list[dict], snap: Snapshot, baseline) -> int:
    """The quest's size for this rarity, never more than the author's papers allow."""
    size = QUEST_SIZE.get(rarity or "", 1)
    if kind == "read":
        return max(1, min(size, sum(1 for p in papers if _has_pdf(p))))
    if kind == "map":
        return max(1, min(size, len({p["id"] for p in papers} - set(baseline))))
    return size


def new_quest(author_key: str, nth: int, snap: Snapshot, rarity: str | None = None) -> dict:
    """The quest of the ``nth`` author picked: the next kind in QUEST_ORDER that fits them, as big
    as their rarity says (QUEST_SIZE)."""
    papers = snap.papers_of(author_key)
    ids = {p["id"] for p in papers}
    unfetched = ids - snap.fetched
    quest: dict[str, Any] = {"kind": "trail", "baseline": len(papers)}
    for i in range(len(QUEST_ORDER)):
        kind = QUEST_ORDER[(nth + i) % len(QUEST_ORDER)]
        if kind == "cite" and _keys(papers):
            keys = _keys(papers)
            quest = {"kind": kind, "baseline": sorted(f"{n}|{k}" for n, k in snap.cites if k in keys)}
            break
        if kind == "read" and any(_has_pdf(p) for p in papers):
            quest = {"kind": kind, "baseline": {i: snap.annotations.get(i, {}).get("count", 0) for i in ids}}
            break
        if kind == "map" and unfetched:
            quest = {"kind": kind, "baseline": sorted(ids & snap.fetched)}
            break
        if kind == "trail":
            break
    return {**quest, "goal": _goal(quest["kind"], rarity, papers, snap, quest["baseline"]), "sized": True}


def resize_quest(author_key: str, quest: dict, rarity: str | None, snap: Snapshot) -> dict:
    """A quest given before quests grew with rarity, made as big as its rarity says."""
    goal = _goal(quest["kind"], rarity, snap.papers_of(author_key), snap, quest["baseline"])
    return {**quest, "goal": max(goal, quest.get("goal", 1)), "sized": True}


def quest_text(quest: dict) -> str:
    one, many = QUEST_TEXT[quest["kind"]]
    goal = quest.get("goal", 1)
    return one if goal == 1 else many.format(goal=goal)


def quest_progress(author_key: str, quest: dict, snap: Snapshot) -> int:
    """How far the quest is, from 0 to its goal."""
    papers = snap.papers_of(author_key)
    kind, base, goal = quest["kind"], quest["baseline"], quest.get("goal", 1)
    if kind == "cite":
        keys, before = _keys(papers), set(base)
        done = {f"{n}|{k}" for n, k in snap.cites if k in keys} - before
    elif kind == "read":
        done = {p["id"] for p in papers if snap.annotations.get(p["id"], {}).get("count", 0) > base.get(p["id"], 0)}
    elif kind == "map":
        done = ({p["id"] for p in papers} & snap.fetched) - set(base)
    else:
        return min(goal, max(0, len(papers) - int(base)))
    return min(goal, len(done))


# ----------------------------------------------------------------------------- milestones
@dataclass(frozen=True)
class Milestone:
    id: str
    title: str
    text: str
    goal: int
    reward: str  # upgrade | extra


MILESTONES = (
    Milestone("first_shelf", "First Shelf", "Unlock 3 figurines", 3, "extra"),
    Milestone("librarian_1", "Librarian I", "100 papers in the library", 100, "upgrade"),
    Milestone("librarian_2", "Librarian II", "250 papers in the library", 250, "upgrade"),
    Milestone("librarian_3", "Librarian III", "500 papers in the library", 500, "upgrade"),
    Milestone("well_cited", "Well Cited", "A note citing 20 different papers", 20, "upgrade"),
    Milestone("weaver", "Weaver", "50 different papers cited across your notes", 50, "extra"),
    Milestone("steady_hand", "Steady Hand", "Write in your notes on 5 days of one week", 5, "upgrade"),
    Milestone("marathon", "Marathon", "4 such weeks in a row", 4, "extra"),
    Milestone("done_and_dusted", "Done and Dusted", "Complete 25 tasks", 25, "upgrade"),
    Milestone("cartographer", "Cartographer", "Fetch the references of 100 papers", 100, "upgrade"),
    Milestone("close_reader", "Close Reader", "Annotate the PDFs of 25 papers", 25, "upgrade"),
    Milestone("full_house", "Full House", "Unlock every figurine of one rarity (at least 2)", 1, "extra"),
)


def _weeks(days: set[str]) -> tuple[int, int]:
    """(most note days in one ISO week, longest run of consecutive weeks with 5 or more)."""
    per_week: dict[tuple[int, int], int] = {}
    for d in days:
        try:
            y, w, _ = date.fromisoformat(d).isocalendar()
        except ValueError:
            continue
        per_week[(y, w)] = per_week.get((y, w), 0) + 1
    full = sorted(date.fromisocalendar(y, w, 1) for (y, w), n in per_week.items() if n >= 5)
    best = run = 0
    for i, monday in enumerate(full):
        run = run + 1 if i and monday - full[i - 1] == timedelta(weeks=1) else 1
        best = max(best, run)
    return max(per_week.values(), default=0), best


def milestone_values(snap: Snapshot, authors: list[dict]) -> dict[str, int]:
    """Each milestone's current value, to compare with its goal."""
    library_keys = {(i.get("citation_key") or "").lower() for i in snap.items if i.get("citation_key")}
    per_note: dict[str, set[str]] = {}
    for note, key in snap.cites:
        if key in library_keys:
            per_note.setdefault(note, set()).add(key)
    most_days, streak = _weeks(snap.note_days)
    live = [a for a in authors if a["status"] != "rejected"]
    unlocked = [a for a in live if a.get("unlocked_at")]
    by_rarity: dict[str, list[dict]] = {}
    for a in live:
        by_rarity.setdefault(a.get("rarity") or "", []).append(a)
    full_house = any(len(group) >= 2 and all(a.get("unlocked_at") for a in group) for group in by_rarity.values())
    papers = len(snap.items)
    return {
        "first_shelf": len(unlocked),
        "librarian_1": papers,
        "librarian_2": papers,
        "librarian_3": papers,
        "well_cited": max((len(k) for k in per_note.values()), default=0),
        "weaver": len(set().union(*per_note.values())) if per_note else 0,
        "steady_hand": most_days,
        "marathon": streak,
        "done_and_dusted": snap.tasks_done or 0,
        "cartographer": len(snap.fetched),
        "close_reader": sum(1 for v in snap.annotations.values() if v.get("count")),
        "full_house": int(full_house),
    }
