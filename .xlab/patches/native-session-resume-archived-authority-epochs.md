# `native-session-resume` reads archived authority epochs from the continuity archive

- Branch: `APP-1766-first-pinned-green-master-checkpoint-agy-acp-1-5-19-60-patch-drop-and-replace-audit` ([#255](https://github.com/applyinnovations/paperclip/pull/255))
- Upstream status: Not yet offered; upstream test bug, upstream candidate
- Disposition: upstream-pr

Upstream #19373 (`36643d937`, "retire finished owners whose continued turn rotated authority") added `authority-epochs` to `NATIVE_CONTINUITY_STATE_ENTRIES` in `server/src/services/native-runtime/native-session-root-entries.ts`. A continuity break now moves it into `continuity-breaks/<archive>/authority-epochs` with the rest of the retired session (`moveNativeContinuityState` in `native-session-executor.ts`). The "archives a damaged prior epoch" case in upstream's `native-session-resume.test.ts` still read `<root>/authority-epochs`, while the assertions after it already read `runner/` and `codex-home/` from the continuity archive. So it fails with `ENOENT … scandir '…/authority-epochs'`.

Upstream CI doesn't run this case: it is gated on a built `paperclip-runnerd`, which upstream's server shards don't restore. Our test-full lanes build runnerd in the same pod, so it runs and fails (`test-full-app1766-bxw8m`, `pr-test-full-47qzz`, APP-1766). Upstream `master` still has the old lines as of 2026-12-05.

Test-only change: the case now reads the epoch and its `runner-state.json` from the continuity archive, and asserts that `<root>/authority-epochs` is gone. No product code changes.

Offer the change upstream; drop this record when upstream fixes the test.
