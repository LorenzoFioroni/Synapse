"""Autocompletion in notes, from a model served on this computer by LocalAI (or another server with
the OpenAI-style completions API) or by Ollama, or where the server was told it runs
(``--local-service localai=URL`` or ``ollama=URL``; a contributed plugin).

`client.py` holds what both clients share (and checks that the address is on this computer),
`openai.py` and `ollama.py` are the two HTTP clients, `prompt.py` turns the text around the cursor
into a request and cleans what comes back, and `completer.py` checks that the server and the model
are there before anything is asked of them, and keeps requests from piling up. The frontend (plugins/autocompletion/frontend/) shows the
suggestions in the notes editor and its section in Settings.
"""

from __future__ import annotations

from backend.plugins import Plugin

from .client import Unavailable
from .completer import Completer
from .ollama import Ollama
from .openai import OpenAICompatible

__all__ = ["Completer", "Unavailable", "activate"]

MAX_TEXT = 200_000  # characters of either side sent per request (only the end near the cursor is used)


def server_of(plugin: Plugin) -> tuple[str, str] | None:
    """The model server whoever started Synapse named (LocalAI first), as (kind, address)."""
    for api in ("localai", "ollama"):
        url = plugin.http.local_service(api)
        if url:
            return api, url
    return None


def activate(plugin: Plugin) -> None:
    completer = Completer(
        lambda: plugin.settings.all(),
        client=lambda api, url: Ollama(url, plugin.http) if api == "ollama" else OpenAICompatible(url, plugin.http),
        server=server_of(plugin),
    )

    @plugin.settings.on_change
    def changed(values: dict) -> None:
        completer.forget()

    @plugin.route("/status")
    def status():
        """Whether suggestions can be made (the server running, the model there) and why not.
        ``fresh=1`` asks the server again; ``warm=1`` also loads the model into memory."""
        from flask import request

        return completer.status(fresh=request.args.get("fresh") == "1", warm=request.args.get("warm") == "1")

    @plugin.route("/complete", methods=["POST"])
    def complete():
        """A suggestion for the cursor between ``prefix`` and ``suffix``. Always answers: when
        there is no suggestion, ``reason`` says why, so the editor never shows an error per
        keystroke."""
        from flask import request

        data = request.get_json(silent=True) or {}
        prefix = str(data.get("prefix") or "")[-MAX_TEXT:]
        suffix = str(data.get("suffix") or "")[:MAX_TEXT]
        return completer.complete(prefix, suffix, context=data.get("context"))
