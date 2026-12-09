"""Changes a device made while Synapse could not be reached, sent once it answers again
(docs/offline.md). The device sends them in order with the time each was made; a route that takes
them merges them with what changed here meanwhile, and answers ``conflict`` for what it cannot
merge: the app asks the user, and **Keep mine** sends ``retry`` again with ``forced()`` true.
Plugins reach these through ``backend.plugins.replay`` (plugin API 1.16)."""

from __future__ import annotations

import time

from flask import jsonify, request

OFFLINE_HEADER = "X-Synapse-Offline"  # when the change was made, ms since the epoch
FORCE_HEADER = "X-Synapse-Offline-Force"


def replayed_at() -> float | None:
    """When the change was made on the device (seconds since the epoch), or None for an ordinary request."""
    raw = request.headers.get(OFFLINE_HEADER, "")
    try:
        at = float(raw) / 1000
    except ValueError:
        return None
    return min(max(at, 0.0), time.time())  # a device clock ahead is not believed


def forced() -> bool:
    """The user chose to keep their offline change after a conflict."""
    return request.headers.get(FORCE_HEADER) == "1"


def conflict(message: str, *, retry: dict | None = None, **extra):
    """A 409 the app shows to the user (``message``, one sentence); ``retry``: what Keep mine sends."""
    return jsonify(error=message, conflict={"message": message, "retry": retry, **extra}), 409
