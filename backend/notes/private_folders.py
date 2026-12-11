"""Private notes folders: the notes folders whose notes and PDFs show only on a device that unlocked
private folders (``backend/library/private.py``, one unlock for the library's and the notes').

Kept in ``<vault>/.private.json`` (hidden like ``.folders.json``, so it goes into backups with the
notes): ``{"folder/path": {"hidden": false}}``. ``hidden``: not even listed while locked. Moving a
folder in the app moves its entry and those of the folders inside (``moved``); a folder renamed
outside the app stops being private.
"""

from __future__ import annotations

import json
import threading
from pathlib import Path

FILE = ".private.json"


def inside(path: str, folder: str) -> bool:
    """Whether ``path`` (a note, a PDF or a folder) is ``folder`` or inside it."""
    return path == folder or path.startswith(folder + "/")


class PrivateNotesFolders:
    def __init__(self, vault_root: Path | str):
        self.path = Path(vault_root) / FILE
        self._lock = threading.Lock()

    def _read(self) -> dict[str, bool]:
        try:
            data = json.loads(self.path.read_text("utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(data, dict):
            return {}
        return {
            k.strip("/"): bool(v.get("hidden"))
            for k, v in data.items()
            if isinstance(k, str) and k.strip("/") and isinstance(v, dict)
        }

    def _write(self, data: dict[str, bool]) -> None:
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(
            json.dumps({k: {"hidden": h} for k, h in sorted(data.items())}, indent=2, ensure_ascii=False), "utf-8"
        )
        tmp.replace(self.path)

    def all(self) -> dict[str, bool]:
        """Private folder → whether it is hidden while locked."""
        with self._lock:
            return self._read()

    def set(self, folder: str, *, private: bool, hidden: bool = False) -> None:
        folder = folder.strip("/")
        with self._lock:
            data = self._read()
            if private:
                data[folder] = bool(hidden)
            else:
                data.pop(folder, None)
            self._write(data)

    def moved(self, src: str, dst: str) -> None:
        """A folder moved from ``src`` to ``dst``: it, and private folders inside it, stay private."""
        src, dst = src.strip("/"), dst.strip("/")
        if not src or src == dst:
            return
        with self._lock:
            data = self._read()
            if not any(inside(k, src) for k in data):
                return
            self._write({(dst + k[len(src) :] if inside(k, src) else k): h for k, h in data.items()})
