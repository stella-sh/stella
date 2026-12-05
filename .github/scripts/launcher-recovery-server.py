"""A stand-in for Stella's servers in the launcher recovery check.

POST /api/app-source/bootstrap answers with a local git repository as the published app
source, and GET /launcher/<file> serves a launcher update channel (VERSION, SHA256SUMS,
Stella.exe) from a folder. Everything else is 404.

usage: launcher-recovery-server.py <port> <published repo> <channel dir>
"""

import http.server
import json
import os
import sys
import time

port, published, channel = int(sys.argv[1]), sys.argv[2], sys.argv[3]


class Handler(http.server.BaseHTTPRequestHandler):
    def reply(self, status, body=b"", kind="application/octet-stream"):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        if self.path.split("?")[0] == "/api/app-source/bootstrap":
            expires = int(time.time() * 1000) + 3600 * 1000
            body = {"upstream": {"remote": published, "token": "recovery-check", "expiresAt": expires}}
            self.reply(200, json.dumps(body).encode(), "application/json")
        else:
            self.reply(404)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path.startswith("/launcher/"):
            name = os.path.basename(path[len("/launcher/"):])
            file = os.path.join(channel, name)
            if name and os.path.isfile(file):
                with open(file, "rb") as f:
                    self.reply(200, f.read())
                return
        self.reply(404)

    def log_message(self, format, *args):
        sys.stderr.write("server: " + (format % args) + "\n")
        sys.stderr.flush()


http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
