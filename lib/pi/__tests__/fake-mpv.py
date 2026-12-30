#!/usr/bin/env python3
"""Stands in for mpv in video-player.test.ts: the same JSON socket, with
playback that is only a clock. $FAKE_MPV/broken makes it exit at once,
$FAKE_MPV/frozen stops the clock. Every loadfile and stop is logged."""
import json, os, socket, sys, time

ctl = os.environ["FAKE_MPV"]
if "--profile=help" in sys.argv:
    print("Available profiles:\n\tfast\n\tgpu-hq")
    sys.exit(0)
with open(os.path.join(ctl, "log"), "a") as f:
    f.write("start\n")
if os.path.exists(os.path.join(ctl, "broken")):
    sys.exit(1)
path = next(a.split("=", 1)[1] for a in sys.argv if a.startswith("--input-ipc-server="))
srv = socket.socket(socket.AF_UNIX)
srv.bind(path)
srv.listen(1)
conn, _ = srv.accept()
props, t0, playing = {"start": "none"}, 0.0, None
for line in conn.makefile("rb"):
    r = json.loads(line)
    name, *args = r["command"]
    data, error = None, "success"
    if name in ("loadfile", "stop"):
        with open(os.path.join(ctl, "log"), "a") as f:
            f.write("%s %s\n" % (name, "resumed" if name == "loadfile" and props["start"] != "none" else "") if name == "loadfile" else "stop\n")
        playing = args[0] if name == "loadfile" else None
        t0 = time.time()
    elif name == "set_property":
        props[args[0]] = args[1]
    elif args[0] == "time-pos":
        if playing:
            data = 1.0 if os.path.exists(os.path.join(ctl, "frozen")) else time.time() - t0 + 1
        else:
            error = "property unavailable"
    elif args[0] == "vo-configured":
        data = playing is not None
    elif args[0] == "path":
        data = playing
    elif args[0] == "hwdec-current":
        data = "no"
    else:
        data = 0
    conn.sendall(json.dumps({"request_id": r["request_id"], "error": error, "data": data}).encode() + b"\n")
