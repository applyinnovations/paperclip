---
title: Google Antigravity
summary: Set up and run Google Antigravity agents in Paperclip with Gemini 4 and Gemini 3.8 Flash, Google sign-in or Gemini API keys, and read-only /plan reviews
---

Paperclip Runner runs Google's unmodified Antigravity CLI (`agy acp` 1.5.30) as the `antigravity_runtime` harness. You can assign repository tasks to Antigravity agents alongside Claude Code and Codex in one Paperclip company.

Every run executes one turn at a time in the task's configured workspace (an isolated local worktree when enabled, your project checkout, or a Cloud sandbox) with company skills, Paperclip MCP tools, plain-language task threads, token usage tracking, instant **Stop**, and automatic recovery from process crashes or transient Google `503` overload responses.

## 1. Quickstart

Google Antigravity is a qualified ACPX profile (revision `3`) and requires no experimental flag or operator candidate grant for ordinary tasks.

### Step 1: Provision the runtime (self-hosted only)

On a self-hosted host running macOS or Linux on x64 or arm64, install the pinned Antigravity runtime.

```sh
paperclipai runtime setup antigravity
```

Setup verifies the archive checksums and the single vendor executable before installing it in Paperclip's sealed runtime store. Update the runner and provider image together. Both must use build `1.5.30-6546581994995712`.

### Step 2: Create or update an agent

1. Open **New Agent** (or open an existing agent's **Harness** settings at `/agents/:id/runtime`).
2. Select **Google Antigravity** as the harness.
3. Connect a Google credential through `/apps/connect?source=antigravity` using either method:
   - **Antigravity sign-in:** Authenticates with your Google subscription via OAuth. On a local self-hosted instance, complete sign-in in the browser window and return to Paperclip. On a hosted or remote instance where the browser's `127.0.0.1` redirect page cannot load, copy the full redirect URL from your browser's address bar, paste it into **Antigravity redirect URL**, and click **Submit redirect URL**.
   - **Gemini API key:** Enter a `GEMINI_API_KEY` in the **API key** field (`Enter API key`).
4. Pick a model family and thinking level (for example, **Gemini 4 Neon (High)** on Google sign-in, or **Gemini 3.8 Flash (High)** on a Gemini API key).
5. Save the agent and assign a repository task.

![Google Antigravity agent setup, sign-in, and model picker](/images/adapters/antigravity/setup-connect.png)
*Selecting Google Antigravity, connecting through `/apps/connect?source=antigravity`, and choosing a Gemini model and thinking level.*

## 2. Mental model and key choices

Google Antigravity plugs into Paperclip's standard control plane: one assignee per task, atomic task checkout, shared company skills and MCP tools, activity logs, and human approval gates. Four configuration choices stay independent:

| Choice | Options | What it controls |
| --- | --- | --- |
| **Authentication route** | **Antigravity sign-in** or **Gemini API key** | Determines how Paperclip authenticates runs and which model catalog is discovered or suggested. |
| **Model and thinking level** | `<family>-<level>` (e.g. `gemini-4-neon-high`, `gemini-3.8-flash-high`) | Sets the model family and reasoning budget admitted for each turn. |
| **Execution mode** | Standard task vs. read-only **`/plan`** mode | Controls whether the agent can edit workspace files immediately or must produce a Paperclip Plan document for human approval first. |
| **Execution target** | Self-hosted host or Paperclip Cloud sandbox | Controls where the pinned CLI and workspace execute. |

### Per-turn execution lifecycle

Google Antigravity runs **per-turn only** (`lifecycleMode: "per_turn"`). Warm session reuse is not supported yet, including on warm plugin environments (Paperclip Computer, Daytona, and Unikraft). Paperclip automatically keeps Antigravity per-turn on warm plugin targets and rejects explicit warm-session configurations up front with *"Google Antigravity runs one turn at a time. Turn off warm sessions for this agent."*

Interrupted turns can recover through fresh replacement turns or **Retry**.

### Read-only `/plan` approval workflow

Start a task comment with `/plan <request>` (or send bare `/plan` to switch the composer into **Plan** mode). Paperclip routes the turn in read-only Plan mode so the Antigravity agent inspects the repository without modifying workspace files and writes a structured Paperclip Plan document. Workspace edits begin only after a human approves the plan.

![Read-only /plan document and human approval gate](/images/adapters/antigravity/plan-approval.png)
*Antigravity inspecting a repository read-only and waiting for human approval on a structured Plan document.*

## 3. Configuration and model catalog

Under the hood, Paperclip stores a Google Antigravity agent as `adapterType: "paperclip_runner"` with:

```json
{
  "provider": "acpx",
  "acpxAgent": "antigravity",
  "model": "gemini-4-neon-high"
}
```

### Model IDs and thinking levels

Antigravity model IDs combine a model family and a thinking level (`<family>-<level>`). Thinking level labels map to `Minimal`, `Low`, `Medium`, `High`, `Extra high` (`extra_high` on the ACP server; `xhigh` in Google account catalogs), and `Max` (Google account catalogs only).

| Auth route | Catalog source | Default suggestion | Available families and levels |
| --- | --- | --- | --- |
| **Antigravity sign-in** (Google OAuth) | Live discovery from the signed-in Google account | Account catalog order | All models enabled on that Google account, including **Gemini 4 Neon** (`Low`, `Medium`, `High`, `Extra high`), **Gemini 4 Hydrogen** (`Low`, `Medium`, `High`, `Extra high`), **Gemini 4 Carbon** (`Low`, `Medium`, `High`), **Gemini 4 Argon** (`Low`, `Medium`, `High`), **Gemini 3.8–3.5 Flash**, and **Gemini 3.1 Pro**. |
| **Gemini API key** (`GEMINI_API_KEY`) | Static catalog from the pinned runtime | `gemini-3.1-pro-low` | 11 Gemini 3 variants and 14 Gemini 4 variants. The picker flags Gemini 4 models that need a paid Gemini API plan. |

The model catalog lists choices. Your Google account and plan determine which models you can use.

### Refreshing subscription quota

The [manual quota pilot](../../doc/connections/AI-CONNECTIONS.md) is off by default. The original owner can request a refresh only for the verified grant selected by the operator, while a signed-in Antigravity session is active. The runner invokes Google's [`agy usage --json`](https://antigravity.google/docs/cli/commands/usage/) in that session's isolated profile. A refresh never sends a prompt or starts a new agent turn. Gemini API keys are ineligible. If the runtime is absent or the response format is unsupported, check the time of the last observation.

Gemini and Claude/GPT have separate five-hour and weekly windows. The runner converts a [remaining fraction](https://antigravity.google/docs/cli/statusline/) to percentage used with `100 × (1 − remaining_fraction)`. Counts stay in their native units. Missing or disabled readings have no percentage. A missing reset or Unix epoch placeholder means the reset is unknown.

Concurrent refreshes share one read. The runner caches the result in memory for five minutes, respects longer provider delays and stops trying for that session if the CLI reports a sign-in failure. After a runtime upgrade, compare a refresh against the official client's readings for the same account and window. Check that the turn count stays unchanged.

### Running alongside other harnesses

You can run Google Antigravity agents in the same company as Claude Code, Codex, OpenCode, GitHub Copilot, and other Paperclip harnesses, or switch an existing agent's harness in `/agents/:id/runtime` without rebuilding its instructions, skills, or repository assignments.

![Antigravity runtime settings and multi-harness team view](/images/adapters/antigravity/runtime-team.png)
*Google Antigravity configured in `/agents/:id/runtime` alongside Claude Code and Codex teammates.*

## 4. Security, credentials, and permissions

- **Separate runtime credential:** **Antigravity sign-in** stores a dedicated Antigravity runtime credential in Paperclip's encrypted company secret store. Google Drive and other workspace app connections stay separate.
- Paperclip stages the selected sign-in in a private per-task directory (`0700`, with a `0600` file) and removes it after the run. The quota reader never reads or copies the credential.
- Google sign-in and refresh run through the pinned official CLI. A new login or changed refresh token requires a fresh identity from the CLI. If the client cannot confirm it, reconnect the account. Rotated credentials remain subject to account and generation checks.
- **Reserved environment variables:** Paperclip strips or blocks `PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET`, `GEMINI_*`, and `GOOGLE_*` overrides from untrusted project environments so task-configured variables cannot hijack credentials.
- **Disconnect deletes Paperclip's copy only:** Disconnecting or removing an **Antigravity sign-in** deletes the stored credential in Paperclip and logs an activity entry, but **does not call Google's token revoke endpoint**. Your local Antigravity app and CLI stay signed in. To revoke access at Google as well, remove the app under your Google account's third-party connections (which signs that Google account out of Antigravity everywhere).
- **Binary integrity:** Every launch hashes the pinned `1.5.30` executable descriptor against its pinned digest before spawning.

## 5. Self-hosted vs. Paperclip Cloud

| Dimension | Self-hosted Paperclip | Paperclip Cloud |
| --- | --- | --- |
| **Availability** | Available now after running `paperclipai runtime setup antigravity`. | Live in production Paperclip Cloud (`antigravity_runtime`, rev 3) with no local runtime setup required. |
| **Pinned host archives** | `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`. | Managed Linux environments. |
| **Google sign-in flow** | Local OAuth loopback in your browser (with manual redirect URL paste available when accessing remotely). | Hosted redirect-URL paste flow in `/apps/connect?source=antigravity` (paste the `127.0.0.1` redirect URL and click **Submit redirect URL**; single-use, POST-body only, never logged). |
| **Gemini API key** | Supported via `GEMINI_API_KEY` connection. | Supported via `GEMINI_API_KEY` connection. |
| **Experimental `/swarm`** | Opt-in local-only (see Section 7). | Not available in Cloud. |

## 6. Troubleshooting and recovery

| Symptom or error | Cause | What to do |
| --- | --- | --- |
| **`<Model> is not available with this Gemini API key. Use a key on a paid Gemini API plan that includes Gemini 4, or choose a Gemini 3 model.`** | A Gemini 4 model was selected with a Gemini API key that lacks Gemini 4 access or has zero quota (a zero-quota `429` refusal, distinct from ordinary rate limits or transient `503` overload). | Attach a paid Gemini API key with Gemini 4 quota, connect **Antigravity sign-in**, or select `gemini-3.8-flash-high` if your key has Gemini 3 Flash inference quota (free-tier API-key inference is unverified). |
| **`<Model> is not available to this Google account.`** | The selected model ID is not enabled on the signed-in Google account. | Refresh models on the connection and select a model returned in that account's catalog. |
| **`This server does not have the current Google Antigravity runtime...`** | The pinned `1.5.30` runtime closure is missing or outdated on a self-hosted server. | Run `paperclipai runtime setup antigravity` on the host and retry model discovery. |
| **Transient Google `503` overload during a run** | Temporary provider capacity refusal from Google. | Paperclip automatically retries transient capacity errors and preserves already-accepted completions without duplicate replies. Wait for recovery or use **Retry** if bounded retries exhaust. |
| **`Google Antigravity runs one turn at a time. Turn off warm sessions for this agent.`** | Agent or environment attempted to force warm session reuse. | Keep the agent in `per_turn` lifecycle mode. |
| **Hosted redirect URL paste rejected** | Expired attempt, mismatched OAuth `state`, reused code, or another user's attempt. | Start a fresh sign-in attempt in `/apps/connect?source=antigravity` and paste the complete `127.0.0.1` URL from the address bar. |

Inspect full run traces, token usage, model receipts, and error codes directly in the task thread and run inspector.

## 7. Experimental local-only `/swarm` (off by default)

Experimental local `/swarm` uses the same pinned Google CLI as ordinary Antigravity turns.

- **Enablement:** Off by default. Turn on **Settings → Experimental → Google Antigravity swarm** (`enableAntigravitySwarm`) and install the CLI runtime on the host with `paperclipai runtime setup antigravity-cli`.
- Swarm requires a local self-hosted instance, Google sign-in and a `standard` task. The maximum request length is `16,000` characters.
- **Refused up front:** Paperclip refuses `/swarm` in Paperclip Cloud or remote environments, with a Gemini API key, in chats, in **Plan** or **Ask** mode, or when per-message model/effort overrides are set.
- **Channel selection:** Defaults to `PAPERCLIP_ANTIGRAVITY_SWARM_CHANNEL=provider_default` (Google's default CLI channel, which can change with less notice); set `stable` to target Google's stable endpoint.
- **Trust and UI boundaries:** Swarm helpers execute shell commands in Antigravity `auto` mode and are **not OS-sandboxed by Paperclip** (Paperclip's outside-path check stops the swarm on visible coordinator changes outside the task folder, not inside helper sub-shells). Paperclip displays coordinator progress steps and one combined token usage total; per-helper live UI cards are not shipped.
