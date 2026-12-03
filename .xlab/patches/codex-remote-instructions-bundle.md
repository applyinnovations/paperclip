# codex_local syncs the whole instructions bundle to remote targets

- Branch: `fix/codex-remote-instructions-bundle`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic remote Codex fix

A remote (sandbox) Codex run only got AGENTS.md prepended to its prompt, with "resolve relative references from" a host path that does not exist in the sandbox, so files AGENTS.md refers to (ETHOS.md, skills) were unreachable. The instructions directory is now synced as its own asset (like claude_local's prompt bundle) and the prompt names the synced location. Local runs unchanged
