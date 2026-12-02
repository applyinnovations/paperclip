# Replace import keeps an agent's instruction bundle binding

- Branch: `APP-1688-bug-paperclip-bootstrap-make-apply-apply-all-strips-live-agent-instruction-bundles-role-instructions-not-loaded` ([#204](https://github.com/applyinnovations/paperclip/pull/204))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

A `replace` import updated each existing agent with the package's `adapterConfig`, which has no instruction bundle keys, and wrote them back only once the bundle materialized. A changed AGENTS.md makes materialization fail (the entry must go through the canonical revision API), so every agent was left with no `instructionsFilePath` and ran without its role instructions (`instructionsChars: 0`, APP-1688). The update in `server/src/services/company-portability.ts` now keeps the existing bundle keys unless the import sets its own; a successful materialization still replaces them. Regression test in `server/src/__tests__/company-portability.test.ts`.

Lifecycle: nothing in it is xlab-specific, so it is offered upstream as one PR after merge and the upstream PR is linked here. When upstream ships an equivalent (a replace import that never clears an agent's instruction bundle binding), drop this record and the patch.
