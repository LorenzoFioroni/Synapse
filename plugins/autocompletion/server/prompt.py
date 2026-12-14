"""The text around the cursor → a request (Ollama's or an OpenAI-style one, as LocalAI serves), and
the model's answer → the suggestion shown.

Pure functions, so they are tested without a model.
"""

from __future__ import annotations

import re

from .boundaries import trim
from .context import prefix_with_context, tail

PREFIX_CHARS = 4000  # text before the cursor sent to the model (whole lines, from the end)
SUFFIX_CHARS = 1500  # text after it, for models that fill in the middle
MAX_TOKENS = {"line": 64, "paragraph": 220}
MAX_LINES = 12  # of a paragraph suggestion

# Special tokens some models print when their template does not swallow them
_SPECIAL = re.compile(r"<\|?(?:fim_|file_sep|endoftext|im_end|im_start|eot|EOT|end_of_turn|repo_name)[^>]*>|</s>")


def _head(text: str, n: int) -> str:
    """The first ``n`` characters, ending at a line end when there is one."""
    if len(text) <= n:
        return text
    cut = text.rfind("\n", 0, n)
    return text[: cut + 1] if cut > 0 else text[:n]


def _tail(text: str, n: int) -> str:
    """The last ``n`` characters, starting at a line start when there is one."""
    return tail(text, n)


def current_line(prefix: str) -> str:
    """The cursor's line up to the cursor."""
    return prefix[prefix.rfind("\n") + 1 :]


# Fill-in-the-middle prompts by model family, for servers whose API takes the prompt as it is
# (LocalAI's /v1/completions): (the words in the model's name, the prompt, tokens that end it).
# Ollama writes these itself from the model's template.
_FIM = (
    (
        ("qwen", "coder"),
        "<|fim_prefix|>{prefix}<|fim_suffix|>{suffix}<|fim_middle|>",
        ["<|endoftext|>", "<|fim_pad|>", "<|file_sep|>", "<|im_end|>"],
    ),
    (("codegemma",), "<|fim_prefix|>{prefix}<|fim_suffix|>{suffix}<|fim_middle|>", ["<|file_separator|>", "<eos>"]),
    (("starcoder",), "<fim_prefix>{prefix}<fim_suffix>{suffix}<fim_middle>", ["<|endoftext|>", "<file_sep>"]),
    (("codestral",), "[SUFFIX]{suffix}[PREFIX]{prefix}", ["</s>"]),
    (
        ("deepseek", "coder"),
        "<｜fim▁begin｜>{prefix}<｜fim▁hole｜>{suffix}<｜fim▁end｜>",
        ["<｜end▁of▁sentence｜>", "<|EOT|>"],
    ),
)


def fim_format(model: str) -> tuple[str, list[str]] | None:
    """The fill-in-the-middle prompt of ``model`` (by its name) and its end tokens, or None."""
    name = model.lower()
    for words, template, stop in _FIM:
        if all(w in name for w in words):
            return template, stop
    return None


def _stop(before: str, length: str) -> list[str]:
    if current_line(before).strip():
        # a suggestion goes to the end of this line, or of this paragraph
        return ["\n"] if length == "line" else ["\n\n"]
    return []


def build_openai(model: str, prefix: str, suffix: str, *, length: str, context: object = None) -> dict:
    """The /v1/completions payload: the model's own fill-in-the-middle prompt when Synapse knows it,
    else the text before the cursor to continue."""
    before, after = prefix_with_context(prefix, context, PREFIX_CHARS), _head(suffix, SUFFIX_CHARS)
    stop = _stop(before, length)
    fim = fim_format(model)
    text = before
    if fim:
        template, ends = fim
        # As with Ollama: an empty suffix would let the model write a whole new file; a line end
        # keeps it filling in.
        text = template.format(prefix=before, suffix=after or "\n")
        stop = stop + ends
    # OpenAI-style servers take at most four stop sequences.
    return {
        "model": model,
        "prompt": text,
        "max_tokens": MAX_TOKENS.get(length, 64),
        "temperature": 0.2,
        "top_p": 0.9,
        "stop": stop[:4],
    }


def build(
    model: str, prefix: str, suffix: str, *, fim: bool, thinking: bool, length: str, context: object = None
) -> dict:
    """The Ollama /api/generate payload (without stream and keep_alive)."""
    before, after = prefix_with_context(prefix, context, PREFIX_CHARS), _head(suffix, SUFFIX_CHARS)
    stop = _stop(before, length)
    options = {"temperature": 0.2, "top_p": 0.9, "num_predict": MAX_TOKENS.get(length, 64), "stop": stop}
    if fim:
        # An empty suffix would make Ollama fall back to the model's chat template, which answers
        # like a chat instead of continuing the note; a line end keeps it filling in.
        payload: dict = {"model": model, "prompt": before, "suffix": after or "\n", "options": options}
        if thinking:
            payload["think"] = False
        return payload
    # A model that cannot fill in the middle continues the text, without its chat template.
    return {"model": model, "prompt": before, "raw": True, "options": options}


def clean(text: str, prefix: str, suffix: str, length: str, fim: bool = True) -> str:
    """What to show from the model's answer: one line or one paragraph, without what already
    follows the cursor. Empty when there is nothing worth showing."""
    text = text.replace("\r", "")
    m = _SPECIAL.search(text)
    if m:
        text = text[: m.start()]
    line = current_line(prefix)
    if not line.strip():
        text = text.lstrip("\n")  # on an empty line: start on it, not below it
    elif prefix.endswith((" ", "\t")):
        text = re.sub(r"^[ \t]+", "", text)  # no double space

    rest = suffix.split("\n", 1)[0]
    if length == "line" or rest.strip():
        # one line (and only one when there is text after the cursor on this line)
        text = text.split("\n", 1)[0]
    else:
        lines = re.split(r"\n[ \t]*\n", text, maxsplit=1)[0].split("\n")
        text = "\n".join(lines[:MAX_LINES])

    # FIM models also write past a supplied closer, even though they saw it in their context.
    text = trim(text, prefix, suffix, fim=fim)
    # ... or start writing the next lines again
    following = suffix.lstrip()[:20]
    if len(following) >= 8:
        at = text.find(following)
        if at >= 0:
            text = text[:at]

    text = text.rstrip()
    return text if text.strip() else ""
