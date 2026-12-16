# Server download and export audit events (APP-6816)

- Branch: `APP-6816-emit-structured-audit-download-events-for-every-paperclip-download-export-route`
- Upstream status: Not offered yet
- Disposition: keep-minimal

Security Watch needs attributable transfer volumes and a signal when log delivery stops. The server mounts a list of literal route patterns before authentication. The audit module counts response writes and logs one `audit.download` event on finish or early close. Handlers add verified identities, object IDs and batch counts through a response-scoped context. JSON sizes precede compression. A five-minute `audit.download.heartbeat` reports event and denial counts even at idle.

When adding download routes, register the method, full pattern, type and safe ID parameter in `server/src/middleware/download-audit.ts`. Keep tokens, filenames, keys, payloads and error text out of the context. Run the download audit regression suite and the affected route tests.

The server owns the audit heartbeat until HTTP close. Startup tests stub that lifecycle separately so the scheduler assertions see only scheduler intervals. The audit suite runs the real heartbeat on a fake clock, including an idle window after shutdown. Changes to either the server entry point or the audit middleware select both suites in affected CI.
