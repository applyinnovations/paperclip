# APP-738 / APP-786 / APP-816: Confine task assignment to assignment grants

- Branch: `APP-786-auth-agents-with-neither-assignment-grant-remain-default-open-for-unprotected-targets` ([#136](https://github.com/applyinnovations/paperclip/pull/136)); `APP-794-auth-workspace-writes-bypass-assignment-grant-confinement` ([#137](https://github.com/applyinnovations/paperclip/pull/137)); `APP-799-build-app-790-a-structured-log-line-for-denied-tasks-assign-decisions` ([#144](https://github.com/applyinnovations/paperclip/pull/144)); `APP-827-detection-log-and-alert-on-denied-project-workspace-writes` ([#139](https://github.com/applyinnovations/paperclip/pull/139))
- Upstream status: Not yet offered; generic security fix, upstream candidate
- Disposition: upstream-pr — generic assignment-grant confinement (task assignment and project workspace writes) and its structured denial events; security fix, offer upstream as one PR. Any drop or replacement needs Security Watch and CTO sign-off
- Review-by: 2027-03-14

Confines `tasks:assign_scope`-only agents to their scope for every target
(APP-738), denies task assignment to standard agents holding neither
`tasks:assign` nor `tasks:assign_scope` (APP-786), and clarifies that creating
an unassigned task is not an assignment (APP-816). Supersedes #131.

## Footprint

Upstream tests whose agent self-assigns through native `create_task` without a grant. Each case grants `tasks:assign` with `grantTaskAssignment` under a `// Fork (app-786-deny-task-assignment-without-grant):` comment.

| File | Kind | What |
| --- | --- | --- |
| `server/src/services/heartbeat/runtime-selection.test.ts` | upstream | "preserves an interrupted in-flight v21 run session ..." (checkpoint `1aadbd1962a8`) |
| `server/src/services/native-runtime/paperclip-runner-tool-authority.test.ts` | upstream | "advertises run_paperclip_script by mode, ..." grants its script agent and deletes the grant in its cleanup (checkpoint `1aadbd1962a8`) |
| `server/src/services/native-runtime/native-session-resume.test.ts` | upstream | "upgrades an interrupted in-flight v21 run without repeating completed scriptToolReceipts ..." (checkpoint `1aadbd1962a8`) |

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### APP-794: Confine project workspace writes to assignment grants

Folded from `app-794-confine-project-workspace-writes.md` (APP-6890). Former upstream status: Not yet offered; generic security fix, upstream candidate Former disposition: `upstream-pr`.

Applies the assignment-grant confinement rule (`APP-786`) to
`project:write_workspace` endpoints so agents lacking `tasks:assign` or a
matching `tasks:assign_scope` grant cannot mutate project workspaces.

### Denied `tasks:assign` decisions emit a structured security event (APP-790/APP-799)

Folded from `app-799-build-app-790-a-structured-log-line-for-denied-tasks-assign-decisions.md` (APP-6890). Former upstream status: Not yet offered; upstream-relevant observability change Former disposition: `upstream-pr`.

A denied `tasks:assign` decision returned a 403 and logged nothing Loki could alert on. `assertCanAssignTasks`, which every assignment path goes through, now emits one `logger.warn` with `event: authz.tasks_assign.denied` and ids and enums only (company, actor, run, target assignee, issue, parent, project, reason, code, grant key), with no title, description, body or explanation. Ids are logged only when well formed (a UUID, or an opaque token for user ids); anything else is `null`. Field names match `authz.project_write_workspace.denied` (APP-827). Allowed decisions log nothing. The Loki alert lives in a separate deployment repository.

### APP-827: Log denied project workspace writes as a structured security event

Folded from `app-827-log-denied-project-workspace-writes.md` (APP-6890). Former upstream status: Not yet offered; generic security audit logging, upstream candidate Former disposition: `upstream-pr`.

Emits a structured security audit log event when `project:write_workspace` is
denied in `server/src/routes/projects.ts`, keeping header-supplied run IDs out
of the denial event.
