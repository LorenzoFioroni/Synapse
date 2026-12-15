"""The figurine's portrait: FLUX.1 Kontext in LocalAI turns the photo the user picked into a
stylized 3D portrait. The app crops the photo to the model's size before it is sent here
(``SIZE``), so the server needs no image library.

LocalAI keeps one model in memory: while an image is made (about two minutes on an 8 GB GPU),
Autocompletion's requests fail. So portraits, and then the silhouettes of the locked ones, are made at night (``in_window``), one at a time.
"""

from __future__ import annotations

import base64
from datetime import datetime

from backend.plugins import HttpError

WIDTH, HEIGHT = 944, 1104  # about one megapixel at 0.85:1, the size Kontext works at
SIZE = f"{WIDTH}x{HEIGHT}"
STEPS = 20
# The "keep" sentence never names features the person may not have: naming a beard added one.
PROMPT = (
    "Turn this photo into a polished stylized 3D animated character portrait, Pixar-like, smooth skin, "
    "slightly larger expressive eyes, warm soft studio lighting. Keep the exact same person and facial "
    "identity, the same hairstyle and facial hair (or none), the same expression, clothes and pose."
)
# For the silhouette shown while a figurine is locked: the finished figure on a green screen, which
# the app keys out into a black shape. (Asked for a silhouette directly, Kontext draws line art.)
SILHOUETTE_PROMPT = (
    "Replace the entire background with a flat, uniform, pure bright green (#00FF00) chroma key screen. "
    "Keep the character exactly the same: same outline, hair, face, clothes, size and position. "
    "No shadows on the background."
)
DEFAULT_SERVER = "http://127.0.0.1:8080"
TIMEOUT = (10, 900)  # connect, then up to 15 minutes for the image (loading the model included)
IMAGE_MAGIC = (b"\x89PNG", b"\xff\xd8\xff", b"RIFF")


def server(plugin) -> str:
    """LocalAI as the deployment names it (``--local-service localai=…``), else the setting."""
    return (plugin.http.local_service("localai") or plugin.settings.get("image_server") or DEFAULT_SERVER).rstrip("/")


def in_window(start: int, end: int, now: datetime | None = None) -> bool:
    """Whether the local hour is in [start, end), a window that may pass midnight (22 → 5)."""
    hour = (now or datetime.now().astimezone()).hour
    return start <= hour < end if start <= end else hour >= start or hour < end


def status(http, base: str, model: str) -> tuple[bool, str]:
    """(ready, what to tell the user): LocalAI answers and has the model."""
    try:
        r = http.get(f"{base}/v1/models", timeout=5, cache=False)
        names = [m.get("id") for m in r.json().get("data") or [] if isinstance(m, dict)]
    except HttpError as e:
        return False, f"LocalAI cannot be reached at {base}: {e}"
    except ValueError:
        return False, f"{base} does not answer like LocalAI."
    if model not in names:
        return False, f"LocalAI has no model named {model}: add its YAML file to LocalAI's models folder."
    return True, f"Ready: {model} in LocalAI."


def make(http, base: str, model: str, photo: bytes, seed: int, prompt: str = PROMPT) -> bytes:
    """The portrait (PNG, as LocalAI sends it) made from ``photo`` (an image of ``SIZE``); with
    ``SILHOUETTE_PROMPT``, the silhouette made from the figure."""
    r = http.post(
        f"{base}/v1/images/generations",
        json={
            "model": model,
            "prompt": prompt,
            "size": SIZE,
            "seed": int(seed),
            "step": STEPS,
            "ref_images": [base64.b64encode(photo).decode()],
            "response_format": "b64_json",
        },
        timeout=TIMEOUT,
    )
    try:
        image = base64.b64decode(r.json()["data"][0]["b64_json"])
    except (ValueError, KeyError, IndexError, TypeError) as e:
        raise HttpError("LocalAI's answer held no image") from e
    if not image.startswith(IMAGE_MAGIC):
        raise HttpError("LocalAI's answer is not an image")
    return image
