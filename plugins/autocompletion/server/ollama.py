"""A small client for the Ollama HTTP API (https://github.com/ollama/ollama/blob/main/docs/api.md),
kept for computers that run Ollama rather than LocalAI.

Only what autocompletion needs: the installed models, a model's capabilities, and one completion.
Every failure becomes `Unavailable` with a reason code and a message that can be shown as is.
"""

from __future__ import annotations

from typing import Any

from .client import GENERATE_TIMEOUT, STATUS_TIMEOUT, Client, Unavailable, local_url, same_model

__all__ = ["Ollama", "Unavailable", "local_url", "same_model", "GENERATE_TIMEOUT"]

KEEP_ALIVE = "30m"  # how long Ollama keeps the model loaded after the last request


class Ollama(Client):
    name = "Ollama"

    def _call(self, method: str, path: str, timeout: float, payload: dict | None = None) -> Any:
        r, data = self._send(method, path, timeout, payload)
        if r.status == 404 and path in ("/api/show", "/api/generate"):
            raise Unavailable("no_model", (data or {}).get("error") or "Model not found.")
        if r.status >= 400:
            msg = (data or {}).get("error") if isinstance(data, dict) else None
            if msg and "does not support" in msg:
                raise Unavailable("unsupported", f"Ollama: {msg}")
            if r.status == 404:
                # something answers on that port, but it is not Ollama (or a very old one)
                raise Unavailable("unreachable", f"No Ollama at {self.base} (it answered {r.status}).")
            raise Unavailable("error", f"Ollama: {msg or f'error {r.status}'}")
        if not isinstance(data, dict):
            raise Unavailable("unreachable", f"No Ollama at {self.base}.")
        return data

    def models(self) -> list[str]:
        """Names of the installed models (``name:tag``)."""
        data = self._call("GET", "/api/tags", STATUS_TIMEOUT)
        if "models" not in data:
            raise Unavailable("unreachable", f"No Ollama at {self.base}.")
        return sorted(str(m.get("name") or m.get("model") or "") for m in data["models"] if isinstance(m, dict))

    def version(self) -> str:
        try:
            return str(self._call("GET", "/api/version", STATUS_TIMEOUT).get("version") or "")
        except Unavailable:
            return ""

    def capabilities(self, model: str) -> set[str]:
        """What the model can do: "completion", "insert" (fill in the middle), "thinking", "embedding" …
        Older Ollama versions do not say; then plain completion is assumed."""
        data = self._call("POST", "/api/show", STATUS_TIMEOUT, {"model": model})
        caps = data.get("capabilities")
        if isinstance(caps, list):
            return {str(c) for c in caps}
        return {"completion"}

    def load(self, model: str) -> None:
        """Load the model into memory now, so the first suggestion does not wait for it."""
        self._call("POST", "/api/generate", GENERATE_TIMEOUT, {"model": model, "keep_alive": KEEP_ALIVE})

    def generate(self, payload: dict) -> str:
        data = self._call(
            "POST", "/api/generate", GENERATE_TIMEOUT, {**payload, "stream": False, "keep_alive": KEEP_ALIVE}
        )
        return str(data.get("response") or "")
