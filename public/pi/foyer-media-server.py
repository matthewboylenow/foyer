#!/usr/bin/env python3
"""Foyer local media server (Raspberry Pi).

Serves the agent's media store, /var/lib/foyer/media, to the player page on
127.0.0.1:8787 so a screen plays its videos and images from disk even with
the network away. Read-only, loopback only, hash-named files only; byte
ranges are supported because <video> asks for them.

  GET /<sha256>.<ext>           the file (200, or 206 for a Range)
  GET /ready?sha=<a>,<b>,...    {"ready":[...],"missing":[...]}
  GET /state                    the agent's sync state (state.json)

Python 3 standard library only; no dependencies to install.
"""
import json
import mimetypes
import os
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ROOT = os.environ.get("FOYER_MEDIA_DIR", "/var/lib/foyer/media")
PORT = int(os.environ.get("FOYER_MEDIA_PORT", "8787"))
NAME = re.compile(r"^([0-9a-f]{64})\.([a-z0-9]{2,5})$")
mimetypes.add_type("video/mp4", ".mp4")
mimetypes.add_type("video/webm", ".webm")
mimetypes.add_type("image/webp", ".webp")


def find(sha):
    """The stored file for a hash, whatever its extension."""
    try:
        for n in os.listdir(ROOT):
            m = NAME.match(n)
            if m and m.group(1) == sha:
                p = os.path.join(ROOT, n)
                # Only a file this process can actually serve counts as ready.
                return p if os.access(p, os.R_OK) else None
    except OSError:
        pass
    return None


class Handler(BaseHTTPRequestHandler):
    server_version = "foyer-media/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # quiet; systemd journal is enough
        pass

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/ready":
            shas = [s for s in parse_qs(u.query).get("sha", [""])[0].split(",") if re.fullmatch(r"[0-9a-f]{64}", s)]
            ready = [s for s in shas if find(s)]
            return self.send_json({"ready": ready, "missing": [s for s in shas if s not in ready]})
        if u.path == "/state":
            try:
                with open(os.path.join(ROOT, "state.json"), "rb") as f:
                    data = json.load(f)
            except (OSError, ValueError):
                data = {}
            return self.send_json(data)
        m = NAME.match(u.path.lstrip("/"))
        if not m:
            return self.send_json({"error": "not found"}, 404)
        path = os.path.join(ROOT, m.group(0))
        try:
            size = os.path.getsize(path)
            f = open(path, "rb")
        except OSError:
            return self.send_json({"error": "not found"}, 404)
        with f:
            ctype = mimetypes.guess_type("x." + m.group(2))[0] or "application/octet-stream"
            start, end = 0, size - 1
            rng = self.headers.get("Range")
            partial = False
            if rng:
                mm = re.match(r"bytes=(\d*)-(\d*)$", rng.strip())
                if not mm or (mm.group(1) == "" and mm.group(2) == ""):
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if mm.group(1) == "":
                    start = max(0, size - int(mm.group(2)))
                else:
                    start = int(mm.group(1))
                    if mm.group(2):
                        end = min(int(mm.group(2)), size - 1)
                if start >= size or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                partial = True
            length = end - start + 1
            self.send_response(206 if partial else 200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(length))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
            self.send_header("Access-Control-Allow-Origin", "*")
            if partial:
                self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
            self.end_headers()
            if self.command == "HEAD":
                return
            f.seek(start)
            remaining = length
            try:
                while remaining > 0:
                    chunk = f.read(min(1 << 16, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass


if __name__ == "__main__":
    if not os.path.isdir(ROOT):
        print("media dir %s missing; serving nothing until the agent creates it" % ROOT, file=sys.stderr)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        sys.exit(0)
