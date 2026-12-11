"""Flask application factory: builds the app from the services, the access guard, the JSON API
blueprints and the frontend, and starts the background work."""

from __future__ import annotations

import logging
import mimetypes

from flask import Flask, jsonify, request
from werkzeug.exceptions import HTTPException

from .config import Config
from .library.citekeys import CitationKeyError
from .library.private import PrivateError
from .library.repository import NotFound
from .services import Services

log = logging.getLogger(__name__)
mimetypes.add_type("application/manifest+json", ".webmanifest")
# pdf.js is served as ES modules and WebAssembly; browsers refuse modules sent as text/plain, and
# older Pythons do not know these types
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("application/wasm", ".wasm")


def create_app(config: Config | None = None, *, start_indexer: bool = True) -> Flask:
    """The app for ``config``. Tests pass ``start_indexer=False`` to skip the background work."""
    config = config or Config.from_env()
    if config.public_url and config.lan:
        raise ValueError("public_url requires loopback-only listening; LAN access would bypass the tunnel")
    if config.container and (config.lan or not config.public_url):
        raise ValueError("container mode is reached through a tunnel: it needs public_url and no LAN access")
    app = Flask(__name__, static_folder=None)
    app.config["MAX_CONTENT_LENGTH"] = 512 * 1024 * 1024
    services = Services(config)
    app.extensions["synapse"] = services

    from .access import guard
    from .access.proxy import ProxyMiddleware

    app.wsgi_app = ProxyMiddleware(  # type: ignore[method-assign]
        app.wsgi_app, config.public_url, private_peers=config.container
    )
    guard.install(app, config.allowed_hosts, config.lan, public_url=config.public_url)

    from flask import g

    from .changes import CLIENT_HEADER
    from .library.agent import reset_device, set_device
    from .library.private import HEADER as PRIVATE_HEADER
    from .library.private import asking_device
    from .library.private import reset_scope as reset_private_scope
    from .library.private import set_scope as set_private_scope
    from .notes.locks import reset_viewer, set_viewer

    @app.before_request
    def _device():  # after the guard: the notes history credits edits to the device making them
        dev = g.get("device")
        g.device_token = set_device(dev.get("name") if dev else None)
        # the page asking, for the notes it unlocked (backend/notes/locks.py); never an AI app (/mcp)
        who = dev["id"] if dev else ("this-computer" if g.get("this_computer") else "")
        page = "" if request.path.startswith("/mcp") else request.headers.get(CLIENT_HEADER) or ""
        g.viewer_token = set_viewer(who, page)
        # the device asking, for private folders it unlocked (backend/library/private.py); never an
        # AI app, the companion or anything else that signs in with a token
        app_page = who and g.get("access_token") is None and not request.path.startswith("/mcp")
        g.private_token = set_private_scope(who if app_page else None)

    @app.after_request
    def _private_not_kept(resp):
        # A device that unlocked private folders gets answers that may hold them: neither the
        # browser's cache nor an offline copy (frontend/sw.js, docs/offline.md) may keep those.
        # Files say themselves whether they are private; any other answer of the API is marked
        # while the device has them unlocked.
        path = request.path
        if (
            resp.headers.get(PRIVATE_HEADER) is None
            and path.startswith("/api/")
            and not path.startswith(("/api/plugin-files/", "/api/offline/"))
            and asking_device()
        ):
            s = services
            if s.private.may_see() and (s.private.folders() or s.note_service.private_folders.all()):
                resp.headers[PRIVATE_HEADER] = "1"
        if resp.headers.get(PRIVATE_HEADER) == "1":
            resp.headers["Cache-Control"] = "no-store"
        return resp

    @app.teardown_request
    def _device_done(_exc):
        for key, reset in (
            ("device_token", reset_device),
            ("viewer_token", reset_viewer),
            ("private_token", reset_private_scope),
        ):
            token = g.pop(key, None)
            if token is not None:
                try:
                    reset(token)
                except ValueError:  # set in another context (should not happen); nothing to undo
                    pass

    from . import frontend
    from .api import register_blueprints

    register_blueprints(app)
    app.register_blueprint(frontend.bp)  # last: its catch-all serves the static files

    @app.errorhandler(CitationKeyError)
    def citation_key_error(e):
        from .api import failure

        return failure(e)

    @app.errorhandler(PrivateError)
    def private_locked(e: PrivateError):
        # a private folder that this device has not unlocked (backend/library/private.py)
        return jsonify(error=str(e), private_locked=e.status == 423), e.status

    @app.errorhandler(NotFound)
    def not_found(e):
        return jsonify(error="Item not found"), 404

    @app.errorhandler(HTTPException)
    def http_error(e: HTTPException):
        if request.path.startswith("/api/"):
            return jsonify(error=e.description or e.name), e.code
        return e

    # Annotations saved by older versions as SVG markup become records (once, after a backup).
    try:
        from .library.annotations_legacy import migrate_legacy

        migrate_legacy(services)
    except Exception:
        log.exception("Converting old annotations failed; the old data is kept")

    # Plugins that are on start now (none with --safe-mode); see backend/plugins/.
    services.plugins.start("app")

    if start_indexer and (services.settings.get("fulltext_auto_index") or services.fulltext.pending_reindex()):
        services.indexer.sync()
    if start_indexer:
        services.attachments.start()
        services.backups.start()
        services.note_service.history.start()  # checkpoints of idle edits, changes made outside
        services.updates.start()  # newer code on GitHub (Settings → Updates)
    return app
