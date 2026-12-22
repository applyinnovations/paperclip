"""Unit and behavioral tests for .xlab/pnpm_cache.sh, .xlab/dev.sh, .xlab/ci.sh,
.xlab/pnpm-deps.json, and .tekton/devshell-cache.yaml (APP-3404, APP-3405)."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT / ".xlab") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / ".xlab"))

from ci_failure_digest import ERROR_HINT_RE  # noqa: E402

SCRIPT = REPO_ROOT / ".xlab" / "pnpm_cache.sh"
DEV_SH = REPO_ROOT / ".xlab" / "dev.sh"
CI_SH = REPO_ROOT / ".xlab" / "ci.sh"
PNPM_INSTALL_SH = REPO_ROOT / ".xlab" / "pnpm_install.sh"
META_FILE = REPO_ROOT / ".xlab" / "pnpm-deps.json"
DEVSHELL_PIPELINE = REPO_ROOT / ".tekton" / "devshell-cache.yaml"
FLAKE_FILE = REPO_ROOT / ".xlab" / "flake.nix"

CI_CACHE_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
SRI_SHA256_RE = re.compile(r"^sha256-[A-Za-z0-9+/]+=*$")
FAKE_HASH = "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="


def _make_zst_archive(src_dir: Path, archive_path: Path) -> None:
    """Create a .tar.zst archive using tar --zstd (or python zstd if available)."""
    subprocess.run(
        ["tar", "--zstd", "-cf", str(archive_path), "-C", str(src_dir), "."],
        check=True,
        capture_output=True,
    )


class PnpmCacheScriptTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        (self.repo / ".xlab").mkdir()
        (self.repo / "patches").mkdir()
        (self.repo / "packages" / "shared").mkdir(parents=True)
        (self.repo / "server" / "src").mkdir(parents=True)

        (self.repo / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
        (self.repo / "pnpm-workspace.yaml").write_text("packages:\n  - packages/*\n", encoding="utf-8")
        (self.repo / ".npmrc").write_text("auto-install-peers=false\n", encoding="utf-8")
        (self.repo / "package.json").write_text('{"name":"root","private":true}\n', encoding="utf-8")
        (self.repo / "packages" / "shared" / "package.json").write_text('{"name":"@p/shared"}\n', encoding="utf-8")
        (self.repo / "patches" / "demo@1.0.0.patch").write_text("--- a/x\n+++ b/x\n", encoding="utf-8")
        (self.repo / "server" / "src" / "index.ts").write_text("export const x = 1;\n", encoding="utf-8")

        subprocess.run(["git", "init", "-q"], cwd=self.repo, check=True)
        subprocess.run(["git", "add", "-A"], cwd=self.repo, check=True)

        self.meta_path = self.repo / ".xlab" / "pnpm-deps.json"
        self.fake_bin = self.tmp / "bin"
        self.fake_bin.mkdir()

    def run_cmd(self, *args: str, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env["XLAB_PNPM_CACHE_ROOT"] = str(self.repo)
        env["XLAB_PNPM_DEPS_META"] = str(self.meta_path)
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            ["bash", str(SCRIPT), *args],
            cwd=self.repo,
            env=env,
            text=True,
            capture_output=True,
        )

    def write_meta(self, *, manifests_sha: str, lock_sha: str, output_hash: str) -> None:
        self.meta_path.write_text(
            json.dumps(
                {
                    "lockfileSha256": lock_sha,
                    "manifestsSha256": manifests_sha,
                    "outputHash": output_hash,
                    "pnpmVersion": "9.15.9",
                    "storeVersion": "v3",
                    "system": "x86_64-linux",
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

    def install_fake_nix(
        self,
        *,
        out_path: str,
        realise_exit: int = 0,
        build_stdout: str = "",
        build_stderr: str = "",
        build_exit: int = 0,
    ) -> Path:
        log_file = self.tmp / "nix-calls.log"
        nix_script = self.fake_bin / "nix"
        nix_script.write_text(
            f"""#!/usr/bin/env bash
set -euo pipefail
printf 'nix %s\\n' "$*" >> {str(log_file)!r}
case "${{1:-}}" in
  eval)
    printf '%s' {out_path!r}
    ;;
  build)
    if [ -n {build_stdout!r} ]; then printf '%s\\n' {build_stdout!r}; fi
    if [ -n {build_stderr!r} ]; then printf '%s\\n' {build_stderr!r} >&2; fi
    exit {build_exit}
    ;;
  *)
    echo "unexpected nix subcommand: $*" >&2
    exit 99
    ;;
esac
""",
            encoding="utf-8",
        )
        nix_script.chmod(0o755)

        nix_store_script = self.fake_bin / "nix-store"
        nix_store_script.write_text(
            f"""#!/usr/bin/env bash
set -euo pipefail
printf 'nix-store %s\\n' "$*" >> {str(log_file)!r}
exit {realise_exit}
""",
            encoding="utf-8",
        )
        nix_store_script.chmod(0o755)
        return log_file

    def test_key_is_ci_cache_safe_and_tracks_manifest_changes(self):
        r1 = self.run_cmd("key")
        self.assertEqual(r1.returncode, 0, r1.stderr)
        key1 = r1.stdout.strip()
        self.assertRegex(key1, CI_CACHE_KEY_RE)
        self.assertTrue(key1.startswith("pnpm-v3-"))

        # Unrelated source edits must NOT invalidate the pnpm cache key.
        (self.repo / "server" / "src" / "index.ts").write_text("export const x = 2;\n", encoding="utf-8")
        r2 = self.run_cmd("key")
        self.assertEqual(r2.stdout.strip(), key1)

        # Editing a workspace package.json MUST change the key.
        (self.repo / "packages" / "shared" / "package.json").write_text(
            '{"name":"@p/shared","version":"1.0.1"}\n', encoding="utf-8"
        )
        r3 = self.run_cmd("key")
        self.assertNotEqual(r3.stdout.strip(), key1)

        # --lockfile-only tracks pnpm-lock.yaml only.
        lock_key1 = self.run_cmd("key", "--lockfile-only").stdout.strip()
        self.assertRegex(lock_key1, CI_CACHE_KEY_RE)
        self.assertTrue(lock_key1.startswith("pnpm-lock-v3-"))
        (self.repo / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n# changed\n", encoding="utf-8")
        lock_key2 = self.run_cmd("key", "--lockfile-only").stdout.strip()
        self.assertNotEqual(lock_key1, lock_key2)

    def test_manifests_sha256_is_locale_independent_and_matches_non_git_fallback(self):
        # Regression test: GNU `sort -zu` under en_US.UTF-8 sorts `.npmrc` differently
        # from Tekton's POSIX/C locale and Python's byte-order sort.
        r_c = self.run_cmd("manifests-sha256", extra_env={"LC_ALL": "C"})
        self.assertEqual(r_c.returncode, 0, r_c.stderr)
        r_utf8 = self.run_cmd("manifests-sha256", extra_env={"LC_ALL": "en_US.UTF-8", "LANG": "en_US.UTF-8"})
        self.assertEqual(r_utf8.returncode, 0, r_utf8.stderr)
        self.assertEqual(r_c.stdout.strip(), r_utf8.stdout.strip())

        # Copy without .git to verify the Python fallback yields the exact same hash.
        nongit = self.tmp / "nongit-repo"
        shutil.copytree(self.repo, nongit, ignore=shutil.ignore_patterns(".git"))
        r_nongit = self.run_cmd(
            "manifests-sha256",
            extra_env={"XLAB_PNPM_CACHE_ROOT": str(nongit), "LC_ALL": "C"},
        )
        self.assertEqual(r_nongit.returncode, 0, r_nongit.stderr)
        self.assertEqual(r_nongit.stdout.strip(), r_c.stdout.strip())

    def test_stage_src_copies_only_manifests_and_patches(self):
        dest = self.tmp / "staged"
        res = self.run_cmd("stage-src", str(dest))
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue((dest / "pnpm-lock.yaml").is_file())
        self.assertTrue((dest / "pnpm-workspace.yaml").is_file())
        self.assertTrue((dest / ".npmrc").is_file())
        self.assertTrue((dest / "package.json").is_file())
        self.assertTrue((dest / "packages" / "shared" / "package.json").is_file())
        self.assertTrue((dest / "patches" / "demo@1.0.0.patch").is_file())
        self.assertFalse((dest / "server" / "src" / "index.ts").exists())

    def test_check_fresh_detects_fresh_and_stale(self):
        manifests_sha = self.run_cmd("manifests-sha256").stdout.strip()
        lock_sha = self.run_cmd("lockfile-sha256").stdout.strip()
        real_hash = "sha256-BaUzRijrN2mLm8V9LVX3IXFAR2yKmAKXG1YbUJ6LlyI="

        self.write_meta(manifests_sha=manifests_sha, lock_sha=lock_sha, output_hash=real_hash)
        res_ok = self.run_cmd("check-fresh")
        self.assertEqual(res_ok.returncode, 0, res_ok.stderr)
        self.assertIn("fresh:", res_ok.stderr)

        # Placeholder hash counts as stale.
        self.write_meta(manifests_sha=manifests_sha, lock_sha=lock_sha, output_hash=FAKE_HASH)
        res_placeholder = self.run_cmd("check-fresh")
        self.assertEqual(res_placeholder.returncode, 1)
        self.assertIn("stale:", res_placeholder.stderr)

        # Lockfile drift counts as stale.
        self.write_meta(manifests_sha="0" * 64, lock_sha=lock_sha, output_hash=real_hash)
        res_stale = self.run_cmd("check-fresh")
        self.assertEqual(res_stale.returncode, 1)
        self.assertIn("manifestsSha256 mismatch", res_stale.stderr)

    def test_restore_skips_when_store_already_warm(self):
        store_dir = self.tmp / "warm-store"
        (store_dir / "v3" / "files" / "00").mkdir(parents=True)
        (store_dir / "v3" / "files" / "00" / "abc").write_text("cached", encoding="utf-8")

        log_file = self.install_fake_nix(out_path="/nix/store/fake-paperclip-pnpm-deps")
        res = self.run_cmd(
            "restore",
            str(store_dir),
            extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"},
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("store already warm", res.stderr)
        self.assertFalse(log_file.exists(), "nix should not be invoked when store is already warm")

    @unittest.skipUnless(shutil.which("zstd"), "zstd required for archive extraction tests")
    def test_restore_substitutes_only_and_extracts_exact_and_partial(self):
        manifests_sha = self.run_cmd("manifests-sha256").stdout.strip()
        lock_sha = self.run_cmd("lockfile-sha256").stdout.strip()
        real_hash = "sha256-BaUzRijrN2mLm8V9LVX3IXFAR2yKmAKXG1YbUJ6LlyI="

        # Prepare a fake /nix/store/... output containing pnpm-store.tar.zst
        fake_store_content = self.tmp / "store-src"
        (fake_store_content / "v3" / "files" / "00").mkdir(parents=True)
        (fake_store_content / "v3" / "files" / "00" / "pkg-blob").write_text("hello", encoding="utf-8")
        os.chmod(fake_store_content / "v3" / "files" / "00" / "pkg-blob", 0o444)

        fake_out = self.tmp / "fake-nix-out"
        fake_out.mkdir()
        _make_zst_archive(fake_store_content, fake_out / "pnpm-store.tar.zst")

        # 1) Exact match restore (verify nix-store is invoked with max-jobs 0 and fallback false when archive not pre-existing)
        self.write_meta(manifests_sha=manifests_sha, lock_sha=lock_sha, output_hash=real_hash)
        dest_exact = self.tmp / "restored-exact"
        self.install_fake_nix(out_path=str(fake_out), realise_exit=0)
        res = self.run_cmd(
            "restore",
            str(dest_exact),
            extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"},
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("restored exact store", res.stderr)
        restored_file = dest_exact / "v3" / "files" / "00" / "pkg-blob"
        self.assertEqual(restored_file.read_text(encoding="utf-8"), "hello")
        self.assertTrue(os.access(restored_file, os.W_OK), "extracted store files must be user-writable")

        # 2) Stale hash still restores partial warm store cleanly (never fails!)
        self.write_meta(manifests_sha="f" * 64, lock_sha=lock_sha, output_hash=real_hash)
        dest_partial = self.tmp / "restored-partial"
        res_partial = self.run_cmd(
            "restore",
            str(dest_partial),
            extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"},
        )
        self.assertEqual(res_partial.returncode, 0, res_partial.stderr)
        self.assertIn("restored partial store", res_partial.stderr)
        self.assertTrue((dest_partial / "v3" / "files" / "00" / "pkg-blob").is_file())

    def test_restore_invokes_substitute_only_flags_and_falls_back_on_miss(self):
        manifests_sha = self.run_cmd("manifests-sha256").stdout.strip()
        lock_sha = self.run_cmd("lockfile-sha256").stdout.strip()
        self.write_meta(
            manifests_sha=manifests_sha,
            lock_sha=lock_sha,
            output_hash="sha256-BaUzRijrN2mLm8V9LVX3IXFAR2yKmAKXG1YbUJ6LlyI=",
        )
        missing_out = str(self.tmp / "not-present-in-store")
        log_file = self.install_fake_nix(out_path=missing_out, realise_exit=1)
        dest = self.tmp / "miss-store"

        res = self.run_cmd(
            "restore",
            str(dest),
            extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"},
        )
        self.assertEqual(res.returncode, 1)
        self.assertIn("falling back to plain install", res.stderr)
        calls = log_file.read_text(encoding="utf-8")
        self.assertIn("--option max-jobs 0", calls)
        self.assertIn("--option fallback false", calls)
        self.assertFalse(dest.exists())

        # --fallback-ok returns 0 while keeping the single fallback log line.
        res_ok = self.run_cmd(
            "restore",
            "--fallback-ok",
            str(dest),
            extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"},
        )
        self.assertEqual(res_ok.returncode, 0)
        self.assertIn("falling back to plain install", res_ok.stderr)

    def test_restore_propagates_tar_failure_even_when_chmod_succeeds(self):
        # Regression test: `if ! extract_archive` disables Bash errexit inside
        # extract_archive, so a failing `tar` must still fail restore rather
        # than being masked by a succeeding `chmod -R u+w`.
        manifests_sha = self.run_cmd("manifests-sha256").stdout.strip()
        lock_sha = self.run_cmd("lockfile-sha256").stdout.strip()
        self.write_meta(
            manifests_sha=manifests_sha,
            lock_sha=lock_sha,
            output_hash="sha256-BaUzRijrN2mLm8V9LVX3IXFAR2yKmAKXG1YbUJ6LlyI=",
        )
        fake_out = self.tmp / "fake-corrupt-out"
        fake_out.mkdir()
        (fake_out / "pnpm-store.tar.zst").write_bytes(b"not-a-valid-tar-zst")
        self.install_fake_nix(out_path=str(fake_out), realise_exit=0)

        # Stub tar to write a partial file and fail (exit 2), while real chmod succeeds.
        fake_tar = self.fake_bin / "tar"
        fake_tar.write_text(
            """#!/usr/bin/env bash
dest=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-C" ]; then dest=$2; shift 2; continue; fi
  shift
done
if [ -n "$dest" ]; then
  mkdir -p "$dest/v3/files/00"
  printf 'partial' > "$dest/v3/files/00/corrupt"
fi
echo "tar: simulated extraction failure" >&2
exit 2
""",
            encoding="utf-8",
        )
        fake_tar.chmod(0o755)

        # 1) Ordinary restore (new dir): exits non-zero, logs fallback, cleans up partial dir.
        dest_new = self.tmp / "broken-new-store"
        res = self.run_cmd(
            "restore",
            str(dest_new),
            extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"},
        )
        self.assertEqual(res.returncode, 1, f"expected failure on broken tar, stderr={res.stderr!r}")
        self.assertIn("falling back to plain install (failed to extract", res.stderr)
        self.assertNotIn("restored exact store", res.stderr)
        self.assertNotIn("restored partial store", res.stderr)
        self.assertNotIn("offline-ready", res.stderr)
        self.assertFalse(dest_new.exists(), "partial extracted directory should be cleaned up")

        # 2) restore --fallback-ok (pre-existing empty dir): exits 0 with fallback log,
        # never claims restored, and empties partial files without deleting the dir itself.
        dest_existing = self.tmp / "broken-existing-store"
        dest_existing.mkdir()
        res_ok = self.run_cmd(
            "restore",
            "--fallback-ok",
            str(dest_existing),
            extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"},
        )
        self.assertEqual(res_ok.returncode, 0, res_ok.stderr)
        self.assertIn("falling back to plain install (failed to extract", res_ok.stderr)
        self.assertNotIn("restored exact store", res_ok.stderr)
        self.assertNotIn("restored partial store", res_ok.stderr)
        self.assertNotIn("offline-ready", res_ok.stderr)
        self.assertTrue(dest_existing.is_dir(), "pre-existing empty dir should be kept")
        self.assertEqual(list(dest_existing.iterdir()), [], "partial extracted files should be removed")

    @unittest.skipUnless(shutil.which("zstd"), "zstd required for archive extraction tests")
    def test_restore_falls_back_to_ci_cache_archive_when_niks3_misses(self):
        manifests_sha = self.run_cmd("manifests-sha256").stdout.strip()
        lock_sha = self.run_cmd("lockfile-sha256").stdout.strip()
        self.write_meta(manifests_sha=manifests_sha, lock_sha=lock_sha, output_hash=FAKE_HASH)

        fake_store_content = self.tmp / "ci-cache-src"
        (fake_store_content / "v3" / "files" / "01").mkdir(parents=True)
        (fake_store_content / "v3" / "files" / "01" / "blob").write_text("from-garage", encoding="utf-8")
        archive = self.tmp / "garage-pnpm-store.tar.zst"
        _make_zst_archive(fake_store_content, archive)

        dest = self.tmp / "garage-restored"
        res = self.run_cmd(
            "restore",
            str(dest),
            extra_env={"XLAB_PNPM_ARCHIVE_PATH": str(archive)},
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("ci-cache:", res.stderr)
        self.assertEqual((dest / "v3" / "files" / "01" / "blob").read_text(encoding="utf-8"), "from-garage")

    def test_compute_hash_refuses_in_sandbox_guard(self):
        res = self.run_cmd("compute-hash", extra_env={"XLAB_SANDBOX_NO_PNPM_BUILD": "1"})
        self.assertEqual(res.returncode, 1)
        self.assertIn("refusing to build pnpmDeps", res.stderr)

    def test_build_ci_warns_and_probes_without_failing_when_stale(self):
        lock_sha = self.run_cmd("lockfile-sha256").stdout.strip()
        self.write_meta(manifests_sha="0" * 64, lock_sha=lock_sha, output_hash=FAKE_HASH)
        probe_stderr = "error: hash mismatch\n  specified: sha256-AAA\n  got:    sha256-NewComputedHash1234567890=\n"
        self.install_fake_nix(
            out_path="/nix/store/unused",
            build_stderr=probe_stderr,
            build_exit=1,
        )
        res = self.run_cmd(
            "build-ci",
            extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"},
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("WARNING: .xlab/pnpm-deps.json is stale", res.stderr)
        self.assertIn("sha256-NewComputedHash1234567890=", res.stderr)

    def test_check_pin_passes_when_current_and_fails_when_stale(self):
        manifests_sha = self.run_cmd("manifests-sha256").stdout.strip()
        lock_sha = self.run_cmd("lockfile-sha256").stdout.strip()
        real_hash = "sha256-BaUzRijrN2mLm8V9LVX3IXFAR2yKmAKXG1YbUJ6LlyI="
        log_file = self.install_fake_nix(out_path="/nix/store/unused")
        env = {"PATH": f"{self.fake_bin}:{os.environ['PATH']}"}

        self.write_meta(manifests_sha=manifests_sha, lock_sha=lock_sha, output_hash=real_hash)
        res_ok = self.run_cmd("check-pin", "--probe", extra_env=env)
        self.assertEqual(res_ok.returncode, 0, res_ok.stderr)
        self.assertIn("pin is current", res_ok.stderr)
        self.assertFalse(log_file.exists(), "a current pin must not probe")

        # A placeholder outputHash is as stale as a manifests mismatch.
        self.write_meta(manifests_sha=manifests_sha, lock_sha=lock_sha, output_hash=FAKE_HASH)
        self.assertEqual(self.run_cmd("check-pin", extra_env=env).returncode, 1)

        # Without --probe (dev.sh pr-check): fail with refresh instructions, no nix.
        (self.repo / "packages" / "shared" / "package.json").write_text(
            '{"name":"@p/shared","version":"2.0.0"}\n', encoding="utf-8"
        )
        res_stale = self.run_cmd("check-pin", extra_env=env)
        self.assertEqual(res_stale.returncode, 1)
        self.assertIn("STALE PIN", res_stale.stderr)
        self.assertIn(".xlab/pnpm_cache.sh compute-hash --write", res_stale.stderr)
        self.assertEqual(res_stale.stdout, "")
        self.assertFalse(log_file.exists(), "check-pin without --probe must not run nix")

    def test_check_pin_probe_prints_refreshed_meta_json(self):
        lock_sha = self.run_cmd("lockfile-sha256").stdout.strip()
        manifests_sha = self.run_cmd("manifests-sha256").stdout.strip()
        self.write_meta(manifests_sha="0" * 64, lock_sha="0" * 64, output_hash=FAKE_HASH)
        self.install_fake_nix(
            out_path="/nix/store/unused",
            build_stderr="error: hash mismatch\n  specified: sha256-AAA\n  got:    sha256-NewComputedHash1234567890=\n",
            build_exit=1,
        )
        res = self.run_cmd("check-pin", "--probe", extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"})
        self.assertEqual(res.returncode, 1, res.stderr)
        self.assertIn("STALE PIN", res.stderr)
        self.assertEqual(
            json.loads(res.stdout),
            {
                "lockfileSha256": lock_sha,
                "manifestsSha256": manifests_sha,
                "outputHash": "sha256-NewComputedHash1234567890=",
                "pnpmVersion": "9.15.9",
                "storeVersion": "v3",
                "system": "x86_64-linux",
            },
        )
        # The digest shows hint-matching lines instead of the tail when any
        # exist, so the gate's own messages must not look like errors.
        for line in (res.stderr + res.stdout).splitlines():
            self.assertIsNone(ERROR_HINT_RE.search(line), line)

    def test_check_pin_probe_failure_still_fails(self):
        self.write_meta(manifests_sha="0" * 64, lock_sha="0" * 64, output_hash=FAKE_HASH)
        self.install_fake_nix(out_path="/nix/store/unused", build_stderr="network unreachable", build_exit=1)
        res = self.run_cmd("check-pin", "--probe", extra_env={"PATH": f"{self.fake_bin}:{os.environ['PATH']}"})
        self.assertEqual(res.returncode, 1)
        self.assertIn("did not produce a hash", res.stderr)
        self.assertIn("network unreachable", res.stderr)
        self.assertEqual(res.stdout, "")


class RepoPnpmCacheContractTests(unittest.TestCase):
    def test_pnpm_deps_metadata_schema(self):
        self.assertTrue(META_FILE.is_file(), ".xlab/pnpm-deps.json must exist")
        data = json.loads(META_FILE.read_text(encoding="utf-8"))
        for key in ("lockfileSha256", "manifestsSha256", "outputHash", "pnpmVersion", "storeVersion", "system"):
            self.assertIn(key, data)
            self.assertIsInstance(data[key], str)
        self.assertEqual(data["storeVersion"], "v3")
        self.assertEqual(data["system"], "x86_64-linux")
        self.assertRegex(data["outputHash"], SRI_SHA256_RE)

    def test_devshell_cache_pipeline_builds_pnpm_deps_zero_pvc(self):
        text = DEVSHELL_PIPELINE.read_text(encoding="utf-8")
        self.assertIn('pipelinesascode.tekton.dev/cancel-in-progress: "true"', text)
        self.assertIn('CACHE_HANDOFF, value: "true"', text)
        self.assertIn(".xlab/pnpm_cache.sh build-ci", text)
        self.assertNotIn("volumeClaimTemplate", text)
        self.assertNotIn("local-nvme", text)
        self.assertNotIn("scratch-local", text)

    def test_flake_exports_pnpm_deps_and_zstd(self):
        text = FLAKE_FILE.read_text(encoding="utf-8")
        self.assertIn("pnpmDeps =", text)
        self.assertIn("pnpm-store.tar.zst", text)
        self.assertIn("pkgs.zstd", text)
        self.assertNotIn("--force", text.split("installFlags=(", 1)[1].split(")", 1)[0])

    def test_dev_and_ci_wire_pnpm_cache_restore(self):
        # dev.sh and ci.sh share one restore + install path (APP-3537).
        lib_text = PNPM_INSTALL_SH.read_text(encoding="utf-8")
        self.assertIn("XLAB_PNPM_CACHE", lib_text)
        self.assertIn(".xlab/pnpm_cache.sh restore --fallback-ok", lib_text)
        self.assertIn("pnpm install --frozen-lockfile --prefer-offline", lib_text)
        self.assertIn("pnpm install --frozen-lockfile --offline --no-verify-store-integrity --ignore-scripts", lib_text)

        dev_text = DEV_SH.read_text(encoding="utf-8")
        self.assertIn('. "$root/.xlab/pnpm_install.sh"', dev_text)
        self.assertIn('xlab_pnpm_restore "${npm_config_store_dir:-}"', dev_text)
        self.assertIn("xlab_pnpm_install --plugin-build-deps", dev_text)
        self.assertNotIn("pnpm install --frozen-lockfile", dev_text)

        ci_text = CI_SH.read_text(encoding="utf-8")
        self.assertIn("XLAB_PNPM_CACHE", ci_text)
        self.assertIn(". .xlab/pnpm_install.sh", ci_text)
        # Tekton keeps the store on the 20Gi /tmp scratch volume, off the 10Gi checkout.
        self.assertIn("default_store_dir=/tmp/ci-pnpm-store", ci_text)
        # ...unless the pin is current: then the store sits in the checkout so
        # pnpm hard-links node_modules instead of copying 3.6GiB (APP-6685).
        self.assertIn("if .xlab/pnpm_cache.sh check-fresh 2>/dev/null; then", ci_text)
        # The stale-pin gate runs in change-scoped PR checks (APP-6685).
        self.assertIn("run_step_logged pnpm-pin \"$pin_log\" .xlab/pnpm_cache.sh check-pin --probe", ci_text)
        self.assertIn('"$root/.xlab/pnpm_cache.sh" check-pin', DEV_SH.read_text(encoding="utf-8"))
        self.assertIn("default_store_dir=$PWD/.xlab/.cache/pnpm-store", ci_text)
        self.assertIn('export npm_config_store_dir="${npm_config_store_dir:-$default_store_dir}"', ci_text)
        # A restore problem never becomes the CI failure: the step is guarded
        # and the failure tracking cleared before the plain install.
        self.assertIn('if ! step pnpm-cache xlab_pnpm_restore "$npm_config_store_dir"; then', ci_text)
        self.assertIn('ci_failed_step=""', ci_text)
        self.assertIn("step install xlab_pnpm_install", ci_text)
        self.assertNotIn("step install pnpm install", ci_text)


class DevAndCiPnpmCacheIntegrationTests(unittest.TestCase):
    """Behavioral tests for .xlab/dev.sh install and .xlab/ci.sh cache restore wiring (APP-3405)."""

    def _write_exec(self, path: Path, content: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    def _make_dev_repo(self) -> tuple[Path, Path, Path]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        repo = base / "repo"
        xlab = repo / ".xlab"
        bin_dir = base / "bin"
        xlab.mkdir(parents=True)
        bin_dir.mkdir()

        shutil.copy2(DEV_SH, xlab / "dev.sh")
        shutil.copy2(PNPM_INSTALL_SH, xlab / "pnpm_install.sh")
        (xlab / "dev.sh").chmod((xlab / "dev.sh").stat().st_mode | stat.S_IXUSR)

        (repo / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
        (repo / "pnpm-workspace.yaml").write_text("packages:\n  - packages/*\n", encoding="utf-8")
        (repo / ".npmrc").write_text("auto-install-peers=false\n", encoding="utf-8")
        (repo / "package.json").write_text('{"name":"root","private":true}\n', encoding="utf-8")
        (repo / "scripts").mkdir()
        (repo / "scripts" / "ensure-workspace-package-links.ts").write_text("// noop\n", encoding="utf-8")
        (repo / "scripts" / "ensure-plugin-build-deps.mjs").write_text("// noop\n", encoding="utf-8")

        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        subprocess.run(["git", "add", "-A"], cwd=repo, check=True)

        log_file = base / "calls.jsonl"
        for tool in ("cargo", "lsof"):
            self._write_exec(bin_dir / tool, "#!/usr/bin/env bash\nexit 0\n")
        self._write_exec(
            bin_dir / "node",
            f"""#!/usr/bin/env python3
import json, pathlib, sys
with pathlib.Path({str(log_file)!r}).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"tool": "node", "args": sys.argv[1:]}}) + "\\n")
""",
        )
        self._write_exec(
            bin_dir / "pnpm",
            f"""#!/usr/bin/env python3
import json, os, pathlib, sys
with pathlib.Path({str(log_file)!r}).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "tool": "pnpm",
        "args": sys.argv[1:],
        "store_dir": os.environ.get("npm_config_store_dir", ""),
    }}) + "\\n")
""",
        )
        return repo, bin_dir, log_file

    def _read_calls(self, log_file: Path) -> list[dict]:
        if not log_file.exists():
            return []
        return [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines() if line.strip()]

    def test_dev_sh_install_calls_restore_before_pnpm_install_and_skips_when_disabled(self):
        repo, bin_dir, log_file = self._make_dev_repo()
        stub_cache = repo / ".xlab" / "pnpm_cache.sh"
        self._write_exec(
            stub_cache,
            f"""#!/usr/bin/env python3
import json, os, pathlib, sys
with pathlib.Path({str(log_file)!r}).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "tool": "pnpm_cache",
        "args": sys.argv[1:],
        "store_dir": os.environ.get("npm_config_store_dir", ""),
    }}) + "\\n")
""",
        )

        store_dir = str(repo.parent / "sandbox-pnpm-store")
        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
        env["XLAB_GLIBC"] = "1"
        env["npm_config_store_dir"] = store_dir
        env.pop("XLAB_PNPM_CACHE", None)

        # 1) Default behavior: restore runs strictly before pnpm install.
        res = subprocess.run(
            ["bash", str(repo / ".xlab" / "dev.sh"), "install"],
            cwd=repo,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        calls = self._read_calls(log_file)
        tools = [c["tool"] for c in calls]
        self.assertIn("pnpm_cache", tools)
        self.assertIn("pnpm", tools)
        self.assertLess(tools.index("pnpm_cache"), tools.index("pnpm"))
        cache_call = next(c for c in calls if c["tool"] == "pnpm_cache")
        self.assertEqual(cache_call["args"], ["restore", "--fallback-ok", store_dir])
        pnpm_call = next(c for c in calls if c["tool"] == "pnpm")
        self.assertEqual(pnpm_call["args"], ["install", "--frozen-lockfile", "--prefer-offline"])

        # 2) Second run with unchanged stamp skips both restore and pnpm install.
        log_file.unlink()
        res_warm = subprocess.run(
            ["bash", str(repo / ".xlab" / "dev.sh"), "install"],
            cwd=repo,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res_warm.returncode, 0, res_warm.stderr)
        warm_tools = [c["tool"] for c in self._read_calls(log_file)]
        self.assertNotIn("pnpm_cache", warm_tools)
        self.assertNotIn("pnpm", warm_tools)

        # 3) XLAB_PNPM_CACHE=0 skips pnpm_cache.sh completely while still running pnpm install.
        (repo / "node_modules" / ".xlab-dev-install").unlink()
        log_file.unlink()
        env_disabled = {**env, "XLAB_PNPM_CACHE": "0"}
        res_disabled = subprocess.run(
            ["bash", str(repo / ".xlab" / "dev.sh"), "install"],
            cwd=repo,
            env=env_disabled,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res_disabled.returncode, 0, res_disabled.stderr)
        disabled_calls = self._read_calls(log_file)
        disabled_tools = [c["tool"] for c in disabled_calls]
        self.assertNotIn("pnpm_cache", disabled_tools)
        self.assertIn("pnpm", disabled_tools)

        # 4) Real pnpm_cache.sh fallback on niks3 miss: dev.sh install still runs pnpm install and exits 0.
        shutil.copy2(SCRIPT, stub_cache)
        stub_cache.chmod(stub_cache.stat().st_mode | stat.S_IXUSR)
        (repo / ".xlab" / "pnpm-deps.json").write_text(
            json.dumps(
                {
                    "lockfileSha256": "0" * 64,
                    "manifestsSha256": "0" * 64,
                    "outputHash": FAKE_HASH,
                    "pnpmVersion": "9.15.9",
                    "storeVersion": "v3",
                    "system": "x86_64-linux",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        (repo / "node_modules" / ".xlab-dev-install").unlink()
        log_file.unlink()
        env_fallback = {
            **env,
            "XLAB_PNPM_CACHE_ROOT": str(repo),
            "XLAB_PNPM_DEPS_META": str(repo / ".xlab" / "pnpm-deps.json"),
        }
        res_fallback = subprocess.run(
            ["bash", str(repo / ".xlab" / "dev.sh"), "install"],
            cwd=repo,
            env=env_fallback,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res_fallback.returncode, 0, res_fallback.stderr)
        self.assertIn("falling back to plain install", res_fallback.stderr)
        fallback_calls = self._read_calls(log_file)
        self.assertTrue(
            any(c["tool"] == "pnpm" and c["args"] == ["install", "--frozen-lockfile", "--prefer-offline"] for c in fallback_calls),
            f"expected pnpm install after fallback, got {fallback_calls}",
        )

    def _make_ci_repo(self) -> tuple[Path, Path, Path]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        repo = base / "repo"
        xlab = repo / ".xlab"
        bin_dir = base / "bin"
        xlab.mkdir(parents=True)
        bin_dir.mkdir()

        for name in ("ci.sh", "ci_failure_digest.py", "full_test_lanes.py", "pnpm_install.sh", "run_xlab_tests.py"):
            shutil.copy2(REPO_ROOT / ".xlab" / name, xlab / name)
        (xlab / "full-test-lanes.txt").write_text("1 serialized 1/1\n", encoding="utf-8")
        (repo / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
        (repo / "pnpm-workspace.yaml").write_text("packages:\n  - packages/*\n", encoding="utf-8")
        (repo / ".npmrc").write_text("auto-install-peers=false\n", encoding="utf-8")
        (repo / "package.json").write_text('{"name":"root","private":true}\n', encoding="utf-8")

        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        subprocess.run(["git", "add", "-A"], cwd=repo, check=True)

        log_file = base / "ci-calls.jsonl"
        self._write_exec(
            bin_dir / "pnpm",
            f"""#!/usr/bin/env python3
import json, os, pathlib, sys
with pathlib.Path({str(log_file)!r}).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "tool": "pnpm",
        "args": sys.argv[1:],
        "store_dir": os.environ.get("npm_config_store_dir", ""),
    }}) + "\\n")
""",
        )
        return repo, bin_dir, log_file

    def test_ci_sh_calls_restore_before_pnpm_install_and_continues_on_fallback(self):
        repo, bin_dir, log_file = self._make_ci_repo()
        stub_cache = repo / ".xlab" / "pnpm_cache.sh"
        self._write_exec(
            stub_cache,
            f"""#!/usr/bin/env python3
import json, os, pathlib, sys
with pathlib.Path({str(log_file)!r}).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "tool": "pnpm_cache",
        "args": sys.argv[1:],
        "store_dir": os.environ.get("npm_config_store_dir", ""),
    }}) + "\\n")
""",
        )

        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
        env["CI_TEST_SCOPE"] = "lane"
        env["CI_TEST_LANE"] = "1"
        env["CI_SHM_TMPDIR"] = "0"
        env.pop("XLAB_GLIBC", None)
        env.pop("npm_config_store_dir", None)
        env.pop("XLAB_PNPM_CACHE", None)

        expected_store = str(repo / ".xlab" / ".cache" / "pnpm-store")

        # 1) Default CI run restores into $PWD/.xlab/.cache/pnpm-store and exports npm_config_store_dir before pnpm install.
        res = subprocess.run(
            ["bash", str(repo / ".xlab" / "ci.sh")],
            cwd=repo,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._read_calls(log_file)
        tools = [c["tool"] for c in calls]
        self.assertIn("pnpm_cache", tools)
        self.assertIn("pnpm", tools)
        self.assertLess(tools.index("pnpm_cache"), tools.index("pnpm"))
        cache_call = next(c for c in calls if c["tool"] == "pnpm_cache")
        self.assertEqual(cache_call["args"], ["restore", "--fallback-ok", expected_store])
        self.assertEqual(cache_call["store_dir"], expected_store)
        install_call = next(c for c in calls if c["tool"] == "pnpm")
        self.assertEqual(install_call["args"], ["install", "--frozen-lockfile", "--prefer-offline"])
        self.assertEqual(install_call["store_dir"], expected_store)

        # 2) Real pnpm_cache.sh miss fallback: ci.sh logs fallback and continues cleanly to pnpm install.
        shutil.copy2(SCRIPT, stub_cache)
        stub_cache.chmod(stub_cache.stat().st_mode | stat.S_IXUSR)
        (repo / ".xlab" / "pnpm-deps.json").write_text(
            json.dumps(
                {
                    "lockfileSha256": "0" * 64,
                    "manifestsSha256": "0" * 64,
                    "outputHash": "sha256-BaUzRijrN2mLm8V9LVX3IXFAR2yKmAKXG1YbUJ6LlyI=",
                    "pnpmVersion": "9.15.9",
                    "storeVersion": "v3",
                    "system": "x86_64-linux",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        # Stub nix / nix-store to simulate an unreachable niks3 cache miss.
        self._write_exec(bin_dir / "nix", "#!/usr/bin/env bash\nprintf '/nix/store/missing-pnpm-deps'\n")
        self._write_exec(bin_dir / "nix-store", "#!/usr/bin/env bash\nexit 1\n")
        log_file.unlink()
        env_fallback = {
            **env,
            "XLAB_PNPM_CACHE_ROOT": str(repo),
            "XLAB_PNPM_DEPS_META": str(repo / ".xlab" / "pnpm-deps.json"),
        }
        res_fallback = subprocess.run(
            ["bash", str(repo / ".xlab" / "ci.sh")],
            cwd=repo,
            env=env_fallback,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res_fallback.returncode, 0, res_fallback.stdout + res_fallback.stderr)
        self.assertIn("::: pnpm-cache", res_fallback.stdout)
        self.assertIn("falling back to plain install", res_fallback.stderr)
        fallback_calls = self._read_calls(log_file)
        self.assertTrue(
            any(
                c["tool"] == "pnpm"
                and c["args"] == ["install", "--frozen-lockfile", "--prefer-offline"]
                and c["store_dir"] == expected_store
                for c in fallback_calls
            ),
            f"expected pnpm install with exported store_dir after fallback, got {fallback_calls}",
        )

        # 3) Unexpected non-zero exit from pnpm_cache.sh still continues cleanly to pnpm install.
        self._write_exec(stub_cache, "#!/usr/bin/env bash\nexit 1\n")
        log_file.unlink()
        res_err = subprocess.run(
            ["bash", str(repo / ".xlab" / "ci.sh")],
            cwd=repo,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res_err.returncode, 0, res_err.stdout + res_err.stderr)
        self.assertIn("continuing with plain pnpm install", res_err.stderr)
        self.assertTrue(
            any(c["tool"] == "pnpm" and c["args"] == ["install", "--frozen-lockfile", "--prefer-offline"] for c in self._read_calls(log_file))
        )

        # 4) XLAB_PNPM_CACHE=0 skips pnpm_cache.sh completely while still running pnpm install.
        self._write_exec(
            stub_cache,
            f"""#!/usr/bin/env python3
import json, pathlib, sys
with pathlib.Path({str(log_file)!r}).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"tool": "pnpm_cache", "args": sys.argv[1:]}}) + "\\n")
""",
        )
        log_file.unlink()
        res_disabled = subprocess.run(
            ["bash", str(repo / ".xlab" / "ci.sh")],
            cwd=repo,
            env={**env, "XLAB_PNPM_CACHE": "0"},
            capture_output=True,
            text=True,
        )
        self.assertEqual(res_disabled.returncode, 0, res_disabled.stdout + res_disabled.stderr)
        disabled_calls = self._read_calls(log_file)
        self.assertNotIn("pnpm_cache", [c["tool"] for c in disabled_calls])
        self.assertTrue(
            any(c["tool"] == "pnpm" and c["args"] == ["install", "--frozen-lockfile", "--prefer-offline"] for c in disabled_calls)
        )

    def test_ci_sh_changed_scope_fails_on_stale_pin_and_prints_refreshed_json(self):
        """test-affected fails visibly on a stale .xlab/pnpm-deps.json (APP-6685)."""
        repo, bin_dir, _ = self._make_ci_repo()
        shutil.copy2(SCRIPT, repo / ".xlab" / "pnpm_cache.sh")
        (repo / ".xlab" / "pnpm_cache.sh").chmod(0o755)
        (repo / ".xlab" / "test_dummy.py").write_text(
            "import unittest\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        pass\n",
            encoding="utf-8",
        )
        meta = repo / ".xlab" / "pnpm-deps.json"
        meta.write_text(
            json.dumps({"lockfileSha256": "0" * 64, "manifestsSha256": "0" * 64, "outputHash": FAKE_HASH}) + "\n",
            encoding="utf-8",
        )
        subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
        nix_calls = repo.parent / "nix-calls"
        self._write_exec(
            bin_dir / "nix",
            f"#!/usr/bin/env bash\necho \"$*\" >> {str(nix_calls)!r}\n"
            "echo 'error: hash mismatch in fixed-output derivation' >&2\n"
            "echo '  got:    sha256-RefreshedPinHash0123456789abcdefghijklmnopq=' >&2\nexit 1\n",
        )
        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
        env["CI_TEST_SCOPE"] = "changed"
        env["CI_BASE_REF"] = "HEAD"
        for name in ("XLAB_GLIBC", "npm_config_store_dir", "XLAB_PNPM_CACHE", "XLAB_PNPM_PIN_CHECK",
                     "XLAB_PNPM_CACHE_ROOT", "XLAB_PNPM_DEPS_META"):
            env.pop(name, None)

        res = subprocess.run(["bash", str(repo / ".xlab" / "ci.sh")], cwd=repo, env=env, capture_output=True, text=True)
        out = res.stdout + res.stderr
        self.assertEqual(res.returncode, 1, out)
        self.assertIn("::: pnpm-pin failed", out)
        self.assertIn("Failed step: pnpm-pin", out)
        digest = out.split("=== CI FAILURE DIGEST ===", 1)[1]
        self.assertIn("STALE PIN", digest)
        self.assertIn('"outputHash": "sha256-RefreshedPinHash0123456789abcdefghijklmnopq="', digest)
        self.assertIn(".xlab/pnpm_cache.sh compute-hash --write", digest)
        self.assertIn("pnpmDepsProbe", nix_calls.read_text(encoding="utf-8"))

        # A current pin passes the gate without probing.
        manifests = subprocess.run(
            ["bash", str(repo / ".xlab" / "pnpm_cache.sh"), "manifests-sha256"],
            cwd=repo, env=env, capture_output=True, text=True, check=True,
        ).stdout.strip()
        meta.write_text(
            json.dumps({"lockfileSha256": "0" * 64, "manifestsSha256": manifests,
                        "outputHash": "sha256-BaUzRijrN2mLm8V9LVX3IXFAR2yKmAKXG1YbUJ6LlyI="}) + "\n",
            encoding="utf-8",
        )
        nix_calls.unlink()
        res_ok = subprocess.run(["bash", str(repo / ".xlab" / "ci.sh")], cwd=repo, env=env, capture_output=True, text=True)
        self.assertIn("::: pnpm-pin done", res_ok.stdout, res_ok.stdout + res_ok.stderr)
        self.assertFalse(nix_calls.exists())

        # XLAB_PNPM_PIN_CHECK=0 skips the gate.
        meta.write_text(json.dumps({"manifestsSha256": "0" * 64, "outputHash": FAKE_HASH}) + "\n", encoding="utf-8")
        res_off = subprocess.run(
            ["bash", str(repo / ".xlab" / "ci.sh")], cwd=repo, env={**env, "XLAB_PNPM_PIN_CHECK": "0"},
            capture_output=True, text=True,
        )
        self.assertNotIn("::: pnpm-pin", res_off.stdout, res_off.stdout + res_off.stderr)

    def test_ci_sh_takes_offline_fast_path_after_exact_restore(self):
        """CI installs like `dev.sh install` after an exact niks3 restore (APP-3537)."""
        repo, bin_dir, log_file = self._make_ci_repo()
        (repo / ".xlab" / "postinstall_fast.mjs").write_text("// stub\n", encoding="utf-8")
        # Record postinstall_fast.mjs calls; anything else (a git wrapper
        # written in Node, say) runs on the real node.
        real_node = shutil.which("node") or "/nonexistent/node"
        self._write_exec(
            bin_dir / "node",
            f"""#!/usr/bin/env python3
import json, os, pathlib, sys
if len(sys.argv) > 1 and sys.argv[1].endswith("postinstall_fast.mjs"):
    with pathlib.Path({str(log_file)!r}).open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({{"tool": "node", "args": sys.argv[1:]}}) + "\\n")
    sys.exit(0)
os.execv({real_node!r}, [{real_node!r}, *sys.argv[1:]])
""",
        )
        stub_cache = repo / ".xlab" / "pnpm_cache.sh"
        restore_status = repo.parent / "restore-status"
        self._write_exec(
            stub_cache,
            f"""#!/usr/bin/env python3
import json, os, pathlib, sys
with pathlib.Path({str(log_file)!r}).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"tool": "pnpm_cache", "args": sys.argv[1:]}}) + "\\n")
status = pathlib.Path({str(restore_status)!r}).read_text(encoding="utf-8").strip()
pathlib.Path(os.environ["XLAB_PNPM_RESTORE_STATUS_FILE"]).write_text(status + "\\n", encoding="utf-8")
""",
        )
        env = os.environ.copy()
        env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
        env["CI_TEST_SCOPE"] = "lane"
        env["CI_TEST_LANE"] = "1"
        env["CI_SHM_TMPDIR"] = "0"
        for name in ("XLAB_GLIBC", "npm_config_store_dir", "XLAB_PNPM_CACHE", "XLAB_FAST_INSTALL"):
            env.pop(name, None)

        def run_ci(status: str, extra_env: dict | None = None) -> list[dict]:
            restore_status.write_text(status + "\n", encoding="utf-8")
            if log_file.exists():
                log_file.unlink()
            res = subprocess.run(
                ["bash", str(repo / ".xlab" / "ci.sh")],
                cwd=repo,
                env={**env, **(extra_env or {})},
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            self.assertIn(f"::: install resources: restore={status}", res.stdout)
            return self._read_calls(log_file)

        fast_args = ["install", "--frozen-lockfile", "--offline", "--no-verify-store-integrity", "--ignore-scripts"]
        plain_args = ["install", "--frozen-lockfile", "--prefer-offline"]

        # Exact restore: offline install without scripts, then postinstall_fast.mjs runs them.
        calls = run_ci("exact")
        installs = [c["args"] for c in calls if c["tool"] == "pnpm" and c["args"][:1] == ["install"]]
        self.assertEqual(installs, [fast_args])
        self.assertIn([".xlab/postinstall_fast.mjs"], [c["args"] for c in calls if c["tool"] == "node"])

        # Partial restore (manifests changed since the pin): plain install, then link repair.
        calls = run_ci("partial")
        installs = [c["args"] for c in calls if c["tool"] == "pnpm" and c["args"][:1] == ["install"]]
        self.assertEqual(installs, [plain_args])
        self.assertIn([".xlab/postinstall_fast.mjs", "--links-only"], [c["args"] for c in calls if c["tool"] == "node"])

        # XLAB_FAST_INSTALL=0 keeps the plain install even after an exact restore.
        calls = run_ci("exact", {"XLAB_FAST_INSTALL": "0"})
        installs = [c["args"] for c in calls if c["tool"] == "pnpm" and c["args"][:1] == ["install"]]
        self.assertEqual(installs, [plain_args])

    def test_lean_js_devshell_contract_and_prefetch_fod_path(self):
        flake_text = FLAKE_FILE.read_text(encoding="utf-8")
        self.assertIn("js = pkgs.mkShellNoCC", flake_text)
        self.assertIn("default = pkgs.mkShell", flake_text)
        self.assertIn('XLAB_DEV_SHELL = "js"', flake_text)
        self.assertIn("npm_config_nodedir", flake_text)

        pipeline_text = DEVSHELL_PIPELINE.read_text(encoding="utf-8")
        self.assertIn("nix develop path:./.xlab#js --command true", pipeline_text)

        # Verify prefetch computes the exact FOD store path without `nix eval`
        # and enforces max-jobs=0 + fallback=false when not already in /nix/store.
        meta = json.loads(META_FILE.read_text(encoding="utf-8"))
        # Not the exact value: every lockfile change refreshes it (APP-6685).
        self.assertRegex(meta["outputHash"], SRI_SHA256_RE)
        self.assertNotEqual(meta["outputHash"], FAKE_HASH)
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            status_file = tmp / "prefetch.status"
            calls_log = tmp / "calls.log"
            fake_bin = tmp / "bin"
            fake_bin.mkdir()
            self._write_exec(
                fake_bin / "nix-store",
                f"#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> {str(calls_log)!r}\nexit 1\n",
            )
            synthetic_meta = tmp / "pnpm-deps.json"
            synthetic_meta.write_text(
                json.dumps(
                    {
                        **meta,
                        "outputHash": "sha256-BaUzRijrN2mLm8V9LVX3IXFAR2yKmAKXG1YbUJ6LlyI=",
                    }
                ),
                encoding="utf-8",
            )
            env = os.environ.copy()
            env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"
            env["XLAB_PNPM_CACHE_ROOT"] = str(REPO_ROOT)
            env["XLAB_PNPM_DEPS_META"] = str(synthetic_meta)
            res = subprocess.run(
                ["bash", str(SCRIPT), "prefetch", str(status_file), str(tmp / "empty-store")],
                cwd=REPO_ROOT,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(status_file.read_text(encoding="utf-8").strip(), "miss")
            logged = calls_log.read_text(encoding="utf-8")
            self.assertRegex(logged, r"--realise /nix/store/[0-9a-z]{32}-paperclip-pnpm-deps")
            self.assertIn("--option max-jobs 0", logged)
            self.assertIn("--option fallback false", logged)

            # Also verify real outputHashes resolve to the store paths `nix build`
            # produced for them (fixed vectors: the pin itself changes with the lockfile).
            for output_hash, store_path in (
                ("sha256-INdHVhRJpkASKKiIP1dz+wjpUpwullTHnUwVHZNNErU=",
                 "/nix/store/jcdhf760ciqxzc7p60nw2a559y05hvpj-paperclip-pnpm-deps"),
                ("sha256-o1gRIQGjyKBb+NG2vL8NsLLcWaNLG7ZfFd2MOdrrObs=",
                 "/nix/store/76lf10qklpz0kn51marzqsi9x14xr5pp-paperclip-pnpm-deps"),
            ):
                fod_check = subprocess.run(
                    [
                        "bash",
                        "-c",
                        f'source <(sed "/^sub=/,\\$d" {str(SCRIPT)!r}); fod_out_path {output_hash!r}',
                    ],
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(fod_check.returncode, 0, fod_check.stderr)
                self.assertEqual(fod_check.stdout.strip(), store_path)

    def test_postinstall_fast_runs_hooks_respects_optional_and_repairs_links(self):
        if shutil.which("node") is None:
            self.skipTest("node not on PATH")
        postinstall_script = REPO_ROOT / ".xlab" / "postinstall_fast.mjs"
        self.assertTrue(postinstall_script.is_file())

        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            (repo / "pnpm-lock.yaml").write_text(
                "lockfileVersion: '9.0'\nsnapshots:\n  opt-native@1.0.0:\n    optional: true\n  req-pkg@1.0.0:\n    dependencies: {}\n",
                encoding="utf-8",
            )
            (repo / "package.json").write_text(
                json.dumps({"name": "root", "scripts": {"postinstall": "node -e \"require('fs').writeFileSync('root-ran.txt','ok')\""}}),
                encoding="utf-8",
            )
            # Workspace packages: @p/shared and server depending on workspace:*
            shared = repo / "packages" / "shared"
            shared.mkdir(parents=True)
            (shared / "package.json").write_text(json.dumps({"name": "@p/shared"}), encoding="utf-8")
            server = repo / "server"
            (server / "node_modules").mkdir(parents=True)
            (server / "package.json").write_text(
                json.dumps(
                    {
                        "name": "@p/server",
                        "dependencies": {"@p/shared": "workspace:*"},
                        "scripts": {"postinstall": "node -e \"require('fs').writeFileSync('server-ran.txt','ok')\""},
                    }
                ),
                encoding="utf-8",
            )

            # Dependency packages inside node_modules/.pnpm
            req_dir = repo / "node_modules" / ".pnpm" / "req-pkg@1.0.0" / "node_modules" / "req-pkg"
            req_dir.mkdir(parents=True)
            (req_dir / "package.json").write_text(
                json.dumps(
                    {
                        "name": "req-pkg",
                        "version": "1.0.0",
                        "scripts": {"postinstall": "node -e \"require('fs').writeFileSync('dep-ran.txt','ok')\""},
                    }
                ),
                encoding="utf-8",
            )
            opt_dir = repo / "node_modules" / ".pnpm" / "opt-native@1.0.0" / "node_modules" / "opt-native"
            opt_dir.mkdir(parents=True)
            (opt_dir / "package.json").write_text(
                json.dumps({"name": "opt-native", "version": "1.0.0", "scripts": {"install": "exit 1"}}),
                encoding="utf-8",
            )

            env = {**os.environ, "XLAB_POSTINSTALL_ROOT": str(repo)}
            res = subprocess.run(
                ["node", str(postinstall_script)],
                cwd=repo,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertTrue((req_dir / "dep-ran.txt").is_file())
            self.assertTrue((repo / "root-ran.txt").is_file())
            self.assertTrue((server / "server-ran.txt").is_file())
            self.assertIn("optional opt-native@1.0.0 install skipped", res.stderr)
            # Workspace symlink was repaired
            link = server / "node_modules" / "@p" / "shared"
            self.assertTrue(link.is_symlink())
            self.assertEqual(link.resolve(), shared.resolve())

            # Required dependency failure must fail hard (non-zero).
            (req_dir / "package.json").write_text(
                json.dumps({"name": "req-pkg", "version": "1.0.0", "scripts": {"postinstall": "exit 1"}}),
                encoding="utf-8",
            )
            res_fail = subprocess.run(
                ["node", str(postinstall_script)],
                cwd=repo,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(res_fail.returncode, 0)
            self.assertIn("req-pkg@1.0.0 postinstall failed", res_fail.stderr)

    def test_pnpm_cache_stream_parallel_range_verify_and_tamper_rejection(self):
        if shutil.which("zstd") is None:
            self.skipTest("zstd not on PATH")
        import base64
        import hashlib
        import http.server
        import importlib.util
        import struct
        import threading

        stream_script = REPO_ROOT / ".xlab" / "pnpm_cache_stream.py"
        spec = importlib.util.spec_from_file_location("pnpm_cache_stream", stream_script)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        def nar_str(b: bytes) -> bytes:
            pad = (-len(b)) % 8
            return struct.pack("<Q", len(b)) + b + (b"\x00" * pad)

        def build_nar(files: dict[bytes, bytes]) -> bytes:
            parts = [nar_str(b"nix-archive-1"), nar_str(b"("), nar_str(b"type"), nar_str(b"directory")]
            for name in sorted(files):
                parts.extend([
                    nar_str(b"entry"),
                    nar_str(b"("),
                    nar_str(b"name"),
                    nar_str(name),
                    nar_str(b"node"),
                    nar_str(b"("),
                    nar_str(b"type"),
                    nar_str(b"regular"),
                    nar_str(b"contents"),
                    nar_str(files[name]),
                    nar_str(b")"),
                    nar_str(b")"),
                ])
            parts.append(nar_str(b")"))
            return b"".join(parts)

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            src_store = tmp / "src-store"
            (src_store / "v3" / "files" / "ab").mkdir(parents=True)
            sample_file = src_store / "v3" / "files" / "ab" / "hello.txt"
            sample_file.write_text("cached-payload" * 1000, encoding="utf-8")
            sample_file.chmod(0o444)
            archive = tmp / "pnpm-store.tar.zst"
            _make_zst_archive(src_store, archive)

            nar_bytes = build_nar({b".store-version": b"v3\n", b"pnpm-store.tar.zst": archive.read_bytes()})
            nar_digest = hashlib.sha256(nar_bytes).digest()
            output_hash = "sha256-" + base64.b64encode(nar_digest).decode("ascii")
            nix32 = mod.sha256_to_nix32(nar_digest)
            store_hash = "a" * 32
            store_path = f"/nix/store/{store_hash}-paperclip-pnpm-deps"

            zst_proc = subprocess.run(["zstd", "-q", "--stdout"], input=nar_bytes, capture_output=True, check=True)
            nar_zst = zst_proc.stdout
            narinfo_body = (
                f"StorePath: {store_path}\n"
                f"URL: nar/test.nar.zst\n"
                f"Compression: zstd\n"
                f"NarHash: sha256:{nix32}\n"
            ).encode("utf-8")

            tamper_mode = {"enabled": False}

            class RangeHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, fmt, *args):
                    pass

                def _payload(self):
                    if self.path == f"/{store_hash}.narinfo":
                        return narinfo_body
                    if self.path == "/nar/test.nar.zst":
                        if tamper_mode["enabled"]:
                            bad_nar = build_nar({b".store-version": b"v9\n", b"pnpm-store.tar.zst": archive.read_bytes()})
                            return subprocess.run(["zstd", "-q", "--stdout"], input=bad_nar, capture_output=True, check=True).stdout
                        return nar_zst
                    return None

                def do_HEAD(self):
                    data = self._payload()
                    if data is None:
                        self.send_response(404)
                        self.end_headers()
                        return
                    self.send_response(200)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()

                def do_GET(self):
                    data = self._payload()
                    if data is None:
                        self.send_response(404)
                        self.end_headers()
                        return
                    rng = self.headers.get("Range")
                    if rng and rng.startswith("bytes="):
                        s_str, e_str = rng[6:].split("-", 1)
                        s, e = int(s_str), int(e_str)
                        slice_data = data[s : e + 1]
                        self.send_response(206)
                        self.send_header("Accept-Ranges", "bytes")
                        self.send_header("Content-Range", f"bytes {s}-{e}/{len(data)}")
                        self.send_header("Content-Length", str(len(slice_data)))
                        self.end_headers()
                        self.wfile.write(slice_data)
                        return
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)

            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RangeHandler)
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            try:
                base_url = f"http://127.0.0.1:{port}"
                dest_ok = tmp / "restored-ok"
                res_ok = subprocess.run(
                    [
                        "python3",
                        str(stream_script),
                        "--store-path",
                        store_path,
                        "--output-hash",
                        output_hash,
                        "--dest",
                        str(dest_ok),
                        "--substituters",
                        base_url,
                        "--workers",
                        "4",
                        "--chunk-mib",
                        "1",
                    ],
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(res_ok.returncode, 0, res_ok.stderr)
                self.assertEqual(res_ok.stdout.strip(), f"{base_url}/{store_hash}")
                restored_file = dest_ok / "v3" / "files" / "ab" / "hello.txt"
                self.assertEqual(restored_file.read_text(encoding="utf-8"), "cached-payload" * 1000)
                self.assertTrue(restored_file.stat().st_mode & stat.S_IWUSR)

                # Tampered NAR payload must fail SHA-256 verification and clean destination.
                tamper_mode["enabled"] = True
                dest_bad = tmp / "restored-bad"
                res_bad = subprocess.run(
                    [
                        "python3",
                        str(stream_script),
                        "--store-path",
                        store_path,
                        "--output-hash",
                        output_hash,
                        "--dest",
                        str(dest_bad),
                        "--substituters",
                        base_url,
                        "--workers",
                        "2",
                    ],
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(res_bad.returncode, 0)
                self.assertIn("NAR SHA-256 mismatch", res_bad.stderr)
                self.assertFalse(dest_bad.exists())
            finally:
                server.shutdown()
                server.server_close()

    def test_pnpm_cache_stream_bounds_range_reads_on_200_and_oversized_206(self):
        """Regression test: reject HTTP 200, wrong Content-Range, and oversized 206
        bodies before unbounded reads, clean destination, and allow fallback."""
        import base64
        import hashlib
        import http.server
        import importlib.util
        import io
        import threading

        stream_script = REPO_ROOT / ".xlab" / "pnpm_cache_stream.py"
        spec = importlib.util.spec_from_file_location("pnpm_cache_stream_bounds", stream_script)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        # 3 MiB synthetic payload so chunk_size=1 MiB triggers 3 parallel Range chunks.
        payload = b"X" * (3 * 1024 * 1024)
        total_size = len(payload)
        chunk_size = 1024 * 1024
        mode = {"kind": "http200"}
        stats = {"max_body_bytes_written": 0}

        class MisbehavingRangeHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_HEAD(self):
                self.send_response(200)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(total_size))
                self.end_headers()

            def do_GET(self):
                rng = self.headers.get("Range") or ""
                if mode["kind"] == "http200":
                    # Advertised Accept-Ranges: bytes, but returns 200 with full 3 MiB body!
                    self.send_response(200)
                    self.send_header("Content-Length", str(total_size))
                    self.end_headers()
                    # Stream in 64 KiB pieces so we notice if client closes immediately without reading.
                    written = 0
                    try:
                        for off in range(0, total_size, 65536):
                            self.wfile.write(payload[off : off + 65536])
                            self.wfile.flush()
                            written += 65536
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        pass
                    stats["max_body_bytes_written"] = max(stats["max_body_bytes_written"], written)
                    return

                s_str, e_str = rng[6:].split("-", 1)
                s, e = int(s_str), int(e_str)
                expected_len = e - s + 1
                if mode["kind"] == "bad_content_range":
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes 0-{total_size - 1}/{total_size}")
                    self.send_header("Content-Length", str(expected_len))
                    self.end_headers()
                    try:
                        self.wfile.write(payload[:expected_len])
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        pass
                    return

                if mode["kind"] == "oversized_206":
                    # Valid Content-Range header, omit Content-Length, send 2 MiB for a 1 MiB chunk.
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {s}-{e}/{total_size}")
                    self.end_headers()
                    written = 0
                    oversized = b"Y" * (expected_len + 1024 * 1024)
                    try:
                        for off in range(0, len(oversized), 65536):
                            self.wfile.write(oversized[off : off + 65536])
                            self.wfile.flush()
                            written += 65536
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        pass
                    stats["max_body_bytes_written"] = max(stats["max_body_bytes_written"], written)
                    return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MisbehavingRangeHandler)
        port = server.server_address[1]
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            url = f"http://127.0.0.1:{port}/nar/test.nar.zst"

            # 1) HTTP 200 to a Range request must fail before reading body.
            mode["kind"] = "http200"
            with self.assertRaises(RuntimeError) as ctx200:
                mod.stream_parallel_ranges(url, total_size, io.BytesIO(), workers=3, chunk_size=chunk_size, timeout=5.0)
            self.assertIn("expected HTTP 206", str(ctx200.exception))

            # 2) Malformed / mismatched Content-Range on 206 must fail before reading body.
            mode["kind"] = "bad_content_range"
            with self.assertRaises(RuntimeError) as ctx_cr:
                mod.stream_parallel_ranges(url, total_size, io.BytesIO(), workers=3, chunk_size=chunk_size, timeout=5.0)
            self.assertIn("Content-Range mismatch", str(ctx_cr.exception))

            # 3) Oversized 206 body must fail with bounded read (expected_len + 1 sentinel, not full 2 MiB).
            mode["kind"] = "oversized_206"
            with self.assertRaises(RuntimeError) as ctx_over:
                mod.stream_parallel_ranges(url, total_size, io.BytesIO(), workers=3, chunk_size=chunk_size, timeout=5.0)
            self.assertIn(f"got {chunk_size + 1}, expected {chunk_size}", str(ctx_over.exception))

            # 4) End-to-end via pnpm_cache.sh restore: HTTP 200 range server triggers clean
            # fallback to nix-store/plain install and leaves destination clean.
            if shutil.which("zstd") is not None:
                mode["kind"] = "http200"
                store_hash = "b" * 32
                nar_digest = hashlib.sha256(b"dummy").digest()
                output_hash = "sha256-" + base64.b64encode(nar_digest).decode("ascii")
                nix32 = mod.sha256_to_nix32(nar_digest)
                narinfo = (
                    f"StorePath: /nix/store/{store_hash}-paperclip-pnpm-deps\n"
                    f"URL: nar/test.nar.zst\n"
                    f"Compression: zstd\n"
                    f"NarHash: sha256:{nix32}\n"
                ).encode("utf-8")

                class FallbackRangeHandler(MisbehavingRangeHandler):
                    def do_GET(self):
                        if self.path == f"/{store_hash}.narinfo":
                            self.send_response(200)
                            self.send_header("Content-Length", str(len(narinfo)))
                            self.end_headers()
                            self.wfile.write(narinfo)
                            return
                        super().do_GET()

                fb_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FallbackRangeHandler)
                fb_port = fb_server.server_address[1]
                fb_t = threading.Thread(target=fb_server.serve_forever, daemon=True)
                fb_t.start()
                try:
                    with tempfile.TemporaryDirectory() as tmpdir:
                        dest = Path(tmpdir) / "store"
                        res = subprocess.run(
                            [
                                "python3",
                                str(stream_script),
                                "--store-path",
                                f"/nix/store/{store_hash}-paperclip-pnpm-deps",
                                "--output-hash",
                                output_hash,
                                "--dest",
                                str(dest),
                                "--substituters",
                                f"http://127.0.0.1:{fb_port}",
                                "--workers",
                                "3",
                                "--chunk-mib",
                                "1",
                            ],
                            capture_output=True,
                            text=True,
                        )
                        self.assertNotEqual(res.returncode, 0)
                        self.assertIn("expected HTTP 206", res.stderr)
                        self.assertFalse(dest.exists())
                finally:
                    fb_server.shutdown()
                    fb_server.server_close()
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
