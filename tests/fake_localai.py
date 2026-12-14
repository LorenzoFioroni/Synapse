"""A stand-in for LocalAI's OpenAI-style API, for the unit tests and the browser checklist.

It answers /v1/models, /version and /v1/completions on a free port of 127.0.0.1 and records every
request. ``reply(payload)`` decides what /v1/completions answers; ``busy`` makes it fail as LocalAI
does while an image model has the GPU (HTTP 500, out of memory).
"""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class FakeLocalAI:
    def __init__(
        self,
        models: tuple[str, ...] = ("qwen2.5-coder-1.5b",),
        files: tuple[str, ...] = ("qwen2.5-coder-1.5b-instruct-q8_0.gguf",),
        reply: Callable[[dict], str] | None = None,
    ):
        self.models = list(models)
        self.files = list(files)  # LocalAI lists the files in its models folder too
        self.reply = reply or (lambda payload: " world")
        self.busy = False
        self.requests: list[tuple[str, dict]] = []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):  # quiet
                pass

            def _send(self, status: int, data: dict) -> None:
                raw = json.dumps(data).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _error(self, status: int, message: str) -> None:
                self._send(status, {"error": {"code": status, "message": message, "type": ""}})

            def do_GET(self):
                fake.requests.append((self.path, {}))
                if self.path == "/v1/models":
                    ids = fake.models + fake.files
                    self._send(200, {"object": "list", "data": [{"id": m, "object": "model"} for m in ids]})
                elif self.path == "/version":
                    self._send(200, {"version": "v4.12.1 (abcdef)"})
                else:
                    self._error(404, "not found")

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                data = json.loads(self.rfile.read(n) or b"{}") if n else {}
                fake.requests.append((self.path, data))
                if self.path != "/v1/completions":
                    self._error(404, "not found")
                elif data.get("model") not in fake.models:
                    self._error(
                        500, f"could not load model - all backends returned error: model {data.get('model')} not found"
                    )
                elif fake.busy:
                    self._error(500, "failed to load model: CUDA error: out of memory")
                else:
                    text = "" if data.get("max_tokens") == 1 else fake.reply(data)
                    self._send(
                        200,
                        {
                            "object": "text_completion",
                            "model": data["model"],
                            "choices": [{"index": 0, "text": text, "finish_reason": "stop"}],
                        },
                    )

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self) -> FakeLocalAI:
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        self.server.shutdown()
        self.server.server_close()

    def generated(self) -> list[dict]:
        """The completion requests, without the one-token load requests."""
        return [d for p, d in self.requests if p == "/v1/completions" and d.get("max_tokens") != 1]
