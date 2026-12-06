# Shared approvals App and `github.approvals.token`

- Branch: `feat/APP-34-approvals-token`
- Upstream status: Not yet offered
- Disposition: keep-minimal — the host keeps the approvals App key and hands plugins a scoped token; moving the key into the plugin would let the plugin forge the merge gate

A merge gate that agents cannot forge: one App separate from the company Apps (which agents act as) posts the `approval` status rulesets pin to its integration id. The host keeps its key; a plugin gets a token scoped to one operator-allowlisted repository of its company. A broken entry never stops startup. Used by the separately shipped GitHub plugin (applyinnovations/paperclip-plugin-github). Tokens carry `pull_requests: write` (APP-461, [#108](https://github.com/applyinnovations/paperclip/pull/108)) because GitHub refuses to label a pull request with `issues: write` alone, which the gate needs to put back a removed `sensitive` label. Extends `per-company-github-apps.md`
