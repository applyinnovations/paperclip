"""Unit tests for .xlab/pnpm_cache.sh, .xlab/pnpm-deps.json, and .tekton/devshell-cache.yaml (APP-3404)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT = REPO_ROOT / ".xlab" / "pnpm_cache.sh"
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


if __name__ == "__main__":
    unittest.main()
