# Kubernetes exec transfers with flow control

- Branch: `fix/k8s-exec-stream-backpressure`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic exec stream fix

`@kubernetes/client-node` 1.4.0 sends exec stdin the moment it is read and writes stdout frames without checking `write()`, so a native `syncIn` queued the whole workspace tarball in the WebSocket send buffer and a restore whose disk was slower than the network held the archive in the stdout stream. The plugin worker's memory grew with every transfer and did not come back (server pod OOM-killed at 3Gi with 10-16 sandboxes, 2026-11-23). `execInPodStreaming` now sends stdin itself with a 1 MiB window and pauses the WebSocket while the stdout sink is full
