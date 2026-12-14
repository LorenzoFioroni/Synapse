"""Autocompletion for the notes editor: the component behind the plugin's routes.

The model runs in LocalAI (OpenAI-style API) or Ollama. Most computers have neither, or not the
chosen model, so nothing is asked of the model before `status` has found both. The status is
remembered for a short while (shorter when something is missing, so starting the server is noticed
soon). Requests run one at a time: a request that is still waiting when a newer one arrives gives
up, because the person has typed on since. When the server is busy (LocalAI making an image on the
same GPU), requests stop for a while and fail quietly.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable

from . import prompt
from .client import GENERATE_TIMEOUT, SERVERS, Client, Unavailable, find_model, local_url

log = logging.getLogger(__name__)

STATUS_TTL_OK = 60.0  # seconds a good status is trusted
STATUS_TTL_BAD = 15.0  # ... and a bad one, before the server is asked again
WARM_EVERY = 300.0  # at most one "load the model now" request per this many seconds
BUSY_PAUSE = 30.0  # seconds without requests after the server said it is busy


class Completer:
    def __init__(
        self,
        values: Callable[[], dict],
        client: Callable[[str, str], Client],
        server: tuple[str, str] | None = None,
    ):
        self.values = values  # the plugin's settings: server, model, length, url
        self._client = client  # (kind of server, address) → its client
        # The kind of server and its address as whoever started Synapse set them
        # (``--local-service localai=…``, e.g. LocalAI in a container of its own): they take the
        # place of the server and url settings.
        self.server_api: str | None = server[0] if server else None
        self.server_url: str | None = server[1] if server else None
        self._busy_until = 0.0
        self._run = threading.Lock()  # one generation at a time
        self._lock = threading.Lock()  # guards the fields below
        self._seq = 0
        self._status: dict | None = None
        self._status_key: tuple[str, str, str] | None = None
        self._status_at = 0.0
        self._warmed_at = 0.0

    def _config(self) -> tuple[bool, str, str, str, str]:
        """(on, the kind of server, its address, the model, the length). The plugin running means it is on."""
        v = self.values()
        api = self.server_api or str(v.get("server") or "localai")
        if api not in SERVERS:
            api = "localai"
        url = self.server_url or str(v.get("url") or "")
        return True, api, url, str(v.get("model") or ""), str(v.get("length") or "line")

    def _connect(self, api: str, url: str) -> Client:
        return self._client(api, local_url(url, self.server_url, SERVERS[api][1]))

    def forget(self) -> None:
        """The settings changed: ask the server again before the next suggestion."""
        self._forget_status()
        with self._lock:
            self._busy_until = 0.0

    # ------------------------------------------------------------------ status
    def status(self, *, fresh: bool = False, warm: bool = False) -> dict:
        """Whether suggestions can be made, and if not, why. Asks the server only when the remembered
        answer is too old, the settings changed, or ``fresh`` is set (Settings' Check button).
        ``warm`` also loads the model into memory in the background (when the editor opens)."""
        enabled, api, url, model, _ = self._config()
        key = (api, url, model)
        now = time.monotonic()
        with self._lock:
            st, age = self._status, now - self._status_at
            usable = st is not None and self._status_key == key
            if usable and st is not None:
                usable = age < (STATUS_TTL_OK if st["ok"] else STATUS_TTL_BAD)
        if fresh or not usable:
            st = self._probe(api, url, model)
            with self._lock:
                self._status, self._status_key, self._status_at = st, key, time.monotonic()
        assert st is not None
        if warm and enabled and st["ok"]:
            self._warm(api, url, st["resolved"])
        return {
            **{k: v for k, v in st.items() if k != "resolved"},
            "enabled": enabled,
            "server": api,
            "server_name": SERVERS[api][0],
            "url": url or SERVERS[api][1],
            "url_from_server": bool(self.server_url),
            "model": model,
        }

    def _forget_status(self) -> None:
        with self._lock:
            self._status = None

    def _probe(self, api: str, url: str, model: str) -> dict:
        out = {
            "ok": False,
            "reason": "",
            "message": "",
            "models": [],
            "version": "",
            "fim": False,
            "thinking": False,
            "resolved": model,
        }
        name = SERVERS[api][0]
        try:
            client = self._connect(api, url)
        except ValueError as e:
            return {**out, "reason": "bad_url", "message": str(e)}
        if not model or len(model) > 200 or any(c.isspace() for c in model):
            return {**out, "reason": "unsupported", "message": "Model: a name such as qwen2.5-coder-1.5b"}
        try:
            models = client.models()
        except Unavailable as e:
            return {**out, "reason": e.reason, "message": str(e)}
        out["models"] = models
        out["version"] = client.version()
        found = find_model(models, model)
        if found is None:
            how = f" Install it with: ollama pull {model}" if api == "ollama" else ""
            return {**out, "reason": "no_model", "message": f"The model {model} is not installed in {name}.{how}"}
        model = out["resolved"] = found
        try:
            caps = client.capabilities(model)
        except Unavailable as e:
            return {**out, "reason": e.reason, "message": str(e)}
        if not caps & {"completion", "insert"}:
            return {
                **out,
                "reason": "unsupported",
                "message": f"{model} cannot write text (an embedding model?). Choose another model.",
            }
        fim = "insert" in caps
        message = (
            "Ready."
            if fim
            else "Ready. This model only continues the text before the cursor; a fill-in-the-middle model (e.g. qwen2.5-coder) also sees the text after it."
        )
        return {**out, "ok": True, "message": message, "fim": fim, "thinking": "thinking" in caps}

    def _warm(self, api: str, url: str, model: str) -> None:
        with self._lock:
            if time.monotonic() - self._warmed_at < WARM_EVERY and self._warmed_at:
                return
            self._warmed_at = time.monotonic()

        def run() -> None:
            try:
                self._connect(api, url).load(model)
            except (Unavailable, ValueError) as e:
                log.info("Could not load %s in %s: %s", model, SERVERS[api][0], e)

        threading.Thread(target=run, name="assist-warm", daemon=True).start()

    # -------------------------------------------------------------- complete
    def complete(self, prefix: str, suffix: str, context: object = None) -> dict:
        """A suggestion for the cursor between ``prefix`` and ``suffix``: ``{"text": …}``, with
        ``reason`` (and ``message``) set when there is none because of a problem: off,
        unreachable, no_model, unsupported, timeout, error, busy (the GPU is in use for something
        else: no request for a while, no notice), or superseded (a newer request came)."""
        enabled, api, url, _, length = self._config()
        if not enabled:
            return {"text": "", "reason": "off"}
        if time.monotonic() < self._busy_until:
            return {"text": "", "reason": "busy"}
        with self._lock:
            self._seq += 1
            mine = self._seq
        st = self.status()
        if not st["ok"]:
            return {"text": "", "reason": st["reason"], "message": st["message"]}
        if not self._run.acquire(timeout=GENERATE_TIMEOUT):
            return {"text": "", "reason": "timeout", "message": f"{st['server_name']} is busy."}
        try:
            if mine != self._seq:
                return {"text": "", "reason": "superseded"}
            if time.monotonic() < self._busy_until:
                return {"text": "", "reason": "busy"}
            fim = bool(st["fim"])
            model = self._resolved(st)
            if api == "ollama":
                payload = prompt.build(
                    model, prefix, suffix, fim=fim, thinking=bool(st["thinking"]), length=length, context=context
                )
            else:
                payload = prompt.build_openai(model, prefix, suffix, length=length, context=context)
            try:
                raw = self._connect(api, url).generate(payload)
            except Unavailable as e:
                if e.reason in ("busy", "timeout"):
                    # Not the model's fault: an image is being made on the same GPU, or a model is
                    # loading. Leave the server alone for a while; the editor shows nothing.
                    with self._lock:
                        self._busy_until = time.monotonic() + BUSY_PAUSE
                    return {"text": "", "reason": e.reason, "message": str(e)}
                self._forget_status()  # look again before the next request
                return {"text": "", "reason": e.reason, "message": str(e)}
            except ValueError as e:
                return {"text": "", "reason": "bad_url", "message": str(e)}
            return {"text": prompt.clean(raw, prefix, suffix, length, fim=fim), "reason": ""}
        finally:
            self._run.release()

    def _resolved(self, st: dict) -> str:
        """The server's own name for the chosen model (Ollama's ``name:tag`` or LocalAI's ``name-tag``)."""
        with self._lock:
            known = self._status.get("resolved") if self._status else None
        return str(known or st["model"])
