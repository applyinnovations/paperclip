# Requested-file heuristic: ignore "build issue", "N-file" modifiers and dash clauses

- Branch: `APP-6805-paperclip-avoid-false-positive-file-deliverable-requirement-on-noun-modifier-build-issue-n-file-prose` ([#386](https://github.com/applyinnovations/paperclip/pull/386))
- Upstream status: Not yet offered; generic, upstream candidate (the heuristic's file exists upstream)
- Disposition: upstream-pr — generic false-positive fix in the native requested-file heuristic

`explicitlyRequestsFileOutputBySentence` (`server/src/services/native-runtime/native-deliverable-feedback.ts`) decides whether a task objective asks for a file, which makes `paperclip_finish(done)` require deliverable evidence. A coordination brief with no file output ("Close/cancel superseded build issue APP-3537 (...) — its full 8-file .ci/ ... change ... has already landed ...", APP-6796) was read as a file request and its `done` was rejected with `NativeDeliverableEvidenceError`. Three gaps combined:

- **Noun-modifier `build`.** `build` counted as a creation verb in `build issue`. It is now skipped when it directly modifies a CI noun (`issue`, `ticket`, `task`, `pipeline`, `run`, `job`, `step`, `check`, `log`, `stage`, `status`, `failure`, `error`, `cache`, `matrix`, singular or plural, space- or hyphen-joined). The noun then belongs to the preceding verb's object, so `Create a build pipeline config file` still requires a file.
- **Hyphenated compound modifiers.** `file` matched inside `8-file`, `single-file` and `multi-file`. File nouns preceded by `<letter or digit>-` no longer count as a requested object. `single file` (spaced) and named files such as `out-file.txt` are unchanged.
- **Dash clause breaks.** Clauses split only on `;`, `,` and `but`, so a verb before an em dash bound to nouns after it. An em dash (`—`) and a spaced en dash (` – `) now break clauses. An unspaced en dash, as in a range like `1–3`, does not.

Tests (`native-deliverable-feedback.test.ts`): the APP-6796 sentence and brief, with deployment names neutralised; `build issue`/`build pipeline`/`build-job`; `multi-file`/`single-file`; both dash forms. All ten fail before the fix. The new positive controls (`Build a CSV file`, `Create a report file`, `Create a build pipeline config file`, `Export the build log as a file`, `Write a multi-file summary as report.pdf`, a request after a dash) pass, and every existing case is unchanged.
