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
