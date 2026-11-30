#!/usr/bin/env python3
"""Preview server for the Tab Sitter fixtures.

The grader (`eval/grade.mjs`) serves the fixtures itself, in-process, via
`createFixtureServer()` from `eval/fixtures.mjs`. This script exists only so a
human can open the same pages in a normal browser and look at them.

It deliberately does not re-implement the pages: duplicating ~300 lines of
HTML/WAV/WebM generation in Python would be the fastest way to make the
preview drift away from what is actually graded. Instead it boots the Node
implementation and forwards its output.

    python3 eval/fixtures.py            # ephemeral port
    python3 eval/fixtures.py --port 8000
"""
import argparse
import os
import shutil
import signal
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES_MJS = os.path.join(HERE, "fixtures.mjs")


def main() -> int:
    ap = argparse.ArgumentParser(description="Serve the Tab Sitter fixture pages for preview.")
    ap.add_argument("--port", type=int, default=0, help="port to listen on (0 = ephemeral)")
    args = ap.parse_args()

    if shutil.which("node") is None:
        print("error: `node` is not on PATH; this preview wraps eval/fixtures.mjs", file=sys.stderr)
        return 1
    if not os.path.exists(FIXTURES_MJS):
        print(f"error: missing {FIXTURES_MJS}", file=sys.stderr)
        return 1

    cmd = ["node", FIXTURES_MJS, "--serve", "--port", str(args.port)]
    print("starting fixture preview (Ctrl-C to stop)…", file=sys.stderr)
    proc = subprocess.Popen(cmd, cwd=os.path.dirname(HERE))

    def stop(_signum, _frame):
        proc.terminate()

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    try:
        return proc.wait()
    finally:
        if proc.poll() is None:
            proc.kill()


if __name__ == "__main__":
    sys.exit(main())
