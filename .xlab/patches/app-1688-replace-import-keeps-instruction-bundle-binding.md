# Replace import keeps an agent's instruction bundle binding

- Branch: `APP-1688-bug-paperclip-bootstrap-make-apply-apply-all-strips-live-agent-instruction-bundles-role-instructions-not-loaded` ([#204](https://github.com/applyinnovations/paperclip/pull/204))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

A `replace` import updated each existing agent with the package's `adapterConfig`, which has no instruction bundle keys, and wrote them back only once the bundle materialized. A changed AGENTS.md makes materialization fail (the entry must go through the canonical revision API), so every agent was left with no `instructionsFilePath` and ran without its role instructions (`instructionsChars: 0`, APP-1688). When materialization fails, the import now puts the agent's previous bundle keys back, unless the imported config sets its own. A successful materialization is unchanged.

## Footprint

| File | Kind | What |
| --- | --- | --- |
| `server/src/services/import-instructions-binding.ts` | fork-only, new | `restoreInstructionsBundleBinding` and the bundle key list |
| `server/src/__tests__/import-instructions-binding.test.ts` | fork-only test file | Restore, no-op and missing-agent cases, plus a `replace` `importBundle` whose materialization is refused, asserting the persisted config keeps the previous binding and the imported settings |
| `server/src/services/company-portability.ts` | upstream | One appended import line, and one call line inside the existing materialization `catch` for updated agents |

No upstream test file is edited: the restore runs only on the failure path, so the existing import tests see the same updates as before.

Lifecycle: nothing in it is xlab-specific, so it is offered upstream as one PR after merge and the upstream PR is linked here. When upstream ships an equivalent (a replace import that never clears an agent's instruction bundle binding), delete the two new files, the two lines and this record.
