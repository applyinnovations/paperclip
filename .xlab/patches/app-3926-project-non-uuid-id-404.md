# Project lookups by a non-UUID id answer 404 instead of 500

- Branch: `APP-3926-bug-get-api-projects-id-returns-500-instead-of-404-when-the-id-isn-t-a-uuid` ([#320](https://github.com/applyinnovations/paperclip/pull/320))
- Upstream status: Not yet offered; generic bug fix (layer 2), to be offered upstream
- Disposition: keep-minimal

`GET /api/projects/<id>` with an id that is neither a UUID nor a known project shortname (for example the 8-character prefix `36d5d7cd`) fell through `router.param("id")` unchanged into `projectService.getById`, which passed it to Postgres. Postgres threw `invalid input syntax for type uuid` and the route answered 500, counting a client mistake toward the API's 5xx rate (APP-3926, same class as APP-854). `getById` now returns `null` for an id that is not UUID-like, so every `/projects/:id/...` route answers `404 Project not found`, and other `getById` callers (heartbeat, plugins) no longer throw on such ids. Shortname resolution still runs first and is unchanged. No schema change.

## Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/projects.ts` | upstream | A three-line early return (one guard plus comment) at the top of `getById`, using the `isUuidLike` already imported there. The query runs inside `getById` and the routes hand `getAccessibleResource` an already-started query, so no seam outside the function can stop it; guarding each route instead would touch far more upstream lines. |
| `server/src/__tests__/projects-non-uuid-id-routes.test.ts` | new | Route test for GET (with and without `companyId`), `/workspaces`, `/git-authorization`, PATCH and DELETE; nothing added to upstream test files. |
