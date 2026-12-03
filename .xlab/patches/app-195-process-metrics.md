# Opt-in Prometheus process metrics (`PAPERCLIP_METRICS_PORT`)

- Branch: `feat/APP-195-process-metrics`
- Upstream status: Not yet offered; generic, upstream candidate

The server sent no app metrics, so a memory step showed only as container RSS, which cannot tell heap from Buffers or the server from its plugin worker children (where the APP-195 leak sat). A separate `/metrics` listener exports Node defaults, `nodejs_array_buffers_bytes`, each plugin worker's RSS and the transfer limiter's counts. Off unless the port is set
