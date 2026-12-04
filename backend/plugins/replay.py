"""Changes a device queued while Synapse could not be reached, sent again once it answers
(plugin API 1.16, docs/plugins.md#offline-use). A plugin whose manifest says ``"offline":
{"queue": true}`` may have its frontend queue writes; Synapse sends them in order with these
headers, and the plugin's route decides how they merge with what changed meanwhile:

* ``replayed_at()`` — when the change was made on the device (seconds since the epoch), or None
  for an ordinary request;
* ``forced()`` — the user chose to keep their offline change after a conflict;
* ``conflict(message, retry=…)`` — the answer for a change that cannot be merged: the app asks the
  user, and **Keep mine** sends ``retry`` (the body to apply anyway) again with ``forced()`` true.
"""

from __future__ import annotations

from ..replay import FORCE_HEADER, OFFLINE_HEADER, conflict, forced, replayed_at

__all__ = ["FORCE_HEADER", "OFFLINE_HEADER", "conflict", "forced", "replayed_at"]
