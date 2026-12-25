# GitHub managed connection

GitHub is a Paperclip Cloud-managed GitHub App connection with an advanced PAT
compatibility method. Cloud owns the fixed public OAuth callback and signed
webhook inbox; provider tokens are sealed to the enrolled instance and stored
only in its existing encrypted secret system.

## Catalog entries

**GitHub** connects an account for repository tools, Git, and `gh`, and opens
Access → Connect directly. **GitHub Code Review Bot** connects one agent to a
GitHub App for pull-request reviews and mentions, and opens Choose agent directly.
It is available by default in Connectors and does not require turning on
**Chat connectors** or any experimental setting. The legacy
`enableGitHubReviewBots` key is kept for compatibility only and is always on.

Both entries reuse the existing GitHub integrations. Bot endpoints retain the
`github` provider identity and existing setup, reconnect, and management URLs;
saved bot connections and drafts appear under GitHub Code Review Bot. GitHub
repository and MCP URLs still resolve to the ordinary GitHub tool connection.

## Bot instructions and triggers

Bot Settings uses the shared Markdown editor for common and event-specific
instructions. Type `/` and select a company skill to insert a saved skill link.
Common instructions accompany every admitted GitHub task; event-specific
instructions accompany that event. Selected skills are materialized for the run
and explicitly invoked by the native Runner, subject to existing tool and
isolation restrictions. The admitted configuration snapshot determines skill
selection for each wake, including queued events. GitHub messages, repository
content and other companies' skills cannot assign skills to the run.

Authorized @mentions remain available when **Run automatically** is on or off.
The switch in Settings reveals the PR and issue event checkboxes. Access lists
company members and external contributors separately. Author include/exclude filters
in Settings control whose activity starts automatic work; there is no per-person
automatic-run switch. Automatic events still require an authorized author and an
enabled event. Legacy `people[].automaticReviews` values are accepted but ignored.
External contributors additionally need **Allow automatic runs for external contributors**.
Their restricted guest profile and sponsor requirements are unchanged.

The passing-score number field accepts a whole number from 1 to 5, defaulting to 5.
Paperclip publishes a successful **Paperclip Review** check only after a complete
assessment of the current commit meets the threshold; lower scores fail and
incomplete assessments require action. To block merging, separately require this
check from the dedicated App in GitHub branch protection or a ruleset. A new head
commit needs its own check. Report-only mode publishes a neutral conclusion, which
GitHub can accept for a required check; it does not enforce a score requirement.
This includes incomplete assessments and failed runs: their checks remain neutral
and explain the failure without presenting a passing assessment.
A passing score does not formally approve a PR. **Approvals and change requests**
contains those optional agent permissions. Scheduling filters, ignored files,
and inline-comment options have separate disclosures. The header shows the App
identity, copyable mention, avatar download, and GitHub branding settings.

Published review summaries use the GitHub bot's display name in their heading.
The check name remains **Paperclip Review**. Multiple bots can review the same
PR through separate GitHub Apps: each keeps its own task, summary, findings, and
check. Check updates match both the App ID and the endpoint/PR/commit identity.
Repository branch rules decide separately which App's check is required to merge.

## Self-hosted setup

The setup screen states the default access in one line, with **Change** for
other choices. **Continue to GitHub** on that screen starts the provider
handoff.

A self-hosted instance needs one Paperclip Cloud approval before its first
managed connection. After approval, setup returns to the connect screen and continues to
GitHub without another instance approval or a service restart.

If an unapproved enrollment link expires, return to setup and select
**Continue**. Paperclip asks the server for a valid link. The server reuses a
live pending enrollment or replaces an expired one; this does not revoke or
repeat an existing instance approval.

### Operator-owned GitHub App

A self-hosted operator can use their own GitHub App instead of enrolling with
Paperclip Cloud. The server reads the App private key from a file and mints a
one-hour installation access token for git, `gh` and checkouts; agents only
receive that token through the brokered launchers, never the key. Tokens are
cached per App installation and refreshed ten minutes before expiry. Tokens are
never logged.

There are two configuration forms. Use one of them, not both: if
`PAPERCLIP_GITHUB_APPS_FILE` and any `PAPERCLIP_GITHUB_APP_*` variable are both
set, the server refuses to start.

#### One App per company (recommended for several companies)

Give each company its own GitHub App, installed only on that company's
repositories. GitHub then sees a different bot identity per company, and
repository rules can tell companies apart (for example, a ruleset that lets
only one company's App bypass required reviews). Set
`PAPERCLIP_GITHUB_APPS_FILE` to a JSON file:

```json
{
  "apps": [
    {
      "companyId": "a9d886a3-e526-461c-95d6-d2d0d6b6c722",
      "appId": "5462605",
      "installationId": "175009740",
      "privateKeyFile": "/var/run/paperclip-github-apps/apply/private-key.pem",
      "webhookSecretFile": "/var/run/paperclip-github-apps/apply/webhook-secret",
      "repositories": ["xlab-deployments"]
    }
  ]
}
```

| Key | Required | Meaning |
| --- | --- | --- |
| `companyId` | yes | Paperclip company UUID. Each company appears at most once |
| `appId` | yes | GitHub App ID (string or integer). Each App appears at most once |
| `installationId` | yes | The App's installation on the company's account. Each appears at most once |
| `privateKeyFile` | yes | Absolute path to the App private key (PEM), e.g. a mounted secret |
| `webhookSecretFile` | no | Absolute path to the App webhook secret, for host-side webhook verification |
| `repositories` | no | Repository names (no owner) to scope each token to |

The file holds only IDs and paths. Keys and webhook secrets stay in their own
files. The server validates the file and reads every key and webhook secret at
startup. It refuses to start on any error: unreadable or invalid JSON, an
unknown key, a malformed ID, a company, App or installation listed twice, a
relative path, an unreadable or non-PEM private key, or an empty webhook
secret. The file is read once; restart the server after you change it. Key
files are read again whenever a token is minted, so a rotated key needs no
restart.

A company that is not in the file has no App. It falls through the identity
resolution order below exactly as before.

#### The shared approvals App (for merge-gate plugins)

The same file can name one more App, separate from every company App, whose
only job is posting gate results that repository rulesets can pin to its
integration id (a merge gate: an `approval` commit status posted when a
reviewer approves in Paperclip). Plugins with the `github.approvals.token`
capability call `ctx.githubApp.getApprovalsToken({ repository: "owner/name" })`
and receive an installation token scoped to that one repository, with
`statuses: write`, `pull_requests: write`, `issues: write` and `contents`,
`metadata: read`. They never receive the key or a JWT. The App and its
installation must grant all of these: GitHub refuses to mint a token that asks
for more than the installation accepted. `pull_requests: write` is what lets a
gate put a removed label back on a pull request; with only `issues: write`
GitHub answers `403 Resource not accessible by integration`.

```json
{
  "apps": [ ... ],
  "approvalsApp": {
    "appId": "123456",
    "installationId": "7890123",
    "owner": "my-org",
    "privateKeyFile": "/var/run/paperclip-github-approvals/private-key.pem",
    "companies": {
      "a9d886a3-e526-461c-95d6-d2d0d6b6c722": ["deployments", "infrastructure"],
      "0b6f3c0e-1c1d-4c39-9d43-6a3f9d1c2e01": ["web-app"]
    }
  }
}
```

`companies` is the operator's allowlist: a plugin acting for a company gets
tokens only for that company's repositories under `owner`; any other request
is refused and recorded in the activity log. `apps` may be omitted when the
file only names the approvals App. Unlike the company Apps, a broken
`approvalsApp` entry never stops the server: startup logs a warning and every
token request fails with a clear error, so a key-placement mistake can't take
Paperclip down. The approvals App's `appId` must differ from every company
App's.

#### One App for an allow-list of companies

| Variable | Meaning |
| --- | --- |
| `PAPERCLIP_GITHUB_APP_ID` | App ID |
| `PAPERCLIP_GITHUB_APP_INSTALLATION_ID` | Installation to mint tokens for |
| `PAPERCLIP_GITHUB_APP_PRIVATE_KEY_FILE` | Path to the App private key (PEM), e.g. a mounted secret |
| `PAPERCLIP_GITHUB_APP_COMPANY_IDS` | Comma-separated companies allowed to use it |
| `PAPERCLIP_GITHUB_APP_REPOSITORIES` | Optional repository names to scope each token to |

This form is unchanged. All allow-listed companies share one bot identity and
one token. A partial configuration, unreadable key or missing installation
fails closed when a token is needed; the server logs a warning at startup but
still starts. This form has no webhook secret.

#### Behaviour common to both forms

The App applies only to companies with no managed GitHub connection, and only
to runs whose trust policy allows GitHub credentials. Commits are attributed to
`<app-slug>[bot]`.

#### GitHub App permissions

Create each App with these repository permissions:

| Permission | Access | Used by |
| --- | --- | --- |
| Metadata | Read | Required by GitHub for every App |
| Contents | Read and write | Clone, fetch and push |
| Pull requests | Read and write | Open, update and review pull requests |
| Issues | Read and write | GitHub plugin: issue and comment sync (forthcoming) |
| Checks | Read | GitHub plugin: CI status on pull requests (forthcoming) |
| Commit statuses | Read | GitHub plugin: legacy CI status (forthcoming) |

Grant **Workflows** write only if agents must change `.github/workflows/`.
Install the App only on the company's own repositories (**Only select
repositories**).

#### Agent token profiles

Each agent has a GitHub token profile in `permissions.githubTokenProfile`.
Set it in the agent's `permissions` in `.paperclip.yaml`, or with
`PATCH /api/agents/{id}/permissions`. Only the board or the CEO can change it.

| Profile | Token permissions | Typical agents |
| --- | --- | --- |
| `write` (default) | All permissions of the installation | Engineers, release managers |
| `review` | Metadata, Contents, Checks, Commit statuses: read. Pull requests, Issues: write | Code reviewers |
| `read-only` | Metadata, Contents, Pull requests, Checks, Commit statuses: read. Issues: write | Verifiers |

Paperclip mints `review` and `read-only` tokens with GitHub's per-token
`permissions`. GitHub itself refuses writes that the profile does not allow.
For example, `git push` with a `review` token gets HTTP 403. Tokens are cached
per company, App installation and profile.

The installation must grant every permission a `review` or `read-only` token
requests. If it lacks one, GitHub refuses to mint the token with HTTP 422.
Paperclip then logs a `github_app_installation_permission_rejected` warning
with the company, installation, profile and requested permissions, and the
agent gets no token. To fix it, add the missing permission to the GitHub App's
repository permissions, then accept the permission update on the installation.

An agent with `review` or `read-only` gets only these App tokens. Personal and
dedicated connection tokens, company-secret tokens and server environment
tokens cannot be down-scoped, so Paperclip does not give them to the agent. If
the company has no App, the agent gets no GitHub credential. A value that is
not one of the three profiles is treated as `read-only`.

```yaml
agents:
  code-reviewer:
    permissions:
      githubTokenProfile: review
```

#### Webhooks (forthcoming GitHub plugin)

A Paperclip GitHub plugin will receive App webhooks and sync GitHub with
Paperclip. It is not available yet. When it is:

1. In the App settings, enable **Active** under **Webhook**.
2. Set the **Webhook URL** to
   `https://<paperclip-host>/api/plugins/<pluginId>/webhooks/<endpointKey>`.
   The plugin documents its `pluginId` and `endpointKey`.
3. Generate a random **Webhook secret**. Store it in a secret file and set
   `webhookSecretFile` for the App.
4. Subscribe to these events: **Pull request**, **Pull request review**,
   **Pull request review comment**, **Issues**, **Issue comment**, **Push**,
   **Check suite**, **Check run** and **Status**. The final list is set by the
   plugin.

The plugin never reads App private keys or webhook secrets. Plugins use these
host services, each behind its own capability:

- `ctx.githubApp.getInstallationToken()` (`github.app.token`) returns a
  short-lived installation token for the current invocation's company, or
  `null` when that company has no App. A request for any other company is
  denied.
- `ctx.githubApp.verifyWebhook({ headers, rawBody })`
  (`github.app.webhooks.verify`) checks `X-Hub-Signature-256` on the host
  against the App named by `X-GitHub-Hook-Installation-Target-ID`. It returns
  the App's company only when the signature is valid and the delivery is for
  the configured installation. The plugin must deduplicate on
  `X-GitHub-Delivery`, because a valid signature does not prevent replay.
- `ctx.githubApp.recordPushEvidence({ headers, rawBody })`
  (`github.push-provenance.record`) records GitHub's own `push` evidence
  (repository, ref, before and after SHAs, `forced`, `sender.login`,
  `sender.type`). The host re-verifies the
  signature and takes the company from the verified App. Redelivery is
  idempotent.
- `ctx.githubApp.listBranchUpdates({ repository, ref, afterSha?, cursor?, limit? })`
  (`github.push-provenance.read`) says which run updated a branch of the
  invocation's company. See "Push provenance" below.

### Push provenance

A run's managed `git` launcher reports each `git push` it makes to
`POST /runtime-tools/github/push-attempts`, using the run's GitHub capability.
The launcher reads the ref updates it actually sent (full SHAs) and the
remote's per-ref `ok`/`ng` report from git's own packet trace, written to a
private temporary file that is deleted afterwards. Company, run, agent and
originating issue come from the run's authentication and its `heartbeat_runs`
row, never from the request body. A ref the remote rejected is stored as
`failed` and never counts. A push that sends no update records nothing. The
report never changes the exit status of `git push`.

Each `before -> after` transition of a ref is one update record and each run's
report is one attempt record, stored company-scoped under the terminal
`github_push_provenance` provider key in `external_objects` (no foreign keys to
runs, so pruning a run cannot erase what it pushed, and `isTerminal: true` with
`nextRefreshAt: null` so background refresh never touches them).
`listBranchUpdates` works out each update's state when it is read:

| State | Meaning |
| --- | --- |
| `attempted` | One or more runs reported it; GitHub's evidence has not arrived. |
| `confirmed` | GitHub's evidence matches exactly one run's report. Only this state names a single `agentId`/`runId`/`issueId`. |
| `unattributed` | GitHub reported it and no run did. Examples: the web UI, the REST API, an unmanaged client, or a report that failed. |
| `ambiguous` | Two or more runs reported the same transition. All of them are listed in `pushers`. |

Every update evidenced by GitHub also carries `githubSenderLogin` and
`githubSenderType`: the `sender.login` and `sender.type` (`User`, `Bot`,
`Organization`, ...) of the first verified `push` delivery for that transition.
A later delivery never overwrites them. They are null before evidence arrives,
when the payload has no usable sender, and for evidence recorded before the
host stored senders. The sender is GitHub's account, not a Paperclip identity:
a gate may use a `User` sender to accept an `unattributed` human push, but a
null or `Bot` sender, or a login of one of the company's own agents, gives no
such assurance.

An update that GitHub has not evidenced yet also carries
`githubEvidenceRecovery`: `pending` while GitHub still keeps its `push`
delivery (three days after the update was first seen), so the update may still
become `confirmed` without anyone acting, and `expired` after that, when it never
can. The update then has to be pushed again from a Paperclip run. The field is
null once evidence has arrived. Older hosts omit it.

Pages are oldest first. `complete` is true only when `nextCursor` is null, and
there is no silent cap. A merge gate must treat anything short of a complete
read in which every relevant update is `confirmed` as pending, and must treat
every listed pusher as an implementer. Updates are never removed, so a later
push or force-push cannot erase an earlier one.

### Recovering lost deliveries

GitHub does not retry a failed webhook delivery, and a lost push report or
`push` delivery leaves an update `attempted` or `unattributed` for good. Both
recover on their own once Paperclip is healthy again:

- **The push report.** The launcher retries a report that got a server error,
  `429` or no answer, with backoff (1, 2, 4, 8, 16 and 32 seconds), while the
  run is still active. Any other rejection is final. It prints each retry and,
  if every retry fails, says that attribution for the push will stay pending.
- **GitHub's delivery.** For each App in the apps file that has a webhook
  secret, the server lists the App's deliveries from the last three days
  (`GET /app/hook/deliveries`). It asks GitHub to redeliver every delivery
  whose attempts all failed with a server error, `429` or no answer
  (`POST /app/hook/deliveries/{id}/attempts`). The redelivery comes back
  through the plugin's webhook signed by GitHub and is verified like the
  original, so only a GitHub-verified delivery ever confirms an update.
  Deliveries are deduplicated by their GUID (`X-GitHub-Delivery`): a GUID with
  a successful attempt is left alone, and a GUID that GitHub has already
  redelivered three times is logged as exhausted rather than retried. A sweep
  does nothing while the database does not answer. Sweeps run 30 seconds after
  startup, about 30 seconds after a GitHub delivery or push report fails on the
  server (backing off to every 15 minutes while the database is still down,
  and checking back 2 minutes after each redelivery), and every hour. The App
  JWT needs no extra permission.

A delivery older than three days cannot be redelivered; `listBranchUpdates`
reports such an update with `githubEvidenceRecovery: "expired"`.

## Identity resolution

Fresh setup does not reuse an archived personal connection found by name and
provider. It creates a separate application and connection with an available
name, such as `GitHub (2)`. The archived identity, credentials, grants, and
history stay unchanged. An explicit reconnect or application-targeted setup
continues the existing identity and requires its personal owner.

Every MCP call, `gh` invocation, native Git operation, checkout, health check,
and webhook binding uses the same order:

1. An active dedicated GitHub grant for the current agent.
2. The active personal GitHub grant owned by the run's `responsibleUserId`.
3. For automated work without a responsible user, a personal grant only when
   an existing standing delegation names the agent.
4. When no managed GitHub connection is configured for the company: a company
   `GITHUB_TOKEN`/`GH_TOKEN` secret for server-side checkouts, then the
   operator's own GitHub App (below), then the legacy server
   `GH_TOKEN`/`GITHUB_TOKEN`.

An unavailable or ambiguous managed identity fails visibly. It never falls
through to another person, an organization credential, or a legacy token.
Agent grants are company-scoped, have exactly one `subjectAgentId`, cannot be
organization defaults, and are installed only for that agent.

The connection installation is the credential owner's consent boundary. A
personal setup may target every agent or a selected set, and runtime resolution
considers only an enabled, active connection installed for the current agent.
Within that boundary, Paperclip treats the run's server-resolved
`responsibleUserId` as its credential principal, including for automated work;
agents cannot choose or spoof this field. The owner must still be an active
non-viewer company member at each use. A standing delegation is needed only
when a run genuinely has no responsible user.

## Credential lifecycle

The production, staging, and development GitHub Apps deliberately disable
user-to-server token expiration. The resulting long-lived access token is
checked with GitHub's `/user` endpoint every 30 days, together with installation
and repository summary refresh. Routine continuity requires no browser visit.

If GitHub returns an expiring access token and rotating refresh token instead,
Paperclip stores both encrypted and:

- refreshes at least one hour before access expiry;
- forces a rotation at least every 30 days while the instance is active;
- serializes refresh through the existing database refresh lease and compare-
  and-swap update;
- atomically advances both secret values before clearing the lease;
- retries one forced refresh after a provider `401`.

Only an unrecoverable provider invalidation marks a grant
`needs_reauthorization`. Installation removal or suspension is reported as an
installation-health failure, not as token expiry.

## Repository access

GitHub can return `403 Resource not accessible by integration` inside an MCP tool
error even when the connection itself is healthy. When the target repository belongs
to an account or organization where the Paperclip GitHub App is installed (or the
connected user's own personal account), a failed tool approval shows
**GitHub access needed** and **Manage GitHub access**, which opens that connection's
Permissions page. Check the connected account and the App's access to the intended
account and repository there. When a managed GitHub App write targets an external
organization or account outside the App's installations, Paperclip blocks approval
cards before asking the user to approve a doomed write and classifies runtime
integration `403` denials as `github_repo_outside_app_installations` instead of
`github_access_denied`. Suspended installations are preserved separately in the
snapshot (`suspendedInstallationOwnerLogins`) so writes targeting a suspended
organization classify as `github_app_installation_suspended` with explicit
unsuspend + Refresh access guidance instead of advising a fresh install. When an
installation webhook marks the owner snapshot incomplete (`bindingSync`), both
the pre-check and runtime `403` classification fall back to `github_access_denied`
until access is refreshed. Failed cards and agent continuation instructions explain
that refreshing access alone cannot grant write permission before the App is
installed on that organization, and advise posting directly on GitHub, using a
personal access token connection, or having an organization administrator install
the App and refresh access on the Permissions page before retrying.
The original provider error remains in the action's
error details and diagnostic record. Paperclip does not replay the write or hide
other working tools. Saved GitHub approval errors receive the same presentation.
The agent's continuation wake carries server-written next steps and tells it
not to retry until access is repaired. It must never automatically replay a
stored approval.
Deferred historical errors receive the same guidance as their saved cards.
Direct MCP calls and connection tests receive the same method-specific repair
steps. A GitHub provider denial is an MCP tool error result, not an HTTP
authentication failure for the gateway. Invalid gateway credentials still fail
authentication before any provider call.
Repair steps are attached after provider output passes content checks, so model
checks inspect the provider's text without treating Paperclip's own instructions
as untrusted output. Unsafe provider responses still fail those checks.

For an App connection's `create_repository`, the agent checks the intended
repository owner first. The authenticated GitHub username and the accounts
where the App is installed are separate. An organization installation does not
grant access to the user's personal repositories. Personal repository creation
needs App access to that personal account; organization creation needs App access
to that organization and the tool's `organization` argument. When the App is
installed on exactly one account, and its access snapshot identifies that
account as an organization, `create_repository` and `fork_repository` calls that omit `organization` use
that organization, because the personal account is unavailable. Paperclip fills
it in before policy, approval, and audit, so approval cards and test results
show the owner. An explicit owner is unchanged, and any other installation set
keeps GitHub's personal-account default. The agent must
keep the owner requested by the user. The user can choose the intended account
from **Add More Repos on GitHub**, then select **Refresh access**. If creation remains
unavailable, the user can create the repository on GitHub and give the App access,
then the agent continues with that repository. Token connections ask
the user to check token permissions and repository selection, then update or
replace that token. If the method is unavailable, the agent asks the user to
check the connection's authentication method. GitHub's text stays in the
untrusted result.

OAuth completion verifies `/user`, every page of `/user/installations`, and every
page of each installation's accessible repositories. Setup remains incomplete
until at least one installation and repository are available. Paperclip stores
the authenticated username and a grant-scoped display snapshot containing only
repository IDs, full names, installation IDs, and private-repository flags. GitHub stays authoritative:
this snapshot never authorizes repository access.

The permissions page shows repositories across authorized accounts by default.
Use the account filter and search to narrow the list. The list scrolls after
about ten rows and marks known private repositories with a lock. Configure on
GitHub opens the app account chooser so users can add or update organization
access. Refresh access after changing the selection. Older snapshots omit the
private flag until refreshed. If a legacy grant lacks its app chooser URL,
**Load GitHub configuration** refreshes access and recovers the app slug from
GitHub installation metadata. The page does not substitute a single-installation
settings URL for the account chooser.

The permissions page shows the authenticated GitHub account and the complete
accessible repository list. **Refresh access** reloads it from GitHub. Older
grants and grants invalidated by newer installation lifecycle events prompt for a
refresh instead of presenting a stale list. The page links to GitHub's
installation management page. Selected repositories are recommended; all-
repository access retains its warning.

Fresh local test-drives use production Paperclip Cloud. Instance enrollment
and provider enablement are separate: enrollment alone does not enable GitHub
OAuth. Production must advertise the `github.code` profile (see Cloud's
`docs/github-connector-deploy-bootstrap.md`). If it is unavailable, setup
preserves the sign-in intent and offers a retry instead of silently switching
to a personal access token. A successful retry preserves the chosen audience.

## GitHub Actions tools

Managed and PAT connections request `X-MCP-Toolsets: default,actions` for MCP
discovery and invocation. GitHub's default catalog excludes Actions; granting
Actions permissions alone does not expose workflow tools. Existing connections
can use **Refresh actions** after upgrading to discover the added tools.
The normal catalog, access, approval, and quarantine rules still apply.

To dispatch an existing workflow, use `actions_run_trigger` with
`method: "run_workflow"`, the repository owner and name, `workflow_id`, `ref`,
and any workflow `inputs`. The workflow must declare `workflow_dispatch`.
The GitHub App installation or fine-grained PAT needs **Actions: Read and
write** for the repository. App owners set that permission on the GitHub App
registration; installation owners must approve an increase before it takes
effect. Paperclip's action controls do not grant GitHub permissions.

The tool also supports rerunning and cancelling runs and deleting run logs.
It retains GitHub's destructive classification. Read tools include
`actions_list`, `actions_get`, and `get_job_logs`.

Provider references: [MCP toolset configuration](https://github.com/github/github-mcp-server/blob/main/docs/server-configuration.md)
and [workflow dispatch permissions](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event).

GitHub response reconciliation reads run status and request identity without
loading prompts, runtime profiles, results, or log excerpts. Request ownership
checks still use current company, agent, task, and accepted message provenance.
The run context projection retains `issueId`, `taskId`, `wakeCommentId`, and
`wakeCommentIds`; larger runtime data stays in its owning reads.

## Webhook delivery recovery

The Cloud connector authenticates the outer event batch before it processes
individual encrypted App deliveries. If an inner delivery cannot be decrypted
or fails its route binding check, the instance reports a failed delivery and
leaves it unacknowledged in Cloud. A local warning includes the authenticated
delivery ID and a fixed failure reason, without event contents or raw errors.
Other valid events in the batch can still finish and acknowledge independently.
Failed ciphertext never reaches the
GitHub webhook handler. The broker retains failed deliveries for retry under
its normal lease and retention policy; this does not recover a lost old key.

## Webhooks

For the shared GitHub account connector, Paperclip Cloud verifies
`X-Hub-Signature-256` against the exact bounded request
body before parsing, deduplicates by `X-GitHub-Delivery`, and persists a minimal
normalized event before returning `202`. Raw webhook payloads are discarded.
When registering an active binding, Paperclip sends the current user token only
inside the signed, payload-bound broker request so Cloud can verify access to
that exact installation; Cloud neither logs nor persists that proof token.
Deliveries fan out independently to every enrolled instance bound to the GitHub
installation and are sealed to each instance's public key.

The instance polls with backoff, stores a company-scoped idempotency receipt,
and acknowledges only successful applications. A merged pull request updates
its matching external-object snapshot and immediately runs the existing merge-
confirmation resolver. It wakes the assignee only when that interaction's
continuation policy requests it; unrelated Paperclip issues are not closed.
The periodic GitHub merge sweep remains the reconciliation fallback.

Installation lifecycle events refresh or invalidate installation summaries and
remove obsolete Cloud bindings. Activity records contain event identifiers and
outcomes but no webhook content. GitHub webhook content is never first-party
telemetry.

## Dedicated agent Apps

The bot wizard uses Cloud gateway protocol version 2. The stack builds the
private manifest for a personal account or organization. GitHub still asks the
user to confirm creation and repository installation. The stack exchanges the
returned manifest code directly with GitHub and stores every App secret in its
vault, including the private key, client secret, and webhook verifier.

Cloud stores only opaque, instance-bound callback routes and encrypted callback
claims. It does not exchange codes, track App or installation identity, store
GitHub secrets, or interpret bot events. It forwards original webhook bytes,
provider headers, and signature in an envelope sealed to the stack before
writing the inbox. The stack decrypts and authenticates those bytes through its
existing durable ingress. Cloud-managed Apps are excluded from the direct-tenant
callback recovery scanner and its callback-mismatch warning; the Cloud inbox owns
relay delivery retries. Only that local check can verify a connection or
admit work. After a repair, a fresh authenticated event for the bound installation
can verify webhook delivery even when the relay deduplicates a redelivered old ping.
This also applies while the connection needs attention: the signed event verifies
delivery without retaining its content, admitting work, or changing repository
access, even when its repository is disabled or unavailable. Verification returns
the connection to the provider-setup step; later installation events cannot
activate it. The manager must still complete reconnect and activation before new
review requests can run.
Shared-App account connectors keep the behavior described above.

Unverified gateway traffic has request, byte, pending-queue, retention and wake
limits. Its transport deduplication includes the body and signature, so a forged
request cannot occupy a real delivery's identifier. A ping received before its
verifier reaches the vault remains queued for retry. Malformed and forged
traffic is discarded after local verification. Installation returns only request
a state refresh; the stack queries GitHub to establish installation authority.

OAuth state, PKCE, consent, repository discovery, recovery and lifecycle changes
also stay in the stack. Interrupted single-use manifest exchanges require
recovery of the existing App instead of a second creation. Direct webhook and
manual existing-App recovery remain available. Connecting does not prove that
an agent runtime can execute a review.

### One main response per pull request

A pull request task can retain both its main discussion and inline finding
threads. Bot tool discovery lists each endpoint/catalog tool once across those
threads. Publishing an inline finding therefore does not duplicate the tool
catalog on the task's next run. Both conversation mappings remain available for
authorized follow-up replies.

The main PR conversation shares one App-owned comment across pushes, mentions,
and repeat reviews. Paperclip does not post a placeholder **Working on this…**
or **Review queued…** comment when work starts: automatic PR reviews report
live progress on the GitHub check run (using `in_progress` immediately on
admission, with an optional per-bot check name defaulting to **Paperclip
Review**), and comment mentions are acknowledged with an `eyes` reaction that
is removed once the bot responds. The first comment is posted when the agent
publishes its assessment or reply (or a terminal status notice if execution
stops without publishing), and repeat reviews update that same main PR comment.
Its identity survives restarts and reconnects. Existing request comments can be
adopted without creating another main comment. Issue conversations and
inline-review threads retain one editable response per request.

The agent's `update_comment` tool edits the current request's working comment.
It takes a body and a stable idempotency key, with no caller-selected comment ID
or destination. Instructions encourage brief, factual progress updates during
longer work. Distinct updates use distinct keys; retries reuse the same key.
Progress does not complete an assessment or change a review check.

The `comment` tool replaces that same comment with the final answer.
`submit_review` replaces it with the allowed review summary; checks, inline
findings and explicitly permitted formal reviews remain separate. Corrected
assessments can update the summary again. Delayed progress cannot overwrite a
final answer. Native final text stays in Paperclip and creates no extra comment.
Legacy connections without a saved review configuration retain automatic run
progress and final replies until upgraded to this tool-owned response model.

Receipts are bound to the company, App, task, accepted request and original
runtime generation. The existing publication lease serializes edits, and
App-owned markers recover uncertain creation without posting duplicates.
Deleted or no-longer-owned comments are not recreated or edited. Coalesced runs
settle a deleted earlier working comment without blocking the current response,
review findings, or check publication. Failed runs
update the same comment when no final reply is confirmed or unresolved. Maintenance
also reconciles acknowledged requests when recovery stops before a publication
is staged. Requests saved on a blocked task report that work is paused and stay
open for resumed progress or stopped-run cleanup. An older
run cannot replace a newer run's response. A run
that ends without a final reply clears a remaining working state honestly.
Repository restrictions, person authorization and governed tool checks remain
in effect for edits. Existing disabled or quarantined tools stay disabled.
Existing native sessions refresh incompatible tool checkpoints so the agent
can see `update_comment`. The same Paperclip task and saved history remain.

### Explicit bot mentions and subscriptions

Issue and PR descriptions, discussion comments, inline comments, and review
summaries retain uploaded attachment references when they mention the bot.
Private images use the exact unchanged source's authenticated GitHub rendering;
repository/thread identity and body hashes remain bound across restarts. Signed
image URLs and credentials are never added to durable attachment descriptors.

A manual message beginning with another recipient's @mention does not wake this
bot through its thread subscription, including Apps outside Paperclip such as
`@greptile review`. Mentions of other connected GitHub bots are also filtered
elsewhere in the body. Paperclip filters that
delivery before creating task work or adding an acknowledgement. Explicitly
mentioning both bots allows both to receive the request, subject to their normal
authorization and repository checks.

Unaddressed follow-ups and incidental human or unknown mentions retain the existing
subscription behavior. Explicitly mentioning this bot admits a request even when
another recipient is named. The routing rule does not change automatic issue or PR
event policies. Archived bots and identities from other companies or providers
are excluded from the routing lookup.

## Retrying a saved request

A normal task Retry can continue a newer saved GitHub message after an earlier
attempt failed. Execution revalidates the exact admitted successor, its current
linked principal and repository access, and the durable continuation receipt;
it does not repeat the admission that already consumed the recovery hold.
A failed native predecessor still requires its committed failed result and
exact executor termination proof. Successful results and uncertain delivery do
not grant a replay. A certified failed-chat Retry retains the exact accepted
message identity when its predecessor stopped before identity initialization,
so a published review can expose its authorized passive response wait.
When the exact failed GitHub request cannot be repeated (for example, the
attempt already recorded a result, its output was already published, the run
did not start from a GitHub message, or the requester's GitHub access changed),
a person's Retry continues the task from its saved work instead, the same way a
new message on the task would. That continuation runs as the person who clicked
Retry in a fresh session, never with the GitHub requester's authority, and never
repeats the original request or its output. It still passes the normal current
access and executor-containment checks. Automatic Retry on a person's behalf
does not take this path; it continues only with the exact GitHub request.

If that successor failed at Retry authorization before runtime or provider
startup, the next normal Retry follows its canonical source receipt. The exact
system diagnostic, settlement events, empty execution evidence and absence of
allocated resources establish that narrow recovery path. A generic setup
failure or a claimed `providerWorkStarted: false` does not establish it.

The canonical task Retry also recognizes an isolated-directory binding failure
at the workspace preparation boundary before allocation. Its structured reason
and task binding, trusted failed settlement, dispatch-only profile and absence
of execution resources must all agree. Other workspace validation failures do
not inherit this permission. Current request authorization still runs at both
admission and execution; a failed unadmitted Retry intent does not replace the
saved request or prevent a later deliberate Retry.

## Run projection

The resolved token is leased at run start as an audited class-3 secret and is
projected only into the child process:

- `GH_TOKEN`, `GITHUB_TOKEN`, and an internal credential-helper environment key;
- `GIT_TERMINAL_PROMPT=0`;
- process-scoped `GIT_CONFIG_COUNT/KEY_n/VALUE_n` entries that clear ambient
  helpers, install a `github.com`-only helper, and rewrite GitHub SSH remotes to
  HTTPS;
- author and committer identity using
  `<numeric-id>+<login>@users.noreply.github.com`.

Tokens never appear in arguments, URLs, files, logs, events, or model context,
and the projection never replaces `HOME`.

Cloud deployment and exact GitHub App registration settings live in
`paperclip-cloud/docs/github-connector-deploy-bootstrap.md`.
