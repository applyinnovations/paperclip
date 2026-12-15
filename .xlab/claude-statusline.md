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

Only the original Board owner of an active, owner-only Claude subscription can use this option. The status line carries no proof of the account's identity. Confirm that this personal Claude Code profile belongs to **one** specific Paperclip company, connection and grant. Keep the local renderer if uncertain. Disable forwarding before changing accounts. Never install the forwarding command in a project, a shared profile or a headless runner.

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

During normal interactive work, compare the local line with the owner-reported Grafana series after the next scrape. The publisher sends the selected identifiers, observation time, and only supported percentage readings and optional reset seconds. If posting fails the local line includes “Paperclip report unavailable”. A private `~/.paperclip/claude-statusline.cache` stores a digest and timestamp to suppress unchanged redraws for five minutes.

The server exposes separate `paperclip_ai_owner_report_used_percent`, `paperclip_ai_owner_report_observed_timestamp_seconds` and `paperclip_ai_owner_report_reset_timestamp_seconds` metrics. Filter on `provider="anthropic"`, `company_slug`, `account_id` (the connection UUID), and `window_id` (`claude.five_hour` or `claude.seven_day`). These personal observations are visible to readers of the metrics system. They cannot change scheduling, admission, billing or official provider usage. Each window expires on reset or 30 minutes after the last distinct reading, whichever comes first. Repeated identical redraws do not refresh it. Missing readings mean unknown. A server restart clears current reports.

To stop forwarding, restore the previous personal setting. Existing time-series samples follow normal metrics retention. Run the offline tests with `python3 -B -m unittest discover -s .xlab -p 'test_claude_statusline*.py'`.
