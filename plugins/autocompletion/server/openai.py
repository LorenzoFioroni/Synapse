"""A small client for an OpenAI-style completions API, as LocalAI serves it (https://localai.io).

LocalAI also answers some of Ollama's API, but its ``/api/generate`` ignores the text after the
cursor and wraps the prompt in the model's chat template, so suggestions come back as chat. Its
``/v1/completions`` takes the prompt as it is: Synapse writes the model's fill-in-the-middle prompt
itself (`prompt.build_openai`). The same client works with other servers of that API on this
computer, such as llama.cpp's own server.

LocalAI keeps one model in GPU memory at a time when told so (``LOCALAI_MAX_ACTIVE_BACKENDS=1``).
While it makes an image, a text request waits and then fails for lack of memory: that is
``busy``, which autocompletion answers quietly and retries later.
"""

from __future__ import annotations

import re
from typing import Any

from . import prompt
from .client import GENERATE_TIMEOUT, STATUS_TIMEOUT, Client, Unavailable

# Words in a server error that mean the GPU (or memory) is taken by something else for now.
_BUSY = re.compile(r"out of memory|outofmemory|\boom\b|cuda error|\bbusy\b|resource exhausted", re.I)


_FILES = (".gguf", ".safetensors", ".bin", ".part", ".yaml", ".yml", ".tmpl")


def _message(data: Any) -> str:
    """The error message of an OpenAI-style answer: ``{"error": {"message": …}}`` or ``{"error": "…"}``."""
    if not isinstance(data, dict):
        return ""
    err = data.get("error")
    if isinstance(err, dict):
        return str(err.get("message") or "")
    return str(err or data.get("message") or "")


class OpenAICompatible(Client):
    name = "LocalAI"

    def _call(self, method: str, path: str, timeout: float, payload: dict | None = None) -> dict:
        r, data = self._send(method, path, timeout, payload)
        msg = _message(data)
        low = msg.lower()
        if r.status >= 500 and _BUSY.search(msg):
            raise Unavailable("busy", f"{self.name} is busy (its GPU memory is in use): {msg[:200]}")
        if path == "/v1/completions" and (r.status == 404 or "not found" in low or "no such file" in low):
            raise Unavailable("no_model", msg[:300] or "Model not found.")
        if r.status >= 400:
            if r.status == 404:
                # something answers on that port, but not with this API
                raise Unavailable("unreachable", f"No {self.name} at {self.base} (it answered {r.status}).")
            raise Unavailable("error", f"{self.name}: {msg[:300] or f'error {r.status}'}")
        if not isinstance(data, dict):
            raise Unavailable("unreachable", f"No {self.name} at {self.base}.")
        return data

    def models(self) -> list[str]:
        """The names of the models the server offers (its model configs)."""
        data = self._call("GET", "/v1/models", STATUS_TIMEOUT)
        if not isinstance(data.get("data"), list):
            raise Unavailable("unreachable", f"No {self.name} at {self.base}.")
        ids = (str(m.get("id") or "") for m in data["data"] if isinstance(m, dict) and m.get("id"))
        # LocalAI also lists every file in its models folder (weights, half-finished downloads):
        # the models are the configs that name them.
        return sorted(i for i in ids if not i.lower().endswith(_FILES))

    def version(self) -> str:
        """LocalAI's version (``/version``), or "" from servers that do not say."""
        try:
            r, data = self._send("GET", "/version", STATUS_TIMEOUT)
        except Unavailable:
            return ""
        v = data.get("version") if r.status == 200 and isinstance(data, dict) else ""
        return str(v or "").split(" ", 1)[0][:40]

    def capabilities(self, model: str) -> set[str]:
        """The API does not list what a model can do: a model whose fill-in-the-middle prompt
        Synapse knows (`prompt.fim_format`) is taken to fill in the middle."""
        return {"completion", "insert"} if prompt.fim_format(model) else {"completion"}

    def load(self, model: str) -> None:
        """Load the model now (a one-token completion), so the first suggestion does not wait."""
        self._call("POST", "/v1/completions", GENERATE_TIMEOUT, {"model": model, "prompt": " ", "max_tokens": 1})

    def generate(self, payload: dict) -> str:
        data = self._call("POST", "/v1/completions", GENERATE_TIMEOUT, {**payload, "stream": False})
        choices = data.get("choices")
        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
            return ""
        return str(choices[0].get("text") or "")
