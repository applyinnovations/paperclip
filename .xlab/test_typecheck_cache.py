"""Tests for .xlab/typecheck_cache.sh and its Tekton/dev.sh/ci.sh wiring (APP-4905).

    python3 -m unittest .xlab/test_typecheck_cache.py
"""

from __future__ import annotations

import functools
import http.server
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest

HERE = pathlib.Path(__file__).resolve().parent
REPO_ROOT = HERE.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import gitfixture  # noqa: E402
from xlab_test_git import real_git  # noqa: E402

REAL_GIT = real_git()
TYPECHECK_CACHE_SH = HERE / "typecheck_cache.sh"
DEV_SH = HERE / "dev.sh"
CI_SH = HERE / "ci.sh"
DEVSHELL_PIPELINE = REPO_ROOT / ".tekton" / "devshell-cache.yaml"

STORE_PATH_RE = re.compile(r"^/nix/store/[0-9a-df-np-sv-z]{32}-paperclip-typecheck-cache-v1-[0-9a-f]{12}$")


def _git(repo: pathlib.Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        [REAL_GIT, *args],
        cwd=repo,
        check=check,
        capture_output=True,
        text=True,
        env=gitfixture.git_env(os.environ),
    )


def _seed_fake_server_cache(repo: pathlib.Path, marker: str = "seeded-v1") -> pathlib.Path:
    cache_dir = repo / "server" / "node_modules" / ".cache" / "paperclip-typecheck"
    (cache_dir / "dts" / "services").mkdir(parents=True, exist_ok=True)
    (cache_dir / "package.json").write_text('{"type":"module"}\n', encoding="utf-8")
    (cache_dir / "layer-map.json").write_text(
        json.dumps({"src/app.ts": "cycle", "marker": marker}, indent=2) + "\n",
        encoding="utf-8",
    )
    (cache_dir / "below.tsbuildinfo").write_text(
        json.dumps({"version": "7.0.2", "marker": marker}) + "\n",
        encoding="utf-8",
    )
    (cache_dir / "dts" / "services" / "a.d.ts").write_text(
        f"export declare const marker: '{marker}';\n",
        encoding="utf-8",
    )
    return cache_dir


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002
        pass


class TypecheckCacheUnitTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = pathlib.Path(self.tmp.name)
        self.repo = self.base / "repo"
        self.repo.mkdir()
        _git(self.repo, "init", "-b", "xlab")
        _git(self.repo, "config", "user.email", "tc-cache@example.com")
        _git(self.repo, "config", "user.name", "TC Cache")

        (self.repo / "README.md").write_text("c0\n", encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "c0")
        self.sha0 = _git(self.repo, "rev-parse", "HEAD").stdout.strip()

        (self.repo / "README.md").write_text("c1\n", encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "c1")
        self.sha1 = _git(self.repo, "rev-parse", "HEAD").stdout.strip()

        (self.repo / "README.md").write_text("c2\n", encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "c2")
        self.sha2 = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        _git(self.repo, "update-ref", "refs/remotes/origin/xlab", "HEAD")

        self.local_cache = self.base / "local-cache"
        self.default_nix_store = self.base / "default-nix-store"
        self.default_nix_store.mkdir()

    def _run(self, *args: str, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
        env = gitfixture.git_env(os.environ)
        env["XLAB_TYPECHECK_CACHE_ROOT"] = str(self.repo)
        env["XLAB_TYPECHECK_CACHE_DIR"] = str(self.local_cache)
        env["XLAB_TYPECHECK_NIX_STORE"] = str(self.default_nix_store)
        # Disable real cluster niks3 by default in hermetic unit tests.
        env["XLAB_TYPECHECK_CACHE_SUBSTITUTERS"] = ""
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [str(TYPECHECK_CACHE_SH), *args],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env=env,
        )

    def test_out_path_is_deterministic_and_valid_nix_store_path(self):
        p0_a = self._run("out-path", self.sha0)
        p0_b = self._run("out-path", self.sha0)
        p1 = self._run("out-path", self.sha1)
        self.assertEqual(p0_a.returncode, 0, p0_a.stderr)
        self.assertEqual(p0_a.stdout, p0_b.stdout)
        self.assertRegex(p0_a.stdout.strip(), STORE_PATH_RE)
        self.assertTrue(p0_a.stdout.strip().endswith(self.sha0[:12]))
        self.assertNotEqual(p0_a.stdout.strip(), p1.stdout.strip())

    def test_local_save_and_restore_round_trip_and_warm_skip(self):
        cache_dir = _seed_fake_server_cache(self.repo, marker="from-sha2")
        status_file = self.base / "restore-status.txt"

        save_res = self._run("save", "--base", self.sha2)
        self.assertEqual(save_res.returncode, 0, save_res.stderr)
        self.assertTrue((self.local_cache / f"v1-{self.sha2}.tar.zst").is_file())

        # Already warm in checkout: restore skips without overwriting.
        (cache_dir / "local-only.txt").write_text("keep-me\n", encoding="utf-8")
        warm_res = self._run(
            "restore",
            "--fallback-ok",
            "--base",
            self.sha2,
            extra_env={"XLAB_TYPECHECK_RESTORE_STATUS_FILE": str(status_file)},
        )
        self.assertEqual(warm_res.returncode, 0, warm_res.stderr)
        self.assertEqual(status_file.read_text(encoding="utf-8").strip(), "warm")
        self.assertTrue((cache_dir / "local-only.txt").is_file())

        # Remove checkout cache (simulating fresh worktree) and restore.
        shutil.rmtree(cache_dir)
        restore_res = self._run(
            "restore",
            "--fallback-ok",
            "--base",
            self.sha2,
            extra_env={"XLAB_TYPECHECK_RESTORE_STATUS_FILE": str(status_file)},
        )
        self.assertEqual(restore_res.returncode, 0, restore_res.stderr)
        self.assertEqual(status_file.read_text(encoding="utf-8").strip(), "exact")
        self.assertTrue((cache_dir / "layer-map.json").is_file())
        self.assertIn("from-sha2", (cache_dir / "dts" / "services" / "a.d.ts").read_text(encoding="utf-8"))
        # Restored files must be writable so tsc can update .tsbuildinfo in place.
        self.assertTrue(os.access(cache_dir / "below.tsbuildinfo", os.W_OK))

    def test_restore_walks_first_parent_ancestors_on_exact_miss(self):
        cache_dir = _seed_fake_server_cache(self.repo, marker="from-sha0")
        self.assertEqual(self._run("save", "--base", self.sha0).returncode, 0)
        shutil.rmtree(cache_dir)

        status_file = self.base / "ancestor-status.txt"
        res = self._run(
            "restore",
            "--fallback-ok",
            "--base",
            self.sha2,
            extra_env={"XLAB_TYPECHECK_RESTORE_STATUS_FILE": str(status_file)},
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(status_file.read_text(encoding="utf-8").strip(), "ancestor-2")
        self.assertIn("from-sha0", (cache_dir / "below.tsbuildinfo").read_text(encoding="utf-8"))

    def test_restore_disabled_and_corrupt_archive_fallback_cleanly(self):
        status_file = self.base / "status.txt"
        disabled = self._run(
            "restore",
            "--fallback-ok",
            "--base",
            self.sha2,
            extra_env={
                "XLAB_TYPECHECK_CACHE": "0",
                "XLAB_TYPECHECK_RESTORE_STATUS_FILE": str(status_file),
            },
        )
        self.assertEqual(disabled.returncode, 0, disabled.stderr)
        self.assertEqual(status_file.read_text(encoding="utf-8").strip(), "disabled")

        # Corrupt archive in local cache: fallback-ok exits 0 and leaves no partial cache dir.
        self.local_cache.mkdir(parents=True, exist_ok=True)
        (self.local_cache / f"v1-{self.sha2}.tar.zst").write_bytes(b"not-a-valid-zstd-archive")
        corrupt = self._run(
            "restore",
            "--fallback-ok",
            "--base",
            self.sha2,
            extra_env={"XLAB_TYPECHECK_RESTORE_STATUS_FILE": str(status_file)},
        )
        self.assertEqual(corrupt.returncode, 0, corrupt.stderr)
        self.assertEqual(status_file.read_text(encoding="utf-8").strip(), "miss")
        cache_parent = self.repo / "server" / "node_modules" / ".cache"
        self.assertFalse((cache_parent / "paperclip-typecheck").exists())
        leftover_staging = list(cache_parent.glob(".paperclip-typecheck-restore.*")) if cache_parent.exists() else []
        self.assertEqual(leftover_staging, [])

    def test_save_prunes_oldest_local_archives_beyond_max(self):
        _seed_fake_server_cache(self.repo, marker="prune-test")
        for idx, sha in enumerate((self.sha0, self.sha1, self.sha2)):
            res = self._run(
                "save",
                "--base",
                sha,
                extra_env={"XLAB_TYPECHECK_CACHE_LOCAL_MAX": "2"},
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            archive = self.local_cache / f"v1-{sha}.tar.zst"
            # Set explicit ascending mtimes so pruning order is deterministic.
            ts = 1_700_000_000 + idx * 10
            os.utime(archive, (ts, ts))
        # Re-run save on sha2? Already exists; force another save on a 4th commit.
        (self.repo / "README.md").write_text("c3\n", encoding="utf-8")
        _git(self.repo, "add", ".")
        _git(self.repo, "commit", "-m", "c3")
        sha3 = _git(self.repo, "rev-parse", "HEAD").stdout.strip()
        res = self._run("save", "--base", sha3, extra_env={"XLAB_TYPECHECK_CACHE_LOCAL_MAX": "2"})
        self.assertEqual(res.returncode, 0, res.stderr)
        kept = sorted(p.name for p in self.local_cache.glob("v1-*.tar.zst"))
        self.assertEqual(len(kept), 2)
        self.assertIn(f"v1-{sha3}.tar.zst", kept)
        self.assertNotIn(f"v1-{self.sha0}.tar.zst", kept)

    def test_build_ci_non_fatal_by_default_and_strict_fails_on_missing_cache(self):
        res_non_fatal = self._run("build-ci", "--skip-install", "--skip-typecheck")
        self.assertEqual(res_non_fatal.returncode, 0, res_non_fatal.stderr)
        self.assertIn("WARNING:", res_non_fatal.stderr)

        res_strict = self._run("build-ci", "--strict", "--skip-install", "--skip-typecheck")
        self.assertNotEqual(res_strict.returncode, 0)

    def test_unreachable_http_substituter_falls_back_cleanly(self):
        status_file = self.base / "unreachable-status.txt"
        res = self._run(
            "restore",
            "--fallback-ok",
            "--base",
            self.sha2,
            extra_env={
                "XLAB_TYPECHECK_CACHE_SUBSTITUTERS": "http://127.0.0.1:1",
                "XLAB_TYPECHECK_RESTORE_STATUS_FILE": str(status_file),
            },
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(status_file.read_text(encoding="utf-8").strip(), "miss")

    @unittest.skipUnless(
        shutil.which("nix-store") and shutil.which("nix"),
        "nix and nix-store required for signed binary-cache round-trip test",
    )
    def test_nix_store_publish_sign_and_http_substituter_restore_round_trip(self):
        """End-to-end: build-ci -> nix store sign -> HTTP binary cache -> client restore."""
        builder_store = self.base / "builder-store"
        client_store = self.base / "client-store"
        binary_cache = self.base / "binary-cache"
        builder_store.mkdir()
        client_store.mkdir()

        # Publish cache for sha1 (ancestor-1 of sha2) into builder's local Nix store.
        _git(self.repo, "checkout", "--quiet", self.sha1)
        cache_dir = _seed_fake_server_cache(self.repo, marker="from-signed-http-niks3")
        build_res = self._run(
            "build-ci",
            "--strict",
            "--skip-install",
            "--skip-typecheck",
            extra_env={"XLAB_TYPECHECK_NIX_STORE": str(builder_store)},
        )
        self.assertEqual(build_res.returncode, 0, build_res.stderr)

        sp = self._run("out-path", self.sha1).stdout.strip()
        self.assertRegex(sp, STORE_PATH_RE)

        # Verify NAR hash/size integrity and export-cache visibility (nix path-info --all --sigs).
        subprocess.run(
            ["nix", "--store", str(builder_store), "store", "verify", "--no-trust", sp],
            check=True,
            capture_output=True,
        )
        path_info = subprocess.run(
            ["nix", "--store", str(builder_store), "path-info", "--all", "--sigs"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        self.assertIn(sp, path_info)
        self.assertNotIn("nix-cache.xlab-1:", path_info)

        # Sign and export to a local binary cache directory, then serve it over HTTP.
        sec_key = self.base / "sec.key"
        pub_key = self.base / "pub.key"
        subprocess.run(
            ["nix-store", "--generate-binary-cache-key", "test-xlab-1", str(sec_key), str(pub_key)],
            check=True,
        )
        pub_text = pub_key.read_text(encoding="utf-8").strip()
        subprocess.run(
            ["nix", "--store", str(builder_store), "store", "sign", "--key-file", str(sec_key), sp],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["nix", "--store", str(builder_store), "copy", "--to", f"file://{binary_cache}", sp],
            check=True,
            capture_output=True,
        )

        # Switch back to sha2, wipe checkout cache, serve binary_cache over localhost HTTP.
        _git(self.repo, "checkout", "--quiet", "xlab")
        shutil.rmtree(cache_dir)

        handler = functools.partial(_QuietHandler, directory=str(binary_cache))
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            status_file = self.base / "http-status.txt"
            restore_res = self._run(
                "restore",
                "--base",
                self.sha2,
                extra_env={
                    "XLAB_TYPECHECK_NIX_STORE": str(client_store),
                    "XLAB_TYPECHECK_CACHE_SUBSTITUTERS": f"http://127.0.0.1:{port}",
                    "XLAB_TYPECHECK_NIX_EXTRA_ARGS": f"--option require-sigs true --option trusted-public-keys {pub_text}",
                    "XLAB_TYPECHECK_RESTORE_STATUS_FILE": str(status_file),
                },
            )
            self.assertEqual(restore_res.returncode, 0, restore_res.stderr)
            self.assertEqual(status_file.read_text(encoding="utf-8").strip(), "ancestor-1")
            self.assertIn(
                "from-signed-http-niks3",
                (cache_dir / "dts" / "services" / "a.d.ts").read_text(encoding="utf-8"),
            )
        finally:
            server.shutdown()
            server.server_close()


class RepoTypecheckCacheContractTests(unittest.TestCase):
    def test_devshell_cache_pipeline_publishes_typecheck_cache_zero_pvc(self):
        text = DEVSHELL_PIPELINE.read_text(encoding="utf-8")
        self.assertIn(".xlab/typecheck_cache.sh build-ci", text)
        self.assertIn('DEPTH, value: "10"', text)
        self.assertIn('pipelinesascode.tekton.dev/cancel-in-progress: "true"', text)
        self.assertNotIn("volumeClaimTemplate", text)
        self.assertNotIn("local-nvme", text)
        self.assertNotIn("scratch-local", text)

    def test_dev_sh_and_ci_sh_wire_typecheck_cache(self):
        dev_text = DEV_SH.read_text(encoding="utf-8")
        self.assertIn("XLAB_TYPECHECK_CACHE", dev_text)
        self.assertIn("typecheck_cache.sh", dev_text)

        ci_text = CI_SH.read_text(encoding="utf-8")
        self.assertIn(".xlab/typecheck_cache.sh restore --fallback-ok", ci_text)
        self.assertIn('XLAB_TYPECHECK_CACHE_LOCAL_SAVE=0', ci_text)


if __name__ == "__main__":
    unittest.main()
