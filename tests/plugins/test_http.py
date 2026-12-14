"""plugin.http: allowed hosts, public addresses, errors, redirects, caching, spacing, size limits."""

import http.server
import threading
import time

import pytest

from backend.online import http as online_http
from backend.plugins import http as H
from backend.plugins.errors import PluginError
from backend.plugins.http import HttpError, Offline, PluginHttp, allowed

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 2000


class Handler(http.server.BaseHTTPRequestHandler):
    hits: list = []

    def log_message(self, *a):
        pass

    def do_GET(self):
        Handler.hits.append((self.path, dict(self.headers)))
        if self.path == "/json":
            self._send(200, b'{"a": 1}', {"Content-Type": "application/json"})
        elif self.path == "/etag":
            if self.headers.get("If-None-Match") == '"v1"':
                self.send_response(304)
                self.end_headers()
            else:
                self._send(200, b"cached body", {"ETag": '"v1"'})
        elif self.path == "/missing":
            self._send(404, b"no")
        elif self.path == "/hop":
            self.send_response(302)
            self.send_header("Location", "/json")
            self.end_headers()
        elif self.path == "/away":
            self.send_response(302)
            self.send_header("Location", "https://example.com/x")
            self.end_headers()
        elif self.path == "/photo.jpg":
            self._send(200, JPEG, {"Content-Type": "image/jpeg"})
        elif self.path == "/fake.jpg":
            self._send(200, b"<html>not an image</html>", {"Content-Type": "image/jpeg"})
        elif self.path == "/page":
            self._send(200, b"<html></html>", {"Content-Type": "text/html; charset=utf-8"})
        elif self.path == "/to-photo":
            self.send_response(302)
            self.send_header("Location", "/photo.jpg")
            self.end_headers()
        elif self.path == "/big":
            self._send(200, b"x" * 5000)
        else:
            self._send(200, self.path.encode())

    def _send(self, status, body, headers=None):
        self.send_response(status)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@pytest.fixture(scope="module")
def server():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


@pytest.fixture(autouse=True)
def quick(monkeypatch):
    monkeypatch.setattr(H, "DEFAULT_GAP", 0.0)
    Handler.hits.clear()


def client(hosts=("127.0.0.1",)):
    return PluginHttp("demo", list(hosts), lambda: "Synapse/test (plugin demo)", private=True)


def test_hosts_match_the_permission():
    assert allowed("export.arxiv.org", ["export.arxiv.org"])
    assert not allowed("arxiv.org", ["export.arxiv.org"])
    assert allowed("export.arxiv.org", ["*.arxiv.org"]) and allowed("arxiv.org", ["*.arxiv.org"])
    assert not allowed("evilarxiv.org", ["*.arxiv.org"])


def test_get_json_with_params_and_user_agent(server):
    r = client().get(server + "/json")
    assert r.status == 200 and r.json() == {"a": 1} and not r.from_cache
    r = client().get(server + "/echo", params={"q": "a b"})
    assert r.text == "/echo?q=a+b"
    assert Handler.hits[-1][1]["User-Agent"] == "Synapse/test (plugin demo)"


def test_a_host_not_in_the_manifest_is_refused(server):
    with pytest.raises(PluginError, match='not in the plugin\'s "network" permission'):
        client(hosts=["example.org"]).get(server + "/json")
    with pytest.raises(PluginError, match="names no host"):
        client(hosts=[]).get(server + "/json")
    assert not Handler.hits


def test_this_computer_is_refused_unless_allowed(server):
    strict = PluginHttp("demo", ["127.0.0.1"], lambda: "ua")
    with pytest.raises(HttpError, match="this computer or the local network"):
        strict.get(server + "/json")


def test_errors_redirects_and_size(server):
    with pytest.raises(HttpError) as e:
        client().get(server + "/missing")
    assert e.value.status == 404
    assert client().get(server + "/missing", raise_for_status=False).status == 404
    assert client().get(server + "/hop").json() == {"a": 1}
    with pytest.raises(PluginError, match="example.com is not in"):
        client().get(server + "/away")  # a redirect to a host it may not reach
    with pytest.raises(HttpError, match="larger than"):
        client().get(server + "/big", max_bytes=1000)


def test_unreachable_is_offline():
    with pytest.raises(Offline):
        client().get("http://127.0.0.1:9/nothing", timeout=2)


def test_answers_are_cached_by_etag(server):
    c = client()
    first = c.get(server + "/etag")
    again = c.get(server + "/etag")
    assert first.text == again.text == "cached body"
    assert again.from_cache and Handler.hits[-1][1].get("If-None-Match") == '"v1"'


def test_requests_to_one_host_are_spaced(server, monkeypatch):
    monkeypatch.setattr(online_http, "HOST_GAPS", online_http.HostGaps())
    c = client()
    c.limit("127.0.0.1", 0.3)
    start = time.monotonic()
    for _ in range(3):
        c.get(server + "/x")
    assert time.monotonic() - start >= 0.55
    monkeypatch.setattr(online_http, "ARXIV_SPACING", 3.0)  # tests/conftest.py turns it off
    assert H._gap_for("export.arxiv.org") == ("arxiv.org", 3.0) == H._gap_for("rss.arxiv.org")
    assert H._gap_for("example.org") == ("example.org", H.DEFAULT_GAP)


def test_arxiv_spacing_is_shared_with_synapse(monkeypatch):
    """A plugin's request to arXiv and Synapse's own (arxiv_wait) take turns in one line."""
    monkeypatch.setattr(online_http, "HOST_GAPS", online_http.HostGaps())
    monkeypatch.setattr(online_http, "ARXIV_SPACING", 0.3)
    stamps = []

    class Answer:
        status_code, headers, encoding, reason = 200, {}, "utf-8", "OK"

        def iter_content(self, n):
            return [b"ok"]

        def close(self):
            pass

    def request(*a, **kw):
        stamps.append(time.monotonic())
        return Answer()

    monkeypatch.setattr(online_http, "public_request", request)
    c = PluginHttp("p", ["export.arxiv.org"], lambda: "test")
    online_http.arxiv_wait()
    stamps.append(time.monotonic())
    c.get("https://export.arxiv.org/api/query", cache=False)
    online_http.arxiv_wait()
    stamps.append(time.monotonic())
    gaps = [b - a for a, b in zip(stamps, stamps[1:])]
    assert min(gaps) >= 0.28, gaps


def test_loopback_permission_connects_without_proxy_or_dns(server, monkeypatch):
    monkeypatch.setenv("HTTP_PROXY", "http://192.0.2.1:9")
    monkeypatch.setenv("ALL_PROXY", "http://192.0.2.1:9")
    monkeypatch.setenv("NO_PROXY", "")
    c = PluginHttp("local", ["loopback"], lambda: "test")
    assert c.get(server + "/json").json() == {"a": 1}
    # localhost is pinned to a literal, rather than trusting local DNS configuration.
    assert c.get(server.replace("127.0.0.1", "localhost") + "/json").json() == {"a": 1}
    for url in ("http://[::1]:11434/x", "http://127.2.3.4/x"):
        assert c._check(url)
    for url in ("http://192.168.1.1/x", "https://example.com/x", "http://localhost.evil/x", "http://loopback/x"):
        with pytest.raises(PluginError):
            c.get(url)
    with pytest.raises(HttpError, match="credentials"):
        c.get("http://user:secret@localhost/x")
    with pytest.raises(PluginError, match="example.com"):
        c.get(server + "/away")
    assert len(Handler.hits) == 3


def test_web_permission_cannot_reach_loopback_through_redirect(server, monkeypatch):
    c = PluginHttp("web", ["example.com"], lambda: "test")

    class Redirect:
        status_code = 302
        headers = {"Location": server + "/json"}

        def close(self):
            pass

    monkeypatch.setattr(online_http, "public_request", lambda *a, **kw: Redirect())
    with pytest.raises(PluginError):
        c.get("https://example.com/start")
    assert not Handler.hits


def test_local_services_count_as_this_computer(monkeypatch):
    """--local-service ollama=http://ollama:11434: exactly that origin, for the loopback permission only."""
    sent = []

    class Answer:
        status_code = 200
        headers: dict = {}
        encoding = "utf-8"
        reason = "OK"

        def iter_content(self, size):
            yield b'{"ok": true}'

        def close(self):
            pass

    def local_request(method, url, **kw):
        sent.append(url)
        return Answer()

    monkeypatch.setattr(H, "_local_request", local_request)
    monkeypatch.setattr(online_http, "public_request", lambda *a, **kw: pytest.fail("must not go to the web"))
    services = {"ollama": "http://ollama:11434"}
    c = PluginHttp("ai", ["loopback"], lambda: "test", services=services)
    assert c.local_service("ollama") == "http://ollama:11434" and c.local_service("other") is None
    assert c.get("http://ollama:11434/api/tags").json() == {"ok": True}
    assert c.post("http://OLLAMA:11434/api/generate", json={}).status == 200
    assert sent == ["http://ollama:11434/api/tags", "http://OLLAMA:11434/api/generate"]
    for url in ("http://ollama:22/", "https://ollama:11434/", "http://ollama/", "http://ollama.evil:11434/"):
        with pytest.raises(PluginError):
            c.get(url)
    with pytest.raises(HttpError, match="credentials"):
        c.get("http://user:pw@ollama:11434/")
    # without the loopback permission the service is just another host
    web = PluginHttp("web", ["example.com"], lambda: "test", services=services)
    with pytest.raises(PluginError, match="ollama"):
        web.get("http://ollama:11434/api/tags")
    assert len(sent) == 2


def test_request_errors_do_not_quote_the_url(monkeypatch):
    import requests

    def fail(*args, **kwargs):
        raise requests.exceptions.InvalidURL("https://api.example/works?api_key=private-secret")

    monkeypatch.setattr(H, "_local_request", fail)
    with pytest.raises(HttpError) as error:
        client().get("http://127.0.0.1:9/works", params={"api_key": "private-secret"})
    assert "InvalidURL" in str(error.value) and "private-secret" not in str(error.value)


def test_web_images_fetch_only_images(server):
    c = PluginHttp("photos", ["web-images"], lambda: "test", private=True)
    got = c.get_image(server + "/to-photo")
    assert got.content == JPEG and got.url.endswith("/photo.jpg")
    with pytest.raises(HttpError, match="not the image/jpeg"):
        c.get_image(server + "/fake.jpg")
    with pytest.raises(HttpError, match="text/html"):
        c.get_image(server + "/page")
    with pytest.raises(HttpError, match="larger"):
        c.get_image(server + "/photo.jpg", max_bytes=1000)
    with pytest.raises(HttpError, match="404"):
        c.get_image(server + "/missing")
    # the permission covers images only, and only through get_image
    with pytest.raises(PluginError, match="network"):
        PluginHttp("photos", ["web-images"], lambda: "test").get("https://example.com/x")
    with pytest.raises(PluginError, match="web-images"):
        client(["127.0.0.1"]).get_image(server + "/photo.jpg")


def test_web_images_never_reach_this_computer(server, monkeypatch):
    c = PluginHttp("photos", ["web-images", "loopback"], lambda: "test", services={"ai": "http://ai:8080"})
    for url in (server + "/photo.jpg", "http://localhost/x.jpg", "http://ai:8080/x.jpg"):
        with pytest.raises(PluginError, match="public websites"):
            c.get_image(url)

    class Redirect:
        status_code = 302
        headers = {"Location": server + "/photo.jpg"}

        def close(self):
            pass

    monkeypatch.setattr(online_http, "public_request", lambda *a, **kw: Redirect())
    with pytest.raises(PluginError, match="public websites"):
        c.get_image("https://example.com/photo.jpg")
    with pytest.raises(HttpError, match="credentials"):
        c.get_image("https://user:pw@example.com/photo.jpg")
    assert not [h for h in Handler.hits if h[0] == "/photo.jpg"]
