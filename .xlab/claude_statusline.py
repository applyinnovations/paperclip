"""Render only the documented Claude Code subscription windows on local stdout."""

import json
import sys
import time
from datetime import datetime, timezone


MAX_BYTES = 256 * 1024
WINDOWS = (("five_hour", "5h"), ("seven_day", "7d"))


def unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON key")
    return result


def render(data, now):
    limits = data.get("rate_limits") if isinstance(data, dict) else None
    if not isinstance(limits, dict):
        return ""
    readings = []
    for name, label in WINDOWS:
        window = limits.get(name)
        if not isinstance(window, dict):
            continue
        used = window.get("used_percentage")
        reset = window.get("resets_at")
        fields = []
        # bool is a subclass of int. Only actual JSON numbers are readings.
        if type(used) in (int, float) and 0 <= used <= 100:
            fields.append(f"{used:.15g}% used")
        if reset is not None:
            if type(reset) is not int or not now < reset <= 253402300799:
                continue
            when = datetime.fromtimestamp(reset, timezone.utc)
            fields.append(f"resets {when:%Y-%m-%d %H:%M} UTC")
        if fields:
            readings.append(label + " " + ", ".join(fields))
    return " | ".join(readings)


def main():
    try:
        raw = sys.stdin.buffer.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            return
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
        line = render(data, time.time())
        if line:
            print(line)
    except (ValueError, OverflowError, RecursionError, OSError):
        # A malformed status event must never echo session data or a traceback.
        return


if __name__ == "__main__":
    main()
