"""Autocompletion through LocalAI's OpenAI-style API (plugins/autocompletion/server/openai.py): the
server the deployment names, the models it lists, Ollama's names matching LocalAI's, the
fill-in-the-middle prompt Synapse writes itself, and a busy GPU answered quietly."""

import time

import pytest

from backend import create_app
from backend.config import APP_ROOT, Config
from backend.plugins.loading import load_module
from tests.fake_localai import FakeLocalAI
from tests.fake_ollama import FakeOllama, free_port

PID = "autocompletion"
BASE = f"/api/plugins/{PID}"


@pytest.fixture(scope="module")
def mod():
    module, _ = load_module(PID, APP_ROOT / "plugins" / PID / "server")
    return module


@pytest.fixture
def on(client, svc, bundled):
    assert client.post(f"/api/plugin-host/{PID}/enable").get_json()["plugin"]["running"]

    def turn_on(url, **more):
        r = client.put(f"/api/plugin-host/{PID}/settings", json={"url": url, **more})
        assert r.status_code == 200, r.get_json()

    return turn_on


def test_localai_is_the_default_server(client, on):
    on(f"http://127.0.0.1:{free_port()}")
    st = client.get(f"{BASE}/status?fresh=1").get_json()
    assert st["server"] == "localai" and st["server_name"] == "LocalAI"
    assert st["reason"] == "unreachable" and "LocalAI is not running" in st["message"]


def test_status_ready_lists_models_not_files(client, on):
    with FakeLocalAI() as fake:
        on(fake.url)
        st = client.get(f"{BASE}/status?fresh=1").get_json()
    assert st["ok"] is True and st["fim"] is True and st["version"] == "v4.12.1"
    assert st["models"] == ["qwen2.5-coder-1.5b"]  # not the .gguf file next to its config


def test_model_missing_and_ollama_names(client, on):
    with FakeLocalAI(models=("qwen2.5-coder-3b",)) as fake:
        on(fake.url, model="qwen2.5-coder-1.5b")
        st = client.get(f"{BASE}/status?fresh=1").get_json()
        assert st["reason"] == "no_model" and "not installed in LocalAI" in st["message"]
        assert "ollama pull" not in st["message"]
        # a setting made for Ollama finds LocalAI's model, and the request uses LocalAI's name
        on(fake.url, model="qwen2.5-coder:3b")
        assert client.get(f"{BASE}/status?fresh=1").get_json()["ok"] is True
        r = client.post(f"{BASE}/complete", json={"prefix": "We compute", "suffix": ""}).get_json()
        assert r["reason"] == ""
        assert fake.generated()[-1]["model"] == "qwen2.5-coder-3b"


def test_fill_in_the_middle_prompt_is_written_by_synapse(client, on):
    with FakeLocalAI(reply=lambda p: " the ground state energy.\nMore text") as fake:
        on(fake.url)
        r = client.post(
            f"{BASE}/complete", json={"prefix": "# Note\n\nWe compute", "suffix": "\n\nNext paragraph."}
        ).get_json()
        assert r == {"text": " the ground state energy.", "reason": ""}
        sent = fake.generated()[0]
    assert sent["prompt"] == "<|fim_prefix|># Note\n\nWe compute<|fim_suffix|>\n\nNext paragraph.<|fim_middle|>"
    assert sent["stop"][0] == "\n" and "<|endoftext|>" in sent["stop"] and len(sent["stop"]) <= 4
    assert sent["stream"] is False and sent["temperature"] == 0.2 and sent["max_tokens"] == 64
    assert "suffix" not in sent and "raw" not in sent


def test_other_models_continue_the_text(client, on):
    with FakeLocalAI(models=("llama-3.2-3b",), reply=lambda p: " world$ and more") as fake:
        on(fake.url, model="llama-3.2-3b")
        st = client.get(f"{BASE}/status?fresh=1").get_json()
        assert st["ok"] is True and st["fim"] is False
        r = client.post(f"{BASE}/complete", json={"prefix": "Say $hello", "suffix": "$ now"}).get_json()
        assert r["text"] == " world"
        assert fake.generated()[0]["prompt"] == "Say $hello"


def test_busy_gpu_is_quiet_and_pauses(client, svc, on, monkeypatch):
    with FakeLocalAI() as fake:
        on(fake.url)
        assert client.get(f"{BASE}/status?fresh=1").get_json()["ok"] is True
        completer_mod = svc.plugins._active[PID].module.completer
        monkeypatch.setattr(completer_mod, "BUSY_PAUSE", 0.5)
        fake.busy = True  # an image model has the GPU
        r = client.post(f"{BASE}/complete", json={"prefix": "Hello ", "suffix": ""}).get_json()
        assert r["reason"] == "busy" and r["text"] == ""
        n = len(fake.generated())
        r = client.post(f"{BASE}/complete", json={"prefix": "Hello w", "suffix": ""}).get_json()
        assert r["reason"] == "busy" and len(fake.generated()) == n  # LocalAI is left alone
        assert client.get(f"{BASE}/status").get_json()["ok"] is True  # no notice in the editor
        # after the pause, suggestions come back
        fake.busy = False
        time.sleep(0.6)
        r = client.post(f"{BASE}/complete", json={"prefix": "Hello ", "suffix": ""}).get_json()
        assert r == {"text": "world", "reason": ""}


def test_warm_is_a_one_token_completion(svc, on):
    with FakeLocalAI() as fake:
        on(fake.url)
        act = svc.plugins._active[PID]
        c = act.module.Completer(
            lambda: svc.plugins.values(PID),
            client=lambda api, url: act.module.openai.OpenAICompatible(url, act.plugin.http),
        )
        c.status(warm=True)
        for _ in range(50):
            if any(p == "/v1/completions" for p, _ in fake.requests):
                break
            time.sleep(0.02)
        loads = [d for p, d in fake.requests if p == "/v1/completions"]
        assert loads == [{"model": "qwen2.5-coder-1.5b", "prompt": " ", "max_tokens": 1}]


def test_the_deployments_localai_wins(tmp_path, bundled):
    with FakeLocalAI() as localai, FakeOllama() as ollama:
        cfg = Config.from_env(tmp_path / "data")
        cfg.local_services = {"ollama": ollama.url, "localai": localai.url}
        app = create_app(cfg, start_indexer=False)
        try:
            c = app.test_client()
            assert c.post(f"/api/plugin-host/{PID}/enable").get_json()["plugin"]["running"]
            c.put(f"/api/plugin-host/{PID}/settings", json={"server": "ollama", "url": "http://127.0.0.1:9"})
            st = c.get(f"{BASE}/status?fresh=1").get_json()
            assert st["ok"] is True and st["server"] == "localai" and st["url"] == localai.url
            assert st["url_from_server"] is True
            c.post(f"{BASE}/complete", json={"prefix": "The cat sat on the", "suffix": ""})
            assert localai.generated() and ollama.requests == []
        finally:
            app.extensions["synapse"].plugins.stop()


@pytest.mark.parametrize(
    "model,start",
    [
        ("qwen2.5-coder-3b", "<|fim_prefix|>"),
        ("Qwen2.5-Coder:7b", "<|fim_prefix|>"),
        ("codegemma-2b", "<|fim_prefix|>"),
        ("starcoder2-3b", "<fim_prefix>"),
        ("codestral-22b", "[SUFFIX]"),
        ("deepseek-coder-1.3b", "<｜fim▁begin｜>"),
        ("qwen2.5-7b-instruct", None),
        ("llama-3.2-3b", None),
    ],
)
def test_fim_formats(mod, model, start):
    payload = mod.prompt.build_openai(model, "a", "b", length="line")
    if start is None:
        assert mod.prompt.fim_format(model) is None and payload["prompt"] == "a"
    else:
        assert payload["prompt"].startswith(start) and "a" in payload["prompt"] and "b" in payload["prompt"]


def test_same_model_across_servers(mod):
    same = mod.client.same_model
    assert same("qwen2.5-coder-3b", "qwen2.5-coder:3b")
    assert same("qwen2.5-coder", "qwen2.5-coder:latest")
    assert not same("qwen2.5-coder-7b", "qwen2.5-coder:3b")
    assert mod.client.find_model(["a-1b", "qwen2.5-coder-3b"], "qwen2.5-coder:3b") == "qwen2.5-coder-3b"
    assert mod.client.find_model(["x"], "y") is None


def test_busy_words(mod):
    Unavailable = mod.client.Unavailable

    class R:
        def __init__(self, status, data):
            self.status, self._data = status, data

        def json(self):
            return self._data

    class Http:
        def __init__(self, status, data):
            self.r = R(status, data)

        def request(self, *a, **k):
            return self.r

    def reason(status, message, path="/v1/completions"):
        c = mod.openai.OpenAICompatible("http://127.0.0.1:1", Http(status, {"error": {"message": message}}))
        with pytest.raises(Unavailable) as e:
            c._call("POST", path, 1.0, {})
        return e.value.reason

    assert reason(500, "CUDA error: out of memory") == "busy"
    assert reason(500, "ggml: OOM while loading") == "busy"
    assert reason(500, "the backend for this room is missing") == "error"  # "room" is not "oom"
    assert reason(500, "model x not found") == "no_model"
    assert reason(404, "", "/v1/models") == "unreachable"
