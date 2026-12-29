"""Process-level helpers shared by every patch."""
from __future__ import annotations

import subprocess
import sys


def log(msg: str) -> None:
    print(f"[u-manager-companion] {msg}", file=sys.stderr)


def restart_api() -> None:
    # unraid-api keeps the installPlugin state in memory and marks it finished
    # only once the installer's output closes, so the restart must come later
    # and the helper must not inherit that output.
    try:
        subprocess.Popen(
            [
                "sh",
                "-c",
                "sleep 5; pkill -TERM -f 'node /usr/local/unraid-api'",
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        log("scheduled unraid-api restart in 5s")
    except Exception as e:  # pragma: no cover
        log(f"failed to schedule unraid-api restart: {e}")
