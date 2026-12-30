#!/usr/bin/env python3
"""Foyer video player (Raspberry Pi). Off unless FOYER_PLAYER=1 in local.env.

Chromium is smooth enough for slides but not for full-screen video on a
Pi 4, so a full-screen video is played by mpv in a window of its own on top
of Chromium. The player page stays in charge: it asks for a video when its
slide comes up, keeps asking while the slide is on, and says when to stop.
Every way this can fail ends with mpv gone and the page visible again, and
the page then plays the same file itself.

  GET  /status   {"available","playing","reason",...}
  POST /play     {"session","sha","fit","audio"}: answers once the picture moves
  POST /keep     {"session"}: the slide is still on
  POST /stop     {"session"}

Loopback only, and only for Foyer's own origin: a web page shown on a slide
must not be able to take over the screen. Files are named by hash and come
from the agent's verified store, never from a URL. Runs in the desktop
session, started by foyer-kiosk.sh. Python 3 standard library only.
"""
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROOT = os.environ.get("FOYER_MEDIA_DIR", "/var/lib/foyer/media")
PORT = int(os.environ.get("FOYER_PLAYER_PORT", "8788"))
MPV = os.environ.get("FOYER_MPV", "mpv")
RUN = os.environ.get("XDG_RUNTIME_DIR") or "/tmp"
SOCK = os.path.join(RUN, "foyer-player.sock")
PIDFILE = os.path.join(RUN, "foyer-player-mpv.pid")
HWDEC = os.environ.get("FOYER_PLAYER_HWDEC", "v4l2m2m,drm,v4l2m2m-copy,drm-copy")

SHA = re.compile(r"^[0-9a-f]{64}$")
NAME = re.compile(r"^([0-9a-f]{64})\.[a-z0-9]{2,5}$")


def seconds(name, default):
    return float(os.environ.get(name, default))


START_S = seconds("FOYER_PLAYER_START_S", 8)      # first moving picture within this
STUCK_S = seconds("FOYER_PLAYER_STUCK_S", 10)     # picture still for this long: restart mpv
# The page renews every 5 s. Long enough for Chromium to crash and come
# back without the video stopping, short enough that a video never outlives
# a page that is gone for good.
LEASE_S = seconds("FOYER_PLAYER_LEASE_S", 150)
MAX_FAILURES = 3                                  # in FAILURE_WINDOW_S: leave video to Chromium
FAILURE_WINDOW_S = seconds("FOYER_PLAYER_WINDOW_S", 600)
REST_S = seconds("FOYER_PLAYER_REST_S", 1800)     # ...for this long


def log(msg):
    print("%s %s" % (time.strftime("%Y-%m-%dT%H:%M:%S"), msg), flush=True)


def find(sha):
    try:
        for n in os.listdir(ROOT):
            m = NAME.match(n)
            if m and m.group(1) == sha:
                p = os.path.join(ROOT, n)
                return p if os.access(p, os.R_OK) else None
    except OSError:
        pass
    return None


class Mpv:
    """One mpv process and its JSON socket. Any failure raises OSError."""

    def __init__(self, tuned):
        args = [MPV, "--no-config", "--idle=yes", "--force-window=no", "--fullscreen", "--no-terminal",
                "--input-ipc-server=" + SOCK, "--input-default-bindings=no", "--no-osc", "--osd-level=0",
                "--cursor-autohide=always", "--loop-file=inf", "--vo=gpu", "--stop-screensaver=no"]
        if tuned:
            args += ["--gpu-context=wayland", "--hwdec=" + HWDEC, "--video-sync=display-resample"]
            if "fast" in self.profiles():
                args.append("--profile=fast")
        else:
            args.append("--hwdec=auto-safe")
        self.unlink()
        self.proc = subprocess.Popen(args, stdin=subprocess.DEVNULL)
        with open(PIDFILE, "w") as f:
            f.write(str(self.proc.pid))
        self.sock = None
        self.buf = b""
        self.n = 0
        deadline = time.monotonic() + START_S
        while self.sock is None:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(3)
            try:
                s.connect(SOCK)
                self.sock = s
            except OSError:
                s.close()
                if self.proc.poll() is not None or time.monotonic() > deadline:
                    self.kill()
                    raise OSError("mpv did not start")
                time.sleep(0.05)

    @staticmethod
    def profiles():
        # mpv exits on a profile it does not know, and older ones lack "fast".
        try:
            out = subprocess.run([MPV, "--no-config", "--profile=help"], capture_output=True, text=True, timeout=10).stdout
            return re.findall(r"^\s+(\S+)", out, re.M)
        except (OSError, subprocess.SubprocessError):
            return []

    @staticmethod
    def unlink():
        try:
            os.unlink(SOCK)
        except OSError:
            pass

    def call(self, *command):
        """Send a command and return its data (None when mpv says it has none)."""
        self.n += 1
        self.sock.sendall(json.dumps({"command": command, "request_id": self.n}).encode() + b"\n")
        deadline = time.monotonic() + 3
        while True:
            while b"\n" in self.buf:
                line, self.buf = self.buf.split(b"\n", 1)
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get("request_id") == self.n and "error" in r:
                    if r["error"] not in ("success", "property unavailable"):
                        raise OSError("mpv %s: %s" % (command[0], r["error"]))
                    return r.get("data")
            if time.monotonic() > deadline:
                raise OSError("mpv stopped answering")
            got = self.sock.recv(65536)
            if not got:
                raise OSError("mpv closed its socket")
            self.buf += got

    def get(self, name):
        return self.call("get_property", name)

    def decoder(self):
        d = self.get("hwdec-current")
        return d if d and d != "no" else "software"

    def set(self, name, value):
        self.call("set_property", name, value)

    def kill(self):
        if self.sock:
            self.sock.close()
        if self.proc.poll() is None:
            self.proc.kill()
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            pass
        self.unlink()


def kill_leftover():
    """An mpv whose service was killed outright would cover the page forever."""
    try:
        with open(PIDFILE) as f:
            pid = int(f.read())
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            if SOCK.encode() in f.read():
                os.kill(pid, signal.SIGKILL)
                log("killed an mpv left over from an earlier run")
    except (OSError, ValueError):
        pass


class Player:
    def __init__(self):
        self.lock = threading.RLock()
        self.mpv = None
        self.tuned = True
        self.want = None        # {"session", "sha", "path", "fit", "audio"} while a video should be on
        self.lease = 0.0
        self.pos = None         # last playback position, and when it last moved
        self.moved = 0.0
        self.failures = []
        self.rest_until = 0.0
        self.reason = ""

    # Everything below runs with the lock held.
    def drop(self):
        if self.mpv:
            self.mpv.kill()
            self.mpv = None

    def failed(self, why):
        now = time.monotonic()
        self.reason = why
        log("failed: %s" % why)
        self.drop()
        self.failures = [t for t in self.failures if now - t < FAILURE_WINDOW_S] + [now]
        if len(self.failures) >= MAX_FAILURES:
            self.failures = []
            self.rest_until = now + REST_S
            log("too many failures; leaving video to Chromium for %d minutes" % (REST_S // 60))

    def resting(self):
        return time.monotonic() < self.rest_until

    def end(self):
        self.want = None
        self.pos = None
        if self.mpv:
            try:
                # Closes the window and keeps mpv ready. Wait for it to be
                # gone: a video loaded before that would reuse the window,
                # which may be behind a restarted Chromium.
                self.mpv.call("stop")
                deadline = time.monotonic() + 2
                while self.mpv.get("vo-configured"):
                    if time.monotonic() > deadline:
                        raise OSError("window did not close")
                    time.sleep(0.02)
            except OSError:
                self.drop()

    def show(self, start):
        """Put self.want on screen; True once its picture is moving."""
        w = self.want
        while not self.resting():
            try:
                if self.mpv is None:
                    self.mpv = Mpv(self.tuned)
                m = self.mpv
                m.set("panscan", 1.0 if w["fit"] == "cover" else 0.0)
                m.set("mute", not w["audio"])
                m.set("aid", "auto" if w["audio"] else "no")
                m.set("start", "%.3f" % start if start else "none")
                m.call("loadfile", w["path"], "replace")
                first, deadline = None, time.monotonic() + START_S
                while time.monotonic() < deadline:
                    pos = m.get("time-pos")
                    if pos is not None and m.get("vo-configured") and m.get("path") == w["path"]:
                        if first is not None and pos != first:
                            # Later loops start from the top again.
                            m.set("start", "none")
                            self.pos, self.moved, self.reason = pos, time.monotonic(), ""
                            log("playing %s (%s, decoder %s)" % (w["sha"][:12], w["fit"], m.decoder()))
                            return True
                        first = pos if first is None else first
                    time.sleep(0.05)
                raise OSError("no moving picture within %d s" % START_S)
            except OSError as e:
                # An older mpv may refuse the tuned options: try plain ones.
                self.tuned = not self.tuned
                self.failed(str(e))
        self.want = None
        return False

    # ── Requests ──
    def play(self, session, sha, fit, audio):
        with self.lock:
            if self.resting():
                return False
            path = find(sha)
            if not path:
                self.reason = "file is not in the store"
                return False
            old = self.want
            self.lease = time.monotonic() + LEASE_S
            self.want = {"session": session, "sha": sha, "path": path, "fit": fit, "audio": audio}
            if old == self.want and self.mpv:
                return True
            start = None
            if old and old["session"] != session:
                # A new browser: its window is on top of ours. Closing and
                # opening ours puts it back in front, at the same place.
                if old["sha"] == sha:
                    start = self.pos
                self.end()
                self.want = {"session": session, "sha": sha, "path": path, "fit": fit, "audio": audio}
            return self.show(start)

    def keep(self, session):
        with self.lock:
            if not self.want or self.want["session"] != session:
                return False
            self.lease = time.monotonic() + LEASE_S
            return True

    def stop(self, session):
        with self.lock:
            if self.want and self.want["session"] == session:
                self.end()

    def status(self):
        with self.lock:
            s = {"available": not self.resting(), "playing": bool(self.want), "reason": self.reason}
            if self.want and self.mpv:
                try:
                    s.update(sha=self.want["sha"], position=self.pos, decoder=self.mpv.decoder(),
                             dropped=self.mpv.get("frame-drop-count"), late=self.mpv.get("vo-delayed-frame-count"))
                except OSError:
                    pass  # check() deals with it
            return s

    def check(self):
        """Once a second: is what should be on screen still moving?"""
        with self.lock:
            if not self.want:
                return
            now = time.monotonic()
            if now > self.lease:
                log("the page stopped asking; closing the video")
                self.end()
                return
            try:
                if self.mpv is None or self.mpv.proc.poll() is not None:
                    raise OSError("mpv exited")
                pos = self.mpv.get("time-pos")
                if pos is not None and pos != self.pos:
                    self.pos, self.moved = pos, now
                elif now - self.moved > STUCK_S:
                    raise OSError("picture stopped for %d s" % STUCK_S)
            except OSError as e:
                resume = self.pos
                self.failed(str(e))
                self.show(resume)


PLAYER = Player()


def origin_of(url):
    u = urlparse(url)
    return "%s://%s" % (u.scheme, u.netloc)


class Handler(BaseHTTPRequestHandler):
    server_version = "foyer-player/1"
    protocol_version = "HTTP/1.1"
    timeout = 60
    allowed = ""

    def log_message(self, *args):
        pass

    def reply(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", self.allowed)
        self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", self.allowed)
        self.send_header("Access-Control-Allow-Methods", "GET, POST")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self):
        # No Origin is a person with curl on the Pi.
        if self.headers.get("Origin") not in (None, self.allowed):
            return self.reply({"error": "forbidden"}, 403)
        if self.path != "/status":
            return self.reply({"error": "not found"}, 404)
        return self.reply(PLAYER.status())

    def do_POST(self):
        self.close_connection = True
        if self.headers.get("Origin") != self.allowed:
            return self.reply({"error": "forbidden"}, 403)
        try:
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n)) if 0 < n <= 4096 else None
            session = body["session"]
            if not isinstance(session, str) or not 0 < len(session) <= 64:
                raise ValueError
            if self.path == "/play":
                sha = body["sha"]
                if not isinstance(sha, str) or not SHA.match(sha):
                    raise ValueError
                playing = PLAYER.play(session, sha, "contain" if body.get("fit") == "contain" else "cover", body.get("audio") is True)
                return self.reply({"playing": playing, "reason": PLAYER.reason})
            if self.path == "/keep":
                playing = PLAYER.keep(session)
                return self.reply({"playing": playing, "reason": PLAYER.reason})
            if self.path == "/stop":
                PLAYER.stop(session)
                return self.reply({"playing": False})
        except (ValueError, KeyError, TypeError):
            return self.reply({"error": "bad request"}, 400)
        return self.reply({"error": "not found"}, 404)


def main():
    url = os.environ.get("FOYER_URL", "")
    if not url:
        sys.exit("FOYER_URL is not set")
    Handler.allowed = origin_of(url)
    watch = int(os.environ.get("FOYER_PLAYER_PARENT", "0"))
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)  # taken: exit, the launcher tries again
    srv.daemon_threads = True
    kill_leftover()

    def bye(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, bye)
    signal.signal(signal.SIGINT, bye)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    log("ready on 127.0.0.1:%d for %s" % (PORT, Handler.allowed))
    try:
        while not watch or os.path.exists("/proc/%d" % watch):
            time.sleep(1)
            PLAYER.check()
    finally:
        # Not PLAYER.lock: a request may hold it, and mpv must go regardless.
        if PLAYER.mpv:
            PLAYER.mpv.kill()


if __name__ == "__main__":
    main()
