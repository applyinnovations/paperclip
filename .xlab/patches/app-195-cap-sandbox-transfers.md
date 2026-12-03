# Server-wide cap on concurrent sandbox file transfers (`PAPERCLIP_SANDBOX_TRANSFER_CONCURRENCY`)

- Branch: `fix/APP-195-cap-sandbox-transfers`
- Upstream status: Not yet offered; generic, upstream candidate

Sixteen sandbox runs starting together staged and streamed sixteen workspaces through the server and its plugin worker at once, and the server pod was OOM-killed at 3Gi (2026-11-23). Every native `syncIn`/`syncOut` now goes through a FIFO limiter in `environmentRuntime`. The default is 4. A transfer over the cap waits instead of failing
