"""Private folders: library folders whose items only an unlocked device sees.

A folder is made private in the sidebar (``private_folders`` in ``library.db``). Every item in it,
or in one of its subfolders, is a private item, wherever else it is filed. While a device has not
unlocked them (with a passkey or the password for locked notes), private items do not exist for it:
the item list, searches, counts, the Trash, duplicates, attachments and their PDFs, annotations,
references, exports, paper notes and everything else that reads the library through
``PaperRepository`` leave them out, and their subfolders are not listed. A private folder marked
``hidden`` is not listed either until the device unlocks.

The lock is enforced by the server, not by encryption: whoever can read the data folder on the
server can read private items.

Who is asking decides what is seen. ``create_app`` sets the scope of each request: a page of the
app on a device (``set_scope(device)``), or no one (an AI app at /mcp, the companion, a token).
Code running outside a request (background work in the app) sees everything, except where it is
about to send something away: plugins and the background reference fetching run ``restricted()``.
``mcp_server.py`` calls ``restrict_process()``: the MCP server never sees private items.

Unlocking gives one device (every page of it) access for ``timeout`` seconds, postponed by use
(``touch``); reading does not postpone it. The grants live in memory: a restart locks everything.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
from typing import ParamSpec, TypeVar

from .db import Database, utcnow

SCHEMA = """
CREATE TABLE IF NOT EXISTS private_folders (
    folder_id INTEGER PRIMARY KEY,
    hidden INTEGER NOT NULL DEFAULT 0,
    date_added TEXT
);
"""

# The private folders and all their subfolders.
_CLOSED = """
WITH RECURSIVE closed(id) AS (
    SELECT folder_id FROM private_folders WHERE folder_id IN (SELECT id FROM folders)
    UNION SELECT f.id FROM folders f JOIN closed c ON f.parent_id = c.id
)
"""

P = ParamSpec("P")
R = TypeVar("R")

# On an answer that may hold private items: "1" (sw.js keeps no offline copy of it, and it gets
# Cache-Control: no-store) or "0" (a file known not to be private). See create_app.
HEADER = "X-Synapse-Private"

MAX_GRANTS = 200  # unlocked devices kept at once (the oldest goes first)
DEFAULT_TIMEOUT = 5 * 60


def apply_schema(c: sqlite3.Connection) -> None:
    for stmt in SCHEMA.split(";"):
        if stmt.strip():
            c.execute(stmt)


class PrivateError(ValueError):
    status = 400

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


# Who is asking: a device (str), or _NOBODY. None: code outside a request, which sees everything
# unless the process is restricted (the MCP server).
_NOBODY = object()
_scope: ContextVar[object] = ContextVar("synapse_private_scope", default=None)
_process = {"restricted": False}


def set_scope(device: str | None):
    """For a request hook: a page of the app on ``device``, or (None) a caller that never sees
    private items. Returns the token ``reset_scope`` takes."""
    return _scope.set(device if device else _NOBODY)


def reset_scope(token) -> None:
    _scope.reset(token)


def restrict_process() -> None:
    """Nothing in this process ever sees private items (the MCP server)."""
    _process["restricted"] = True


def _device() -> str | None:
    s = _scope.get()
    return s if isinstance(s, str) else None


def asking_device() -> bool:
    """Whether a device's page is asking (not an AI app, a plugin or background work): only it is
    told that a locked private folder exists."""
    return _device() is not None


@contextmanager
def nobody() -> Iterator[None]:
    """Run as no one, even in a request of a device that unlocked: what is sent to an AI app."""
    token = _scope.set(_NOBODY)
    try:
        yield
    finally:
        _scope.reset(token)


@contextmanager
def restricted() -> Iterator[None]:
    """Run as no one, unless this is a request of a device that unlocked: what plugins read and
    what background work sends online never holds a private item it was not shown with."""
    token = _scope.set(_NOBODY) if _device() is None else None
    try:
        yield
    finally:
        if token is not None:
            _scope.reset(token)


class PrivateFolders:
    """Which folders are private, which items that makes private, and which devices unlocked them."""

    def __init__(self, db: Database, timeout: Callable[[], float] = lambda: DEFAULT_TIMEOUT, clock=time.time):
        self.db = db
        self.timeout = timeout
        self.clock = clock
        self._until: dict[str, float] = {}  # device → expiry
        self._lock = threading.Lock()
        db.add_schema(apply_schema)
        with db.session() as c:
            apply_schema(c)

    # ------------------------------------------------------------------ who sees
    def may_see(self) -> bool:
        """Whether the code running now may see private items."""
        s = _scope.get()
        if s is None:
            return not _process["restricted"]
        return isinstance(s, str) and self._valid(s, extend=False)

    def _valid(self, device: str, *, extend: bool) -> bool:
        now = self.clock()
        with self._lock:
            if self._until.get(device, 0) <= now:
                self._until.pop(device, None)
                return False
            if extend:
                self._until[device] = now + self.timeout()
            return True

    def unlock(self) -> float:
        """Unlock private items for the device making this request (the API checked the passkey or
        password). Returns the seconds they stay open."""
        device = _device()
        if device is None:
            raise PrivateError("Only the app can unlock private folders.", 403)
        now = self.clock()
        span = float(self.timeout())
        with self._lock:
            self._until = {k: t for k, t in self._until.items() if t > now}
            while len(self._until) >= MAX_GRANTS:
                del self._until[min(self._until, key=self._until.__getitem__)]
            self._until[device] = now + span
        return span

    def touch(self) -> float | None:
        """The device's user is working (clicks, keys, scrolling): its unlock lasts ``timeout`` from
        now. Returns the seconds left, None when locked."""
        device = _device()
        if device is None or not self._valid(device, extend=True):
            return None
        return self.remaining()

    def remaining(self) -> float | None:
        device = _device()
        if device is None:
            return None
        with self._lock:
            left = self._until.get(device, 0) - self.clock()
        return left if left > 0 else None

    def lock(self) -> None:
        """Lock again, for the device making this request."""
        device = _device()
        if device is not None:
            with self._lock:
                self._until.pop(device, None)

    def lock_everywhere(self) -> None:
        with self._lock:
            self._until.clear()

    # ------------------------------------------------------------------ what is private
    def folders(self) -> dict[int, bool]:
        """Private folder id → whether it is hidden while locked."""
        with self.db.session() as c:
            return {
                r[0]: bool(r[1])
                for r in c.execute(
                    "SELECT folder_id, hidden FROM private_folders WHERE folder_id IN (SELECT id FROM folders)"
                )
            }

    def closed_folders(self) -> set[int]:
        """The private folders and their subfolders."""
        with self.db.session() as c:
            return {r[0] for r in c.execute(_CLOSED + "SELECT id FROM closed")}

    def item_ids(self, c: sqlite3.Connection | None = None) -> set[str]:
        """Every private item (in the Trash too)."""
        sql = _CLOSED + "SELECT DISTINCT paper_id FROM paper_folders WHERE folder_id IN (SELECT id FROM closed)"
        if c is not None:
            return {r[0] for r in c.execute(sql)}
        with self.db.session() as conn:
            return {r[0] for r in conn.execute(sql)}

    def hidden_ids(self, c: sqlite3.Connection | None = None) -> set[str]:
        """The items the code running now must not see (none when it may see private items)."""
        return set() if self.may_see() else self.item_ids(c)

    def hidden_keys(self) -> set[str]:
        """Citation keys of the items hidden now (their paper notes are hidden with them)."""
        return set() if self.may_see() else self.private_keys()

    def private_keys(self) -> set[str]:
        """Citation keys (casefolded) of every private item, whoever asks."""
        with self.db.session() as c:
            sql = (
                _CLOSED + "SELECT DISTINCT p.citation_key FROM papers p JOIN paper_folders pf ON pf.paper_id = p.id "
                "WHERE pf.folder_id IN (SELECT id FROM closed) AND p.citation_key IS NOT NULL AND p.citation_key != ''"
            )
            return {r[0].casefold() for r in c.execute(sql)}

    def shown_tree(self, rows: list[dict], hidden_items: set[str] | None = None) -> list[dict]:
        """The folder rows (``FolderRepository`` rows with parent ids) as the code running now may
        see them. Unlocked: every folder, private ones marked ``private`` (and ``hidden``). Locked:
        no subfolder of a private folder, no hidden private folder, and the others marked
        ``locked`` with no count. For no one (an AI app, a plugin) no private folder at all."""
        own = self.folders()
        if self.may_see():
            return [{**r, "private": True, "hidden": own[r["id"]]} if r["id"] in own else r for r in rows]
        closed = self.closed_folders()
        nobody = _device() is None  # an AI app, a plugin: not even that a private folder exists
        out = []
        for r in rows:
            if r["parent_id"] in closed or own.get(r["id"]) or (nobody and r["id"] in own):
                continue
            out.append({**r, "private": True, "locked": True, "count": 0} if r["id"] in own else r)
        return out

    def folder_shown(self, folder_id: int) -> bool:
        """Whether the code running now may open the folder's list (no private folder while locked)."""
        return self.may_see() or folder_id not in self.closed_folders()

    def require_unlocked(self, what: str = "Unlock private folders first.") -> None:
        if not self.may_see():
            raise PrivateError(what, 423)

    def set(self, folder_id: int, *, private: bool, hidden: bool = False) -> None:
        """Make a folder private (optionally hidden while locked), or not private. Changing a folder
        that is private needs the device to have unlocked; making one private does not."""
        own = self.folders()
        if folder_id in own:
            self.require_unlocked("Unlock private folders to change this folder.")
        with self.db.session() as c:
            if not c.execute("SELECT 1 FROM folders WHERE id = ?", (folder_id,)).fetchone():
                from .repository import NotFound

                raise NotFound(f"folder {folder_id}")
            if private:
                c.execute(
                    "INSERT INTO private_folders (folder_id, hidden, date_added) VALUES (?, ?, ?) "
                    "ON CONFLICT(folder_id) DO UPDATE SET hidden = excluded.hidden",
                    (folder_id, int(hidden), utcnow()),
                )
            else:
                c.execute("DELETE FROM private_folders WHERE folder_id = ?", (folder_id,))

    def forget(self, folder_ids) -> None:
        """Folders were deleted."""
        ids = [int(f) for f in folder_ids]
        if ids:
            with self.db.session() as c:
                c.executemany("DELETE FROM private_folders WHERE folder_id = ?", [(f,) for f in ids])


def restricted_call(fn: Callable[P, R]) -> Callable[P, R]:
    """``fn`` run ``restricted()``: for what plugins call."""

    @wraps(fn)
    def wrapper(*a: P.args, **kw: P.kwargs) -> R:
        with restricted():
            return fn(*a, **kw)

    return wrapper
