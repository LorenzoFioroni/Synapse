"""Private folders (backend/library/private.py): making a folder private, and unlocking them for a
device with a passkey or the password for locked notes."""

from __future__ import annotations

import re
from urllib.parse import unquote

from flask import Blueprint, g, jsonify, request

from ..access.note_password import PasswordError
from ..access.passkeys import PasskeyError, relying_party
from ..access.proxy import client_addr
from ..library.private import PrivateError
from ..library.repository import NotFound
from ..notes.vault import NoteMissing, VaultError
from . import body, error, failure, message_of, svc

bp = Blueprint("private", __name__, url_prefix="/api")


def _site() -> tuple[str, str] | None:
    try:
        return relying_party(request.host, request.scheme)
    except PasskeyError:
        return None


def _status() -> dict:
    s = svc()
    site = _site()
    left = s.private.remaining()
    return {
        "unlocked": left is not None,
        "unlocked_for": left,
        "private_folders": len(s.private.folders()) + len(s.note_service.private_folders.all())
        if left is not None
        else None,
        "minutes": s.settings.get("private_lock_minutes"),
        "lock_on_hide": bool(s.settings.get("private_lock_on_hide")),
        "password_set": s.note_password.is_set(),
        "passkeys": site is not None and s.passkeys.count(site[0]) > 0,
    }


@bp.get("/private")
def status():
    """Whether this device has private folders unlocked (and for how long), and what unlocks them."""
    return jsonify(_status())


@bp.put("/folders/<int:fid>/private")
def set_private(fid):
    """``{private, hidden}``: make a folder private (``hidden``: not even listed while locked), or
    not private. Needs a password for locked notes, so there is always a way to unlock; changing a
    folder that is private needs this device to have unlocked."""
    d = body()
    s = svc()
    private = bool(d.get("private"))
    if private and not s.note_password.is_set():
        return error("Set a password for locked notes first (Settings → Notes): it unlocks private folders.", 409)
    try:
        s.private.set(fid, private=private, hidden=bool(d.get("hidden")))
    except PrivateError as e:
        return jsonify(error=message_of(e), private_locked=True), e.status
    return jsonify(tree=s.folders.tree(), **_status())


@bp.put("/notes/folder/private")
def set_notes_folder_private():
    """``{path, private, hidden}``: the same for a notes folder: its notes, PDFs and subfolders."""
    d = body()
    s = svc()
    private = bool(d.get("private"))
    if private and not s.note_password.is_set():
        return error("Set a password for locked notes first (Settings → Notes): it unlocks private folders.", 409)
    try:
        s.note_service.set_folder_private(str(d.get("path") or ""), private, bool(d.get("hidden")))
    except PrivateError as e:
        return jsonify(error=message_of(e), private_locked=True), e.status
    except NoteMissing:
        return error("There is no such notes folder.", 404)
    except VaultError as e:
        return failure(e, 400)
    return jsonify(_status())


@bp.post("/private/unlock/options")
def unlock_options():
    site = _site()
    if not site:
        return error("Passkeys do not work at this address.", 409)
    return jsonify(svc().passkeys.login_options(*site, purpose="unlock"))


@bp.post("/private/unlock")
def unlock():
    """``{password}`` or ``{credential}`` (a passkey): show private folders on this device."""
    d = body()
    s = svc()
    try:
        if isinstance(d.get("credential"), dict):
            site = _site()
            if not site:
                return error("Passkeys do not work at this address.", 409)
            s.passkeys.unlock(*site, d["credential"], client_addr(request.environ))
        else:
            device = (g.get("device") or {}).get("id") or "this-computer"
            if not s.note_password.check(str(d.get("password") or ""), device):
                return error("Wrong password.", 403)
        s.private.unlock()
    except (PasswordError, PasskeyError, PrivateError) as e:
        return failure(e, e.status)
    return jsonify(_status())


@bp.post("/private/touch")
def touch():
    """This device's user is working in the app (clicks, keys, scrolling): private folders stay
    unlocked for the whole timeout from now. Reading does not do that."""
    s = svc()
    s.private.touch()
    return jsonify(_status())


@bp.post("/private/lock")
def lock():
    """Lock private folders again on this device."""
    svc().private.lock()
    return jsonify(_status())


@bp.post("/private/gone")
def gone():
    """``{pdfs: [file addresses of PDF tabs], notes: [note paths]}``: which of them this device may
    no longer see (it just locked): their tabs close."""
    d = body()
    s = svc()
    pdfs = [str(p) for p in d.get("pdfs") or [] if isinstance(p, str)][:200]
    notes = [str(p) for p in d.get("notes") or [] if isinstance(p, str)][:200]
    return jsonify(
        pdfs=[p for p in pdfs if _pdf_gone(p)],
        notes=[p for p in notes if s.note_service.is_hidden(p)],
    )


def _pdf_gone(address: str) -> bool:
    s = svc()
    if address.startswith("/pdfs/"):
        return s.papers.file_hidden(unquote(address[len("/pdfs/") :]))
    m = re.fullmatch(r"/api/attachments/(\d+)/remote", address)
    if m:
        try:
            s.papers.get_attachment(int(m.group(1)))
        except NotFound:
            return True
    m = re.fullmatch(r"/api/note-pdfs/(\d+)/file", address)  # a PDF in a private notes folder
    return m is not None and s.note_pdfs.get(int(m.group(1))) is None
