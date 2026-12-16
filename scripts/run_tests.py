"""Run the site's tests in headless Chrome, as the deploy does before it publishes.

    python3 scripts/run_tests.py

Serves `site/` on a free local port, opens its test page in Chrome with
`?report`, and waits for the page to post what came of each test back to
this server: prints them, and exits with 1 unless all passed, or if no
answer comes within `TIMEOUT` seconds (a module that fails to load says
nothing). Needs Chrome or Chromium, as `CHROME` names it or on the path.
"""

import functools
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
TIMEOUT = 600  # seconds; the tests take one or two
BROWSERS = [
    "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
]

report = {}
reported = threading.Event()


class Handler(http.server.SimpleHTTPRequestHandler):
    """Serves the site, and takes the test page's report at /tests/report."""

    def do_POST(self):
        if self.path.split("?")[0] != "/tests/report":
            self.send_error(404)
            return
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        report.update(json.loads(body or "{}"))
        self.send_response(204)
        self.end_headers()
        reported.set()

    def log_message(self, *args):
        pass  # (quiet: the report is what matters)


def chrome():
    for name in [os.environ.get("CHROME"), *BROWSERS]:
        if name and (shutil.which(name) or Path(name).exists()):
            return shutil.which(name) or name
    sys.exit("No Chrome or Chromium found: set CHROME to one.")


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(SITE)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/tests/?report"
    with tempfile.TemporaryDirectory() as profile:
        browser = subprocess.Popen(
            [chrome(), "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run",
             f"--user-data-dir={profile}", url],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            answered = reported.wait(TIMEOUT)
        finally:
            browser.terminate()
            browser.wait(10)
            server.shutdown()
    if not answered:
        sys.exit(f"The test page said nothing within {TIMEOUT} s: did a module fail to load?")
    for line in report.get("results", []):
        print(line)
    print(report.get("total", ""))
    sys.exit(0 if report.get("title") == "PASSED" else 1)


if __name__ == "__main__":
    main()
