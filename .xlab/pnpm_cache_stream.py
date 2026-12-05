#!/usr/bin/env python3
"""Parallel HTTP Range streaming restore of the niks3 pnpmDeps NAR (APP-3405).

Why this exists:
  Single-stream `nix-store --realise` downloads the 873 MiB compressed pnpmDeps
  NAR at 21-46 MiB/s (20-45s) and writes an 873 MiB copy into /nix/store before
  a second pass extracts it into /cache/pnpm-store. Because niks3 supports HTTP
  `Accept-Ranges: bytes`, fetching the NAR with parallel Range requests and
  pipelining directly into `zstd -d -T0 | tar -xf` overlaps download and
  extraction (~10-14s total) and avoids storing a duplicate 873 MiB archive in
  /nix/store.

Integrity guarantee:
  Every decompressed NAR byte is hashed with SHA-256 and verified against the
  pinned Fixed-Output Derivation `outputHash` from `.xlab/pnpm-deps.json` (and
  checked against the narinfo's `NarHash` before downloading). On any error or
  hash mismatch, the target directory is cleaned and a non-zero exit code lets
  `.xlab/pnpm_cache.sh` fall back to `nix-store --realise` or plain `pnpm install`.
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import hashlib
import os
import queue
import shutil
import struct
import subprocess
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

NIX_B32 = "0123456789abcdfghijklmnpqrsvwxyz"


def sri_sha256_to_bytes(sri: str) -> bytes:
    if not sri.startswith("sha256-"):
        raise ValueError(f"unsupported SRI hash (expected sha256-...): {sri!r}")
    raw = base64.b64decode(sri.split("-", 1)[1], validate=True)
    if len(raw) != 32:
        raise ValueError(f"invalid SHA-256 digest length: {len(raw)}")
    return raw


def sha256_to_nix32(digest: bytes) -> str:
    """Encode a 32-byte SHA-256 digest into Nix's 52-char base32 representation."""
    out = []
    for n in range(51, -1, -1):
        bit = n * 5
        i = bit // 8
        j = bit % 8
        c = (digest[i] >> j) & 0x1F
        if i + 1 < len(digest) and j > 3:
            c |= (digest[i + 1] << (8 - j)) & 0x1F
        out.append(NIX_B32[c & 0x1F])
    return "".join(out)


def parse_narinfo(text: str) -> dict[str, str]:
    info: dict[str, str] = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        key, val = line.split(":", 1)
        info[key.strip()] = val.strip()
    return info


def narinfo_hash_matches(nar_hash: str, expected_digest: bytes) -> bool:
    if not nar_hash:
        return False
    if nar_hash == f"sha256:{sha256_to_nix32(expected_digest)}":
        return True
    if nar_hash == f"sha256:{expected_digest.hex()}":
        return True
    if nar_hash == f"sha256-{base64.b64encode(expected_digest).decode('ascii')}":
        return True
    return False


class HashingReader:
    """Incremental reader over a binary stream that hashes every byte read."""

    def __init__(self, stream, hasher: hashlib._Hash) -> None:
        self._stream = stream
        self._hasher = hasher

    def read_exact(self, n: int) -> bytes:
        if n == 0:
            return b""
        buf = bytearray()
        while len(buf) < n:
            chunk = self._stream.read(n - len(buf))
            if not chunk:
                raise EOFError(f"unexpected EOF in NAR stream (wanted {n} bytes, got {len(buf)})")
            self._hasher.update(chunk)
            buf.extend(chunk)
        return bytes(buf)

    def read_u64(self) -> int:
        return struct.unpack("<Q", self.read_exact(8))[0]

    def read_str(self) -> bytes:
        length = self.read_u64()
        data = self.read_exact(length)
        pad = (-length) % 8
        if pad:
            padding = self.read_exact(pad)
            if any(padding):
                raise ValueError("non-zero NAR padding bytes")
        return data

    def expect_str(self, expected: bytes) -> None:
        got = self.read_str()
        if got != expected:
            raise ValueError(f"NAR parse error: expected {expected!r}, got {got!r}")

    def copy_exact(self, n: int, sink) -> None:
        remaining = n
        while remaining > 0:
            chunk = self._stream.read(min(remaining, 1024 * 1024))
            if not chunk:
                raise EOFError(f"unexpected EOF copying NAR file ({remaining} bytes remaining)")
            self._hasher.update(chunk)
            if sink is not None:
                sink.write(chunk)
            remaining -= len(chunk)
        pad = (-n) % 8
        if pad:
            padding = self.read_exact(pad)
            if any(padding):
                raise ValueError("non-zero NAR file padding bytes")

    def drain_eof(self) -> None:
        extra = self._stream.read(16)
        if extra:
            self._hasher.update(extra)
            raise ValueError(f"unexpected trailing data after NAR root ({len(extra)} bytes)")


def extract_archive_from_nar_stream(nar_stream, target_name: bytes, archive_sink, hasher: hashlib._Hash) -> bool:
    """Parse a Nix NAR stream, streaming `target_name` into `archive_sink`."""
    reader = HashingReader(nar_stream, hasher)
    reader.expect_str(b"nix-archive-1")
    found = False

    def parse_node(cur_name: bytes | None) -> None:
        nonlocal found
        reader.expect_str(b"(")
        reader.expect_str(b"type")
        node_type = reader.read_str()
        if node_type == b"regular":
            tok = reader.read_str()
            if tok == b"executable":
                reader.expect_str(b"")
                tok = reader.read_str()
            if tok != b"contents":
                raise ValueError(f"expected 'contents' in regular NAR node, got {tok!r}")
            size = reader.read_u64()
            if cur_name == target_name and not found:
                found = True
                reader.copy_exact(size, archive_sink)
            else:
                reader.copy_exact(size, None)
            reader.expect_str(b")")
        elif node_type == b"symlink":
            reader.expect_str(b"target")
            reader.read_str()
            reader.expect_str(b")")
        elif node_type == b"directory":
            while True:
                tok = reader.read_str()
                if tok == b")":
                    break
                if tok != b"entry":
                    raise ValueError(f"expected 'entry' or ')' in NAR directory, got {tok!r}")
                reader.expect_str(b"(")
                reader.expect_str(b"name")
                name = reader.read_str()
                reader.expect_str(b"node")
                parse_node(name)
                reader.expect_str(b")")
        else:
            raise ValueError(f"unsupported NAR node type: {node_type!r}")

    parse_node(None)
    reader.drain_eof()
    return found


def stream_parallel_ranges(url: str, total_size: int, dest_pipe, workers: int, chunk_size: int, timeout: float) -> None:
    """Fetch `url` in parallel Range chunks and write them in order to `dest_pipe`.

    Strict bounded-memory contract:
      - Parallel workers require HTTP 206 Partial Content and exact
        `Content-Range: bytes <start>-<end>/<total_size>` before reading any
        response body bytes.
      - Body reads are strictly capped at `expected_len + 1` bytes (1-byte
        overrun sentinel) in <=256 KiB increments so a misbehaving server or
        proxy returning 200 or an oversized 206 cannot exhaust sandbox RAM.
      - On the first failure, `cancel_event` stops further requests and aborts
        in-flight chunk reads immediately.
    """
    num_chunks = (total_size + chunk_size - 1) // chunk_size
    if num_chunks <= 1 or workers <= 1:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            if resp.status != 200:
                raise RuntimeError(f"unexpected HTTP status {resp.status} for single-stream fetch")
            remaining = total_size
            while remaining > 0:
                buf = resp.read(min(1024 * 1024, remaining))
                if not buf:
                    raise RuntimeError(f"short single-stream read ({remaining} bytes remaining)")
                dest_pipe.write(buf)
                remaining -= len(buf)
            if resp.read(1):
                raise RuntimeError("oversized single-stream response beyond Content-Length")
        return

    # Bounded window of at most `workers + 2` chunks in flight so memory stays
    # bounded (~192-256 MiB) while keeping every HTTP worker saturated.
    max_in_flight = workers + 2
    slot_sem = threading.Semaphore(max_in_flight)
    cancel_event = threading.Event()
    ready: dict[int, bytes] = {}
    ready_cond = threading.Condition()
    err_box: list[BaseException] = []

    def record_error(exc: BaseException) -> None:
        cancel_event.set()
        with ready_cond:
            err_box.append(exc)
            ready_cond.notify_all()

    def fetch_chunk(idx: int) -> None:
        if cancel_event.is_set():
            slot_sem.release()
            return
        start = idx * chunk_size
        end = min(total_size - 1, start + chunk_size - 1)
        expected_len = end - start + 1
        expected_range = f"bytes {start}-{end}/{total_size}"
        try:
            req = urllib.request.Request(url, headers={"Range": f"bytes={start}-{end}"})
            with urllib.request.urlopen(req, timeout=max(timeout, 30.0)) as resp:
                # Reject non-206 (including 200 full-body responses) BEFORE reading any body bytes.
                if resp.status != 206:
                    raise RuntimeError(f"expected HTTP 206 for Range chunk {idx}, got {resp.status}")
                content_range = (resp.headers.get("Content-Range") or "").strip()
                if content_range != expected_range:
                    raise RuntimeError(
                        f"Content-Range mismatch for chunk {idx}: got {content_range!r}, expected {expected_range!r}"
                    )
                cl_hdr = resp.headers.get("Content-Length")
                if cl_hdr is not None and cl_hdr.strip().isdigit() and int(cl_hdr.strip()) != expected_len:
                    raise RuntimeError(
                        f"Content-Length mismatch for chunk {idx}: got {cl_hdr.strip()}, expected {expected_len}"
                    )

                # Read strictly bounded to expected_len + 1 (1-byte overrun sentinel).
                limit = expected_len + 1
                buf = bytearray()
                while len(buf) < limit:
                    if cancel_event.is_set():
                        slot_sem.release()
                        return
                    piece = resp.read(min(262144, limit - len(buf)))
                    if not piece:
                        break
                    buf.extend(piece)
                if len(buf) != expected_len:
                    raise RuntimeError(
                        f"Range body length mismatch for chunk {idx}: got {len(buf)}, expected {expected_len}"
                    )
            if cancel_event.is_set():
                slot_sem.release()
                return
            with ready_cond:
                ready[idx] = bytes(buf)
                ready_cond.notify_all()
        except BaseException as exc:  # noqa: BLE001
            record_error(exc)
            slot_sem.release()

    def producer() -> None:
        ex = concurrent.futures.ThreadPoolExecutor(max_workers=workers)
        try:
            for idx in range(num_chunks):
                slot_sem.acquire()
                if cancel_event.is_set():
                    slot_sem.release()
                    break
                ex.submit(fetch_chunk, idx)
        finally:
            ex.shutdown(wait=not cancel_event.is_set(), cancel_futures=cancel_event.is_set())

    prod_thread = threading.Thread(target=producer, daemon=True)
    prod_thread.start()

    try:
        for next_idx in range(num_chunks):
            with ready_cond:
                while next_idx not in ready and not err_box:
                    ready_cond.wait(timeout=0.5)
                if err_box:
                    raise err_box[0]
                chunk = ready.pop(next_idx)
            slot_sem.release()
            dest_pipe.write(chunk)
    except BaseException:
        cancel_event.set()
        # Release slots so producer cannot block on slot_sem while exiting.
        for _ in range(max_in_flight):
            slot_sem.release()
        raise
    finally:
        prod_thread.join(timeout=5.0)


def cleanup_dest(dest: Path, existed: bool) -> None:
    if not dest.exists():
        return
    subprocess.run(["chmod", "-R", "u+w", str(dest)], stderr=subprocess.DEVNULL, check=False)
    if existed:
        for child in list(dest.iterdir()):
            if child.is_dir() and not child.is_symlink():
                shutil.rmtree(child, ignore_errors=True)
            else:
                try:
                    child.unlink()
                except OSError:
                    pass
    else:
        shutil.rmtree(dest, ignore_errors=True)


def restore_from_substituter(
    substituter: str,
    store_hash: str,
    expected_digest: bytes,
    dest: Path,
    workers: int,
    chunk_size: int,
    timeout: float,
) -> bool:
    base = substituter.rstrip("/")
    narinfo_url = f"{base}/{store_hash}.narinfo"
    try:
        with urllib.request.urlopen(narinfo_url, timeout=timeout) as resp:
            if resp.status != 200:
                return False
            narinfo = parse_narinfo(resp.read().decode("utf-8", errors="replace"))
    except (urllib.error.URLError, TimeoutError, OSError):
        return False

    rel_url = narinfo.get("URL", "")
    compression = narinfo.get("Compression", "none").lower()
    nar_hash = narinfo.get("NarHash", "")
    if not rel_url or compression not in ("zstd", "none"):
        return False
    if not narinfo_hash_matches(nar_hash, expected_digest):
        sys.stderr.write(f"::: pnpm-cache: narinfo NarHash mismatch at {narinfo_url}; skipping\n")
        return False

    nar_url = urllib.parse.urljoin(base + "/", rel_url)

    # Probe Content-Length + Accept-Ranges via HEAD.
    total_size = 0
    supports_ranges = False
    try:
        head_req = urllib.request.Request(nar_url, method="HEAD")
        with urllib.request.urlopen(head_req, timeout=timeout) as head_resp:
            if head_resp.status != 200:
                return False
            cl = head_resp.headers.get("Content-Length")
            if cl and cl.isdigit():
                total_size = int(cl)
            supports_ranges = "bytes" in (head_resp.headers.get("Accept-Ranges") or "").lower()
    except (urllib.error.URLError, TimeoutError, OSError):
        return False

    if total_size <= 0:
        return False

    existed = dest.exists()
    dest.mkdir(parents=True, exist_ok=True)

    outer_zstd = None
    inner_zstd = None
    tar_proc = None
    feed_errors: list[BaseException] = []

    try:
        # Inner extraction pipeline: zstd -d -T0 | tar -xf - -C dest
        inner_zstd = subprocess.Popen(
            ["zstd", "-d", "-T0", "-q", "--stdout"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        tar_proc = subprocess.Popen(
            ["tar", "-xf", "-", "-C", str(dest)],
            stdin=inner_zstd.stdout,
            stderr=subprocess.PIPE,
        )
        assert inner_zstd.stdout is not None
        inner_zstd.stdout.close()

        effective_workers = workers if supports_ranges else 1

        if compression == "zstd":
            outer_zstd = subprocess.Popen(
                ["zstd", "-d", "-T0", "-q", "--stdout"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            nar_stream = outer_zstd.stdout
            feed_pipe = outer_zstd.stdin
        else:
            r_fd, w_fd = os.pipe()
            nar_stream = os.fdopen(r_fd, "rb", buffering=1024 * 1024)
            feed_pipe = os.fdopen(w_fd, "wb", buffering=1024 * 1024)

        def feeder() -> None:
            try:
                assert feed_pipe is not None
                stream_parallel_ranges(nar_url, total_size, feed_pipe, effective_workers, chunk_size, timeout)
            except BaseException as exc:  # noqa: BLE001
                feed_errors.append(exc)
            finally:
                try:
                    if feed_pipe is not None:
                        feed_pipe.close()
                except OSError:
                    pass

        feed_thread = threading.Thread(target=feeder, daemon=True)
        feed_thread.start()

        hasher = hashlib.sha256()
        found = False
        try:
            assert inner_zstd.stdin is not None
            found = extract_archive_from_nar_stream(nar_stream, b"pnpm-store.tar.zst", inner_zstd.stdin, hasher)
        finally:
            try:
                inner_zstd.stdin.close()
            except OSError:
                pass
            if compression != "zstd":
                try:
                    nar_stream.close()
                except OSError:
                    pass

        feed_thread.join()

        outer_rc = outer_zstd.wait() if outer_zstd is not None else 0
        inner_rc = inner_zstd.wait()
        tar_rc = tar_proc.wait()

        if feed_errors:
            raise feed_errors[0]
        if outer_rc != 0 or inner_rc != 0 or tar_rc != 0:
            raise RuntimeError(f"stream extract failed (outer_zstd={outer_rc}, inner_zstd={inner_rc}, tar={tar_rc})")
        if not found:
            raise RuntimeError("pnpm-store.tar.zst not found inside NAR")
        if hasher.digest() != expected_digest:
            raise RuntimeError(
                f"NAR SHA-256 mismatch (got {hasher.hexdigest()}, expected {expected_digest.hex()})"
            )

        chmod_res = subprocess.run(["chmod", "-R", "u+w", str(dest)], check=False)
        if chmod_res.returncode != 0:
            raise RuntimeError(f"chmod -R u+w failed (exit {chmod_res.returncode})")
        return True
    except BaseException as exc:  # noqa: BLE001
        for proc in (outer_zstd, inner_zstd, tar_proc):
            if proc is not None and proc.poll() is None:
                proc.kill()
                proc.wait()
        cleanup_dest(dest, existed)
        root_exc = feed_errors[0] if feed_errors else exc
        sys.stderr.write(f"::: pnpm-cache: stream restore from {base} failed ({root_exc}); trying fallback\n")
        return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Parallel Range streaming restore for pnpmDeps NAR.")
    parser.add_argument("--store-path", required=True, help="Expected /nix/store/<hash>-paperclip-pnpm-deps path")
    parser.add_argument("--output-hash", required=True, help="Expected SRI sha256-... FOD outputHash")
    parser.add_argument("--dest", required=True, help="Destination pnpm store directory")
    parser.add_argument("--substituters", required=True, help="Space-separated Nix substituter URLs")
    parser.add_argument("--workers", type=int, default=12, help="Parallel Range worker count (default: 12)")
    parser.add_argument("--chunk-mib", type=int, default=16, help="Range chunk size in MiB (default: 16)")
    parser.add_argument("--timeout", type=float, default=5.0, help="HTTP connect/metadata timeout in seconds")
    args = parser.parse_args(argv)

    base_name = Path(args.store_path).name
    if "-" not in base_name or len(base_name.split("-", 1)[0]) != 32:
        sys.stderr.write(f"::: pnpm-cache: invalid store path for stream restore: {args.store_path}\n")
        return 2
    store_hash = base_name.split("-", 1)[0]

    try:
        expected_digest = sri_sha256_to_bytes(args.output_hash)
    except ValueError as exc:
        sys.stderr.write(f"::: pnpm-cache: {exc}\n")
        return 2

    dest = Path(args.dest)
    chunk_size = max(1, args.chunk_mib) * 1024 * 1024
    substituters = [s for s in args.substituters.split() if s.startswith(("http://", "https://"))]
    if not substituters:
        return 1

    for sub in substituters:
        if restore_from_substituter(sub, store_hash, expected_digest, dest, args.workers, chunk_size, args.timeout):
            print(f"{sub.rstrip('/')}/{store_hash}")
            return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
