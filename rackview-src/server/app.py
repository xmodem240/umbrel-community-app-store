"""RackView - web server.

Two ports:
  8080  the app. Behind Umbrel's login; see guard.py.
  8081  the QR code page. No login, read only, and only for racks with sharing switched on.
"""
import gzip
import hashlib
import json
import logging
import mimetypes
import os
import re
import signal
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import guard
import model
import store as st
from discovery import Scanner

VERSION = os.environ.get("RACKVIEW_VERSION", "dev")
WEB = os.environ.get("WEB_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web"))
log = logging.getLogger("rackview")
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
       "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("font/woff2", ".woff2")
JSON_MAX, RESTORE_MAX = 4 * 1024 * 1024, 200 * 1024 * 1024


def load_static(root):
    """Every file the browser may ask for, read once. Nothing else on disk can be reached."""
    out = {}
    for folder, _, names in os.walk(root):
        for n in names:
            p = os.path.join(folder, n)
            with open(p, "rb") as f:
                body = f.read()
            kind = mimetypes.guess_type(n)[0] or "application/octet-stream"
            zipped = gzip.compress(body, 6, mtime=0) if kind.startswith("text/") or "svg" in kind else None
            out["/" + os.path.relpath(p, root).replace(os.sep, "/")] = (
                body, zipped, kind + ("; charset=utf-8" if kind.startswith("text/") else ""),
                '"' + hashlib.sha256(body).hexdigest()[:20] + '"')
    return out


class Refused(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64

    def __init__(self, addr, handler, limit=64, **ctx):
        self.slots = threading.BoundedSemaphore(limit)
        self.__dict__.update(ctx)
        super().__init__(addr, handler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):      # too many open connections: drop the newest
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            log.exception("request failed")


class Base(BaseHTTPRequestHandler):
    timeout = 20
    server_version, sys_version = "RackView", ""
    protocol_version = "HTTP/1.0"

    def log_message(self, *a):
        pass

    def reply(self, code, body=b"", kind="application/json", extra=()):
        self.send_response(code)
        for k, v in (("Content-Type", kind), ("Content-Length", str(len(body))), ("X-Content-Type-Options", "nosniff"),
                     ("Referrer-Policy", "no-referrer"), ("Content-Security-Policy", CSP),
                     ("Cache-Control", "no-store"), *extra):
            if k == "Cache-Control" and any(e[0] == k for e in extra) and v == "no-store":
                continue
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def json(self, obj, code=200):
        self.reply(code, json.dumps(obj, ensure_ascii=False).encode())

    def static(self, path):
        f = self.server.files.get(path)
        if not f:
            raise Refused(404, "This page does not exist.")
        body, zipped, kind, tag = f
        head = [("Cache-Control", "no-cache"), ("ETag", tag), ("Vary", "Accept-Encoding")]
        if self.headers.get("If-None-Match") == tag:
            return self.reply(304, b"", kind, head)
        if zipped and "gzip" in self.headers.get("Accept-Encoding", ""):
            return self.reply(200, zipped, kind, [*head, ("Content-Encoding", "gzip")])
        self.reply(200, body, kind, head)

    def run(self, route):
        try:
            route(urlsplit(self.path).path)
        except Refused as e:
            self.json({"error": str(e)}, e.code)
        except model.Invalid as e:
            self.json({"error": str(e)}, 400)
        except KeyError as e:
            self.json({"error": str(e.args[0])}, 404)
        except st.Conflict as e:
            self.json({"error": str(e), "conflict": True}, 409)
        except (ConnectionError, TimeoutError):
            raise
        except OSError as e:
            log.exception("disk")
            self.json({"error": f"RackView could not save: {e.strerror or 'disk error'}."}, 500)
        except Exception:                               # noqa: BLE001
            log.exception("request failed")
            self.json({"error": "RackView had an error. The app log has the details."}, 500)

    def do_GET(self):
        self.run(self.get)

    do_HEAD = do_GET


class Public(Base):
    """The QR code page. It has no route that changes anything."""

    def get(self, path):
        m = re.fullmatch(r"/api/public/([a-z0-9]{16})", path)
        if m:
            rack = self.server.store.by_token(m[1])
            if not rack:
                raise Refused(404, "This rack is not shared.")
            return self.json({"rack": rack})
        if re.fullmatch(r"/r/[a-z0-9]{16}", path):
            path = "/index.html"
        elif path in ("/", "/index.html"):
            raise Refused(404, "Scan the QR code on a rack.")
        self.static(path)


class Main(Base):
    def run(self, route):
        if not self.server.source.allowed(self.client_address[0]):
            log.warning("refused a request from %s", self.client_address[0])
            return self.json({"error": "Open RackView from your Umbrel."}, 403)
        super().run(route)

    def body(self, limit):
        try:
            n = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise Refused(411, "The request has no length.") from None
        if n < 0 or n > limit:
            self.close_connection = True
            raise Refused(413, "The file is too large.")
        b = self.rfile.read(n)
        if len(b) != n:
            raise Refused(400, "The upload stopped early.")
        return b

    def data(self):
        try:
            return model.obj(json.loads(self.body(JSON_MAX) or b"{}"), "Request")
        except (ValueError, RecursionError) as e:
            if isinstance(e, model.Invalid):
                raise
            raise Refused(400, "The request is not valid JSON.") from None

    def get(self, path):
        s = self.server.store
        if path == "/":
            return self.static("/index.html")
        if path == "/api/health":
            return self.json({"ok": True})
        if path == "/api/state":
            return self.json({"racks": list(s.state["racks"].values()), "settings": s.safe_settings(),
                              "publicPort": self.server.public_port, "version": VERSION, "notice": s.notice})
        if path == "/api/scan":
            return self.json(self.server.scanner.status())
        if path == "/api/backup":
            return self.reply(200, s.backup(), "application/zip",
                              [("Content-Disposition", 'attachment; filename="rackview-backup.zip"')])
        if path.startswith("/photos/"):
            b = s.read_photo(path[8:])
            return self.reply(200, b, st.image_type(b) or "application/octet-stream",
                              [("Cache-Control", "private, max-age=31536000, immutable")])
        self.static(path)

    def write(self, path):
        # A page on another site cannot send this header without permission, which is never given.
        if self.headers.get("X-RackView") != "1" or self.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"):
            raise Refused(403, "Changes are accepted only from RackView itself.")
        s, m, key = self.server.store, re.fullmatch(r"/api/racks/([a-z0-9]{1,16})(/token)?", path), self.command
        if (key, path) == ("POST", "/api/racks"):
            return self.json({"rack": s.create(self.data().get("rack"))}, 201)
        if m and key == "PUT" and not m[2]:
            d = self.data()
            return self.json({"rack": s.update(m[1], d.get("rev"), d.get("rack"))})
        if m and key == "DELETE" and not m[2]:
            s.delete(m[1])
            return self.json({"ok": True})
        if m and key == "POST" and m[2]:
            return self.json({"rack": s.new_token(m[1])})
        if (key, path) == ("PUT", "/api/settings"):
            s.set_settings(self.data())
            return self.json({"settings": s.safe_settings()})
        if (key, path) == ("POST", "/api/photos"):
            return self.json({"id": s.add_photo(self.body(st.PHOTO_MAX + 1))}, 201)
        if (key, path) == ("POST", "/api/restore"):
            s.restore(self.body(RESTORE_MAX))
            return self.json({"ok": True})
        if (key, path) == ("POST", "/api/scan"):
            cfg = s.state["settings"]
            if not cfg["networks"] and not cfg["switches"]:
                raise model.Invalid("Enter a network to scan first.")
            if not self.server.scanner.start(cfg):
                raise Refused(409, "A scan is already running.")
            return self.json({"ok": True})
        if (key, path) == ("DELETE", "/api/scan"):
            self.server.scanner.stop.set()
            return self.json({"ok": True})
        raise Refused(404, "This action does not exist.")

    def do_POST(self):
        self.run(self.write)

    do_PUT = do_DELETE = do_POST


def make(data_dir, main=("0.0.0.0", 8080), public=("0.0.0.0", 8081), public_port=8796, source=None):
    store, files = st.Store(data_dir), load_static(WEB)
    a = Server(main, Main, store=store, files=files, scanner=Scanner(), public_port=public_port,
               source=source or guard.Source(os.environ.get("TRUSTED_PROXY_HOST", ""), guard.read_gateway()))
    b = Server(public, Public, limit=32, store=store, files=files)
    return a, b


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s", stream=sys.stdout)
    socket.setdefaulttimeout(20)
    a, b = make(os.environ.get("APP_DATA_DIR", "/data"), public_port=int(os.environ.get("PUBLIC_PORT", "8796")))
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=a.shutdown).start())
    threading.Thread(target=b.serve_forever, daemon=True).start()
    log.info("RackView %s is ready", VERSION)
    a.serve_forever()


if __name__ == "__main__":
    main()
