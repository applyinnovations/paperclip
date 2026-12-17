"""Opt-in Claude Code owner reports. Install beside the local renderer (Linux/macOS)."""

import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import pwd
import queue
import runpy
import stat
import sys
import threading
import time
from uuid import UUID


MAX_TARGETS = 4
SEND_DEADLINE_SECONDS = 2.0
HOST = "paperclip.xlab.now"
ORIGIN = f"https://{HOST}"
RENDERER = runpy.run_path(str(Path(__file__).resolve().with_name("claude_statusline.py")))
MAX_BYTES = RENDERER["MAX_BYTES"]


def readings(data, now):
    limits = data.get("rate_limits") if isinstance(data, dict) else None
    result = {}
    if isinstance(limits, dict):
        for name, duration in (("five_hour", 18000), ("seven_day", 604800)):
            value = limits.get(name)
            if not isinstance(value, dict):
                continue
            used = value.get("used_percentage")
            if type(used) not in (float, int) or not 0 <= used <= 100:
                continue
            reading = {"used_percentage": used}
            if "resets_at" in value:
                reset = value["resets_at"]
                if type(reset) is not int or not now < reset <= now + duration + 60:
                    continue
                reading["resets_at"] = reset
            result[name] = reading
    return result


def private_file(directory, name, writable=False):
    flags = os.O_RDWR | os.O_CREAT if writable else os.O_RDONLY
    fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
    info = os.fstat(fd)
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or info.st_uid != os.geteuid() or info.st_mode & 0o077):
        os.close(fd)
        raise PermissionError()
    return os.fdopen(fd, "r+b" if writable else "rb")


def send(directory, path, body, timeout=1.5):
    # Only the local Board CLI key for this exact origin. Never consult Claude
    # files, environment credentials, project settings, redirects or proxies.
    if any(key in os.environ for key in ("SSLKEYLOGFILE", "SSL_CERT_FILE", "SSL_CERT_DIR")):
        raise PermissionError()
    with private_file(directory, "auth.json") as store:
        raw = store.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError()
    profile = json.loads(raw, object_pairs_hook=RENDERER["unique_fields"])
    entry = profile["credentials"][ORIGIN]
    token = entry["token"]
    if (profile["version"] != 1 or entry["apiBase"] != ORIGIN or not isinstance(token, str)
            or not token or not token.isascii() or not token.isprintable() or " " in token):
        raise ValueError()
    connection = http.client.HTTPSConnection(HOST, timeout=timeout)
    try:
        connection.request("POST", path, body=json.dumps(body, allow_nan=False), headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + token,
        })
        if connection.getresponse().status != 204:
            raise OSError()
    finally:
        connection.close()


def bindings(values):
    # Validate the entire explicit list before any file or network access.
    if not 3 <= len(values) <= MAX_TARGETS * 3 or len(values) % 3:
        raise ValueError()
    ids = [UUID(value) for value in values]
    if any(str(uid) != raw.lower() or uid.version not in range(1, 9) for raw, uid in zip(values, ids)):
        raise ValueError()
    if len(set(ids[1::3])) != len(ids) // 3 or len(set(ids[2::3])) != len(ids) // 3:
        raise ValueError()
    return [tuple(map(str, ids[i:i + 3])) for i in range(0, len(ids), 3)]


def publish(binding, windows, now, sdk_mode=None):
    company, connection, grant = binding
    path = f"/api/companies/{company}/ai-connections/{connection}/claude-status-line"
    root = Path(pwd.getpwuid(os.geteuid()).pw_dir) / ".paperclip"
    directory = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise PermissionError()
        # Rendering may run many times per response. A private cache stores a
        # fingerprint and time only. Suppress duplicate redraws for five minutes.
        body = {"grantId": grant, "observedAt": now, **windows}
        if sdk_mode == "--sdk-read":
            body["source"] = "claude_sdk_usage"
        # Independent SDK observations can confirm unchanged values. Keep their
        # replay key separate so they do not evict status-line redraw keys.
        digest = hashlib.sha256(json.dumps([path, body] if sdk_mode else [path, grant, windows]).encode()).hexdigest()
        target = hashlib.sha256("/".join(binding).encode()).hexdigest()
        kind = "usage" if sdk_mode else "statusline"
        with private_file(directory, f"claude-{kind}-{target}.cache", writable=True) as cache:
            fcntl.flock(cache.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            previous = cache.read(128).split()
            if (len(previous) == 2 and previous[0] == digest.encode()
                    and previous[1].isdigit() and 0 <= now - int(previous[1]) < 300):
                return
            send(directory, path, body, timeout=10.0 if sdk_mode else 1.5)
            cache.seek(0)
            cache.write(f"{digest} {now}\n".encode())
            cache.truncate()
    finally:
        os.close(directory)


def publish_all(targets, windows, now, sdk_mode=None):
    # One short-lived CLI invocation, one wall-clock budget including DNS.
    # Daemon workers cannot hold the status line open during interpreter exit.
    results = queue.Queue()

    def worker(target):
        try:
            publish(target, windows, now, sdk_mode)
        except Exception:
            results.put(False)
        else:
            results.put(True)

    deadline = time.monotonic() + (12.0 if sdk_mode else SEND_DEADLINE_SECONDS)
    for target in targets:
        threading.Thread(target=worker, args=(target,), daemon=True).start()
    successes = 0
    for _ in targets:
        try:
            successes += results.get(timeout=max(0, deadline - time.monotonic()))
        except queue.Empty:
            break
    return len(targets) - successes


def send_sdk_read(data, now):
    # Require a typed, fresh record. Do not re-stamp buffered or replayed input.
    if set(data) != {"source", "observedAt", "rate_limits"} or data["source"] != "claude_sdk_usage":
        raise ValueError()
    observed = data["observedAt"]
    if type(observed) is not int or not now - 60 <= observed <= now:
        raise ValueError()
    windows = readings(data, observed)
    if not windows or data["rate_limits"] != windows or any(
            item.get("resets_at", now + 1) <= now for item in windows.values()):
        raise ValueError()
    targets = bindings(sys.argv[2:])
    if publish_all(targets, windows, observed, sys.argv[1]):
        raise OSError()


def main():
    sdk_mode = sys.argv[1:2] in (["--sdk-read"], ["--sdk-legacy"])
    try:
        raw = sys.stdin.buffer.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError()
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=RENDERER["unique_fields"])
        now = int(time.time())
        if sdk_mode:
            send_sdk_read(data, now)
            return 0
        if isinstance(data, dict) and data.get("source") == "claude_sdk_usage":
            raise ValueError()
        line = RENDERER["render"](data, now)
        if not line:
            return
        windows = readings(data, now)
    except (ValueError, OverflowError, RecursionError, OSError, TypeError, KeyError):
        if sdk_mode:
            print("Claude owner report unavailable", file=sys.stderr)
            return 1
        return
    if windows:
        try:
            targets = bindings(sys.argv[1:])
            failed = publish_all(targets, windows, now)
            if failed:
                line += " | Paperclip report unavailable"
                if len(targets) > 1:
                    line += f" ({failed} of {len(targets)})"
        except Exception:
            # Never print exception details, credentials, input or responses.
            line += " | Paperclip report unavailable"
    print(line)


if __name__ == "__main__":
    sys.exit(main())
