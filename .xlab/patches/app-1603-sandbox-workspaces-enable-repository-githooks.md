# Sandbox workspaces enable the repository's own Git hooks (`.githooks`)

- Branch: `APP-1603-agent-workspaces-do-not-enable-repository-git-hooks-githooks-format-failures-reach-ci-instead-of-commit-time` ([#193](https://github.com/applyinnovations/paperclip/pull/193))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

A sandbox workspace's `.git` comes from a fresh host clone on every staging, so it never had `core.hooksPath`. A repository's commit-time checks (for example a `.githooks/pre-commit` that formats staged YAML) never ran for agents, and the failures showed up in CI about 20 minutes later. When the workspace root (a Git snapshot) or any staged managed project repository, nested ones included, has a `.githooks` directory on the host, the workspace `syncIn` operation now ends with one best-effort post-upload command. In the sandbox, each of those repositories with a real `.githooks` directory and no local `core.hooksPath` gets `core.hooksPath=.githooks`. A workspace without `.githooks` stages exactly as before (no extra command). The setting stays in the sandbox (`.git` is excluded from the copy-back; history returns as a bundle), so host-side Git never runs repository hooks.

## Footprint (`keep-minimal`)

The logic and its tests live in new files. Upstream's `sandbox-managed-runtime.test.ts` is unchanged.

| File | Kind | Why it stays |
| --- | --- | --- |
| `packages/adapter-utils/src/sandbox-repository-git-hooks.ts` | new | Command builder, managed-repository walk, host-side `.githooks` check |
| `packages/adapter-utils/src/sandbox-repository-git-hooks.test.ts` | new | Builder unit tests and staging integration tests (root repository, managed repositories without a root checkout, no hooks, copy-back) |
| `packages/adapter-utils/src/sandbox-managed-runtime.ts` | upstream | One import and two appended lines in `prepareSandboxManagedRuntime` after the remove-deleted-paths step. The workspace post-upload command list is a local inside that function's workspace-staging closure, it has no hook for extra commands, and the command must run after both extracts and the deletions, so it has to be appended there. |

Drop this record (`drop-on-upstream`) when upstream enables repository hooks in sandbox workspaces. Offer `sandbox-repository-git-hooks.ts` and the two-line call upstream.
