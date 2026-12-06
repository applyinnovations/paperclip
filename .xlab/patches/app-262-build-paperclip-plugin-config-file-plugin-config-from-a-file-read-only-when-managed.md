# Plugin config from a file (`PAPERCLIP_PLUGIN_CONFIG_FILE`), read-only when managed

- Branch: `APP-262-build-paperclip_plugin_config_file-plugin-config-from-a-file-read-only-when-managed` ([#87](https://github.com/applyinnovations/paperclip/pull/87))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic read-only plugin config from a file

Plugin management is hidden on this instance, so the GitHub approval gate's policy could only be written to `plugin_config` with SQL. The server now applies `{ pluginKey: { companyId: config } }` from a mounted file (a ConfigMap in `deployments`) through the same path as the config API (schema and secret-ref validation, `configChanged`), at startup, on plugin activation and on file change; writes only differences, records a `plugin-config-file` activity with the entry's SHA-256, and never stops the server or clears a config on a bad entry. Pairs in the file are read-only in the API (409) and UI, so a policy change is a reviewed commit. Off when unset
