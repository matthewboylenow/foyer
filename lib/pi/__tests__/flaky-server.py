#!/usr/bin/env python3
"""A static server for the agent tests that drops the connection the first
time a given file is requested, after sending part of it, and honours
Range on the retry; it logs every request so a test can count downloads.
Usage: flaky-server.py PORT ROOT LOGFILE CUT_BYTES"""
import os, sys, http.server, socketserver

PORT, ROOT, LOG, CUT = int(sys.argv[1]), sys.argv[2], sys.argv[3], int(sys.argv[4])
seen = {}

class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)
    def log_message(self, *a):
        pass
    def do_GET(self):
        path = self.path.split('?')[0]
        with open(LOG, 'a') as f:
            f.write(f"GET {path} {self.headers.get('Range', '-')}\n")
        fs = os.path.join(ROOT, path.lstrip('/'))
        if not os.path.isfile(fs) or not path.startswith('/media/'):
            return super().do_GET()
        size = os.path.getsize(fs)
        rng = self.headers.get('Range')
        start = 0
        if rng and rng.startswith('bytes='):
            start = int(rng[6:].split('-')[0] or 0)
        n = seen.get(path, 0); seen[path] = n + 1
        with open(fs, 'rb') as f:
            f.seek(start)
            data = f.read()
        if n == 0 and CUT < size:
            # First request: claim the whole file, send CUT bytes, drop.
            self.send_response(200)
            self.send_header('Content-Length', str(size))
            self.send_header('Accept-Ranges', 'bytes')
            self.end_headers()
            self.wfile.write(data[:CUT]); self.wfile.flush()
            self.connection.close()
            return
        if start > 0:
            self.send_response(206)
            self.send_header('Content-Range', f'bytes {start}-{size-1}/{size}')
        else:
            self.send_response(200)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Accept-Ranges', 'bytes')
        self.end_headers()
        self.wfile.write(data)

socketserver.TCPServer.allow_reuse_address = True
with socketserver.ThreadingTCPServer(('127.0.0.1', PORT), H) as s:
    s.serve_forever()
