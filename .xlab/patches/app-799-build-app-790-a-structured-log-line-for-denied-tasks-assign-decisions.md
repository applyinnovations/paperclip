# Denied `tasks:assign` decisions emit a structured security event (APP-790/APP-799)

- Branch: `APP-799-build-app-790-a-structured-log-line-for-denied-tasks-assign-decisions` ([#144](https://github.com/applyinnovations/paperclip/pull/144))
- Upstream status: Not yet offered; upstream-relevant observability change
- Disposition: upstream-pr

A denied `tasks:assign` decision returned a 403 and logged nothing Loki could alert on. `assertCanAssignTasks`, which every assignment path goes through, now emits one `logger.warn` with `event: authz.tasks_assign.denied` and ids and enums only (company, actor, run, target assignee, issue, parent, project, reason, code, grant key), with no title, description, body or explanation. Ids are logged only when well formed (a UUID, or an opaque token for user ids); anything else is `null`. Field names match `authz.project_write_workspace.denied` (APP-827). Allowed decisions log nothing. The Loki alert lives in a separate deployment repository.
