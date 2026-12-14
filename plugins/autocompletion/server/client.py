"""What the model servers' clients share: the address check, failures as `Unavailable`, timeouts and
matching a model's name.

Two kinds of server are supported: LocalAI (or another server with the OpenAI-style
``/v1/completions``, `openai.py`) and Ollama (its own API, `ollama.py`). Both run on this computer,
or next to Synapse when the server was told where (``--local-service localai=URL`` / ``ollama=URL``).
"""

from __future__ import annotations

import ipaddress
from typing import Any, Protocol
from urllib.parse import urlsplit

from backend.plugins import HttpError, Offline, PluginError

CONNECT_TIMEOUT = 1.0  # seconds: the server is on this computer, so it answers at once or not at all
STATUS_TIMEOUT = 4.0
GENERATE_TIMEOUT = 60.0  # the first request after a while also loads the model into memory

# Each kind of server: its name as shown, and the address it listens on by default.
SERVERS = {
    "localai": ("LocalAI", "http://127.0.0.1:8080"),
    "ollama": ("Ollama", "http://127.0.0.1:11434"),
}


class HttpClient(Protocol):
    def request(self, method: str, url: str, **kwargs) -> Any: ...


class Response(Protocol):
    status: int

    def json(self) -> Any: ...


class Unavailable(Exception):
    """The server or the model cannot be used. ``reason`` is a code the frontend understands:
    unreachable · no_model · unsupported · error · timeout · busy (the GPU is doing something else,
    such as an image: try again later, quietly)."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


def _plain(name: str) -> str:
    """A model's name for comparing: Ollama's ``name:tag`` is ``name-tag`` where ``:`` is not
    allowed (LocalAI), and no tag means ``latest``."""
    n = name.strip().lower().replace(":", "-")
    return n[: -len("-latest")] if n.endswith("-latest") else n


def same_model(installed: str, wanted: str) -> bool:
    """``qwen2.5-coder:3b`` (Ollama) is the same model as ``qwen2.5-coder-3b`` (LocalAI), so a
    setting made for one server keeps working with the other."""
    return _plain(installed) == _plain(wanted)


def find_model(installed: list[str], wanted: str) -> str | None:
    """The server's own name for ``wanted`` (exact first), or None when it has no such model."""
    if wanted in installed:
        return wanted
    return next((m for m in installed if same_model(m, wanted)), None)


class Client:
    """One server at ``base_url``. Subclasses name the server and read its answers."""

    name = "The model server"

    def __init__(self, base_url: str, http: HttpClient):
        self.base = base_url.rstrip("/")
        self.http = http

    def _send(self, method: str, path: str, timeout: float, payload: dict | None = None) -> tuple[Response, Any]:
        try:
            r = self.http.request(
                method,
                self.base + path,
                json=payload,
                timeout=(CONNECT_TIMEOUT, timeout),
                cache=False,
                raise_for_status=False,
            )
        except Offline as e:
            reason = "timeout" if "Timeout" in str(e) and "ConnectTimeout" not in str(e) else "unreachable"
            raise Unavailable(
                reason, f"{self.name} took too long to answer." if reason == "timeout" else self.not_running()
            ) from e
        except (HttpError, PluginError) as e:
            raise Unavailable("error", str(e)) from e
        try:
            data = r.json()
        except ValueError:
            data = {}
        return r, data

    def not_running(self) -> str:
        return f"{self.name} is not running at {self.base}. Is it installed and started?"

    # What autocompletion asks of every server
    def models(self) -> list[str]:
        raise NotImplementedError

    def version(self) -> str:
        return ""

    def capabilities(self, model: str) -> set[str]:
        raise NotImplementedError

    def load(self, model: str) -> None:
        raise NotImplementedError

    def generate(self, payload: dict) -> str:
        raise NotImplementedError


def local_url(value: str, server: str | None = None, default: str = SERVERS["localai"][1]) -> str:
    """The model server's address, cleaned: http(s) on this computer only (localhost, 127.x.x.x,
    ::1), so a note's text is never sent elsewhere and the server cannot be pointed at other hosts.
    ``server`` is the address whoever started Synapse gave it (``--local-service localai=…``), which
    is accepted too. Empty means ``default``. Raises ValueError for any other address."""
    v = (value or "").strip().rstrip("/") or default
    if "://" not in v:
        v = "http://" + v
    try:
        u = urlsplit(v)
        host = (u.hostname or "").lower()
        port = u.port
    except ValueError as e:
        raise ValueError("Address: something like http://127.0.0.1:8080") from e
    try:
        here = host == "localhost" or ipaddress.ip_address(host).is_loopback
    except ValueError:
        here = False
    if server and not here:
        s = urlsplit(server)
        here = (u.scheme, host, port) == (s.scheme, (s.hostname or "").lower(), s.port)
    if u.scheme not in ("http", "https") or not here or u.username or u.password:
        raise ValueError("Address: only a model on this computer is supported (localhost or 127.0.0.1)")
    if u.path not in ("", "/") or u.query or u.fragment:
        raise ValueError("Address: just the address and port, e.g. http://127.0.0.1:8080")
    return f"{u.scheme}://{u.netloc}"
