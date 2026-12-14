# Approval decisions answer before their wakeups run, and decided cards collapse out of `/approvals/pending` at once

- Branch: `APP-1893-paperclip-approvals-ui-api-sub-300ms-async-approve-endpoint-optimistic-card-close-and-smooth-collapse-transitio` ([#216](https://github.com/applyinnovations/paperclip/pull/216))
- Upstream status: Not yet offered; `run-after-response.ts`, the classic-approval wakeup deferral and `DismissibleApprovalRow` are generic upstream candidates; the stage-approval parts depend on `unified-board-approvals.md`
- Disposition: keep-minimal

Extends `unified-board-approvals.md`. Board approvals on `/approvals/pending` took 5 to 19 s each in production (`POST /api/approvals/issue-stage:*/approve`, 2026-12-02). Each card then vanished instantly, so the list jumped. Each stage decision built the full pending-approval projection three times: once in `router.param`, again in the handler, and a third time in `resolveExecutionStageApproval`. It also awaited run cancellation after the commit. Classic approvals awaited the requester and review-path wakeups before responding. Now the projection is built once per request, and the decision answers once the decision and its audit row are committed. Wakeups and run cancellation run after the response; a failed cancellation still leaves its durable marker for the recovery sweep. On the page, a decided card collapses on click (`grid-template-rows` 1fr→0fr plus opacity, `--motion-duration-base` 240 ms, `--motion-ease-out`, no transition under `prefers-reduced-motion`). While it collapses, the row renders from a snapshot in its old place, even if a fresh list already omits it. After the collapse, an open copy of the same id stays hidden only when its `updatedAt` is not newer than the decision's result, so a refetch that started before the commit cannot bring it back, but a stage that is pending again after Request changes shows and can be decided. A failed decision expands the card in place, and the card's existing error toast shows. No schema or API contract change.

## Where it lives

- Seams (new files): `server/src/services/run-after-response.ts` (fire-and-forget post-commit work with logged failures); `ui/src/components/DismissibleApprovalRow.tsx` (the collapsing row and `useApprovalListDismissals`, which owns all dismissal state, snapshot retention and the generation check).
- Tests (new files): `server/src/__tests__/run-after-response.test.ts`, `server/src/__tests__/approval-decision-after-response.test.ts`, `ui/src/pages/Approvals.dismissal.test.tsx`. Upstream's `approval-routes-idempotency.test.ts` and `Approvals.test.tsx` are unchanged.

## Why `keep-minimal`

The rest edits upstream code in place, because the latency and the list rendering live in upstream functions that expose no hook:

- `routes/approvals.ts`: the waits are `await`s inside upstream's `approve` and `reject` handlers. Upstream's wakeup code moves unchanged into a `runAfterResponse` callback (`git diff -w` shows only the wrapper, about 30 lines). `router.param` stores the projection it already loads in `res.locals`, and the stage handler reuses it.
- `services/execution-stage-approvals.ts`: `resolveExecutionStageApproval` takes an optional `beforeSnapshot` instead of loading it again, and hands `executeIssuePostCommitActions` to `runAfterResponse` instead of awaiting it. Both are inside the one function that makes the decision.
- `components/ExecutionStageApprovalCard.tsx`: two optional callbacks (`onDecisionStart`, `onDecisionError`) called from the card's existing mutation `onMutate` and `onError`. The list cannot see a mutation that is in flight any other way.
- `pages/Approvals.tsx`: the page renders the list itself and has no row-render slot, so it calls the hook once, builds entries from the hook's list and wraps each card in `DismissibleApprovalRow`.
- `__tests__/execution-stage-approvals.test.ts`: one appended Postgres test for the `beforeSnapshot` path. It needs that file's private seeding helpers (`seedPendingBoardIssue`), which a new file cannot import.

Drop this record (`drop-on-upstream`) when upstream answers decisions before their wakeups and animates list removal. Offer `run-after-response.ts` with the classic-approval deferral, and `DismissibleApprovalRow`, upstream.
