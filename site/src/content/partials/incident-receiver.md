Use two terminals and a browser on a trusted Linux machine. Leave
loopback ports 9090 and 8082 free. Anyone who can connect locally can
read this disposable dashboard and send requests to the test receiver.

In the first terminal, run this Python 3 server. It accepts webhook
requests and simulates a website. Its first three GET requests return
HTTP 503. Every subsequent GET returns 200. Leave this terminal running
and let Vigilo make the requests.

```sh
python3 -u - <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer

class Site(BaseHTTPRequestHandler):
    failures_left = 3

    def do_GET(self):
        status = 503 if Site.failures_left else 200
        Site.failures_left = max(0, Site.failures_left - 1)
        self.send_response(status)
        self.end_headers()

    def do_POST(self):
        print("Test:", self.headers.get("X-Vigilo-Test", "false"))
        print("Event ID:", self.headers.get("X-Vigilo-Event-Id"))
        print(self.rfile.read(int(self.headers["Content-Length"])).decode())
        self.send_response(204)
        self.end_headers()

try:
    HTTPServer(("127.0.0.1", 9090), Site).serve_forever()
except KeyboardInterrupt:
    pass
PY
```

In the second terminal, use `vigilo` or run
`nix shell github:syedways/vigilo` on x86-64 Linux with flakes enabled.
Create a private temporary directory for the database and configuration.
Keep using this shell for the rest of the exercise.

```sh
trial=$(mktemp -d /tmp/vigilo-trial.XXXXXXXX)
cat > "${trial:?}/vigilo.toml" <<TOML
[server]
listen = "127.0.0.1:8082"
auth = "none"

[server.storage]
path = "$trial/vigilo.db"

[server.checks.homepage]
url = "http://127.0.0.1:9090/"
interval = "5s"

[server.notifications.team]
kind = "webhook"
method = "POST"
url = "http://127.0.0.1:9090/events"
checks = ["homepage"]
on = ["open", "recover"]
TOML
vigilo config check "$trial/vigilo.toml"
```

A valid configuration produces no output.
