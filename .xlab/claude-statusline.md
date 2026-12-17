# Check Claude subscription usage locally

This optional script displays the five-hour and seven-day quota readings that an interactive Claude Code session supplies on standard input. It requires Python 3. It has no network access code, reads no files with credentials and saves no data. It does not publish to Paperclip or Grafana.

To try it for an eligible subscription, set the following [Claude Code status line](https://code.claude.com/docs/en/statusline) in your personal settings. Replace the example path with an absolute path to a trusted copy of the script. Keep your previous status line setting so you can restore it afterwards.

```json
{
  "statusLine": {
    "type": "command",
    "command": "python3 -I -S '/absolute/path/to/.xlab/claude_statusline.py'"
  }
}
```

During normal interactive work, compare the line to the client’s usage display after a response. Each available window shows the percentage used, its reset in UTC or both. It stays blank before an eligible response or when no valid reading is available. Context size, gateway spending and expired windows are excluded. Leave headless runners unchanged.

Run the offline tests from the repository root with `python3 -B -m unittest discover -s .xlab -p 'test_claude_statusline.py'`.

## Optional reporting to the xlab Paperclip instance

Only the original Board owner of an active, owner-only Claude subscription can use this option. The status line carries no proof of the account's identity. Confirm which company, connection and grant belong to this personal Claude Code profile. Supply more than one target only after confirming that **every target belongs to the same owner and shares the same subscription allowance**. Keep the local renderer if uncertain. Disable forwarding before changing accounts. Never install the forwarding command in a project, a shared profile or a headless runner.

1. Install reviewed copies of both `claude_statusline.py` and `claude_statusline_publish.py` together in a trusted directory outside project checkouts. Use absolute paths to the system `env`, Python 3 interpreter and script. The script supports Linux and macOS.
2. Use the official Paperclip CLI to sign in as the grant's original owner on `https://paperclip.xlab.now`. The private CLI store must be a regular file at `~/.paperclip/auth.json`, readable only by that local user. The publisher uses just the Board key for that origin. It never reads Claude credentials.
3. After the server update is live, replace the three placeholders below with the verified UUIDs, in order. Put the command in **personal** settings after saving the previous command. Keep `env -i` and Python's `-I -S` to isolate the process from project configuration. Never put credentials in the command.

```json
{
  "statusLine": {
    "type": "command",
    "command": "/usr/bin/env -i /absolute/path/python3 -I -S '/trusted/path/claude_statusline_publish.py' COMPANY_UUID CONNECTION_UUID GRANT_UUID"
  }
}
```

For a shared plan, append up to three more space-separated triplets in the same `COMPANY_UUID CONNECTION_UUID GRANT_UUID` order. The command accepts one to four explicit triplets. Use complete hyphenated UUIDs. It discovers no other targets. An incomplete or invalid triplet, a repeated connection or grant, or more than four targets prevents all submissions.

**These readings describe one allowance. Never add the percentages or remaining capacity across connections.** Each connection receives the same reading through an independently authorized request. The status line renders once and waits up to two seconds for all concurrent submissions. A failed request leaves the other successful reports intact. The local warning counts unavailable targets without identifying them.

During normal interactive work, compare the local line with the owner-reported Grafana series after the next scrape. The publisher sends the selected identifiers, observation time, and only supported percentage readings and optional reset seconds. If posting fails the local line includes “Paperclip report unavailable”. Each target has its own private `~/.paperclip/claude-statusline-<digest>.cache` containing only a digest and timestamp to suppress unchanged redraws for five minutes.

The server exposes separate `paperclip_ai_owner_report_used_percent`, `paperclip_ai_owner_report_observed_timestamp_seconds` and `paperclip_ai_owner_report_reset_timestamp_seconds` metrics. Filter on `provider="anthropic"`, `company_slug`, `account_id` (the connection UUID), and `window_id` (`claude.five_hour` or `claude.seven_day`). These personal observations are visible to readers of the metrics system. They cannot change scheduling, admission, billing or official provider usage. Each window expires on reset or 30 minutes after the last distinct reading, whichever comes first. Repeated identical redraws do not refresh it. Missing readings mean unknown. A server restart clears current reports.

To disable one binding, remove its entire triplet from the personal command. To stop status-line forwarding, restore the previous personal setting. Existing time-series samples follow normal metrics retention.

## One explicit owner usage read

An interactive redraw can carry the previous response's data. A separate local command can request a new reading through the [experimental Anthropic SDK usage method](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md#03169). Use it only on the subscription owner's trusted personal computer, after confirming the default signed-in profile still belongs to the selected grants. This command makes a provider request. It never supplies a prompt or uses the terminal's input. The SDK starts its bundled Claude Code client with session persistence off, an empty working directory, [safe mode](https://code.claude.com/docs/en/cli-reference), no configured tools or MCP servers, and a request to skip transcript analysis. The official client handles its own sign-in and cache. Admin-managed policies can still apply.

Install `claude_owner_usage.mjs`, `claude_statusline.py` and `claude_statusline_publish.py` in a private directory outside project checkouts, mode 0700. Alongside them, install the published `@anthropic-ai/claude-agent-sdk` **0.3.328** and its matching native dependency (for example `@anthropic-ai/claude-agent-sdk-linux-x64` **0.3.328**) under `node_modules/@anthropic-ai/`. Retain their verified package contents and dependencies. The reader rejects SDK versions other than the tested one and package entry points resolving outside this directory. Use an absolute path to a trusted Node binary. Run this from the private directory only with the owner's explicit permission.

```sh
/usr/bin/env -i /absolute/path/node "$PWD/claude_owner_usage.mjs" --read
```

The only successful output is JSON containing `source`, `observedAt` in Unix seconds and five-hour or seven-day observations under `rate_limits`. The SDK's usage reply already expresses utilization on a 0–100 scale. The client ignores missing or invalid windows, including expired resets. No locally estimated token totals are used. Exit 3 means there was no usable plan reading, which can happen with insufficient profile scope. Exit 1 indicates a read failure and exit 2 indicates missing consent via `--read`. Stop on an unavailable reading or failure. Do not scrape the terminal, change sign-in, or retry through a private endpoint.

For a separately authorized submission, use the same owner-only triplets and private Paperclip CLI profile described above. Supply the **new** output directly to the publisher. A saved reading must never be replayed with a new timestamp.

```bash
set -o pipefail
/usr/bin/env -i /absolute/path/node "$PWD/claude_owner_usage.mjs" --read |
  /usr/bin/env -i /usr/bin/python3 -I -S "$PWD/claude_statusline_publish.py" --sdk-read COMPANY_UUID CONNECTION_UUID GRANT_UUID
```

The publisher forwards only the eligible windows, grant, original observation time and `source=claude_sdk_usage` to the existing Board-only route. A newer independent read can confirm an unchanged percentage. Older observations and unchanged status-line redraws cannot refresh it. Missing windows retain their original expiry. The source is owner-asserted, so these readings remain informational. On a known older server, an explicitly authorized owner may use `--sdk-legacy` instead. That mode omits the unsupported source field and cannot reconfirm an unchanged reading. There is no automatic downgrade. The scripts do not install a recurring job.

For a separately authorized owner-local timer, run the reader once with `--bind-owner` in place of `--read`. It requires a successful reading, saves a private fingerprint of the signed-in account and organization beside the reader, and refuses to overwrite it. Use `--read-bound` thereafter. A changed or missing identity blocks the read. Never rebind automatically. Keep the directory private, pin the destination list and executable, and use a bounded service with no parallel runs. Allow at least 15 minutes between reads. Back off on errors and disable the timer on a persistent failure or before switching profiles. The SDK publisher has a separate 12-second budget. Disable the timer and remove the local fingerprint to revoke this opt-in. No Paperclip process gets access to the owner's Claude session.

Run offline fixture tests with `python3 -B -m unittest discover -s .xlab -p 'test_claude*.py'`.
