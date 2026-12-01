/**
 * Pure graph logic for issue `blocks` relations. Kept free of database and
 * service imports so it can be reasoned about and tested in isolation.
 */

/**
 * A `blocks` edge: `blockerIssueId` blocks `blockedIssueId`
 * (stored as issue_relations.issue_id -> issue_relations.related_issue_id).
 */
export type BlockingEdge = {
  id: string;
  blockerIssueId: string;
  blockedIssueId: string;
  createdAt: Date;
};

function adjacencyOf(edges: Iterable<BlockingEdge>, reverse = false) {
  const adjacency = new Map<string, BlockingEdge[]>();
  for (const edge of edges) {
    const from = reverse ? edge.blockedIssueId : edge.blockerIssueId;
    const list = adjacency.get(from);
    if (list) list.push(edge);
    else adjacency.set(from, [edge]);
  }
  return adjacency;
}

function reachableFrom(starts: Iterable<string>, adjacency: Map<string, BlockingEdge[]>, reverse = false) {
  const seen = new Set<string>(starts);
  const stack = [...seen];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const edge of adjacency.get(current) ?? []) {
      const next = reverse ? edge.blockerIssueId : edge.blockedIssueId;
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(next);
    }
  }
  return seen;
}

/**
 * Returns the candidate blockers that would close a cycle if added as
 * `candidate blocks issueId`. Adding that edge creates a cycle exactly when
 * `issueId` already (transitively) blocks the candidate.
 */
export function findCycleCreatingBlockers(
  edges: readonly BlockingEdge[],
  issueId: string,
  candidateBlockerIssueIds: readonly string[],
): string[] {
  if (candidateBlockerIssueIds.length === 0) return [];
  const downstream = reachableFrom([issueId], adjacencyOf(edges));
  return [...new Set(candidateBlockerIssueIds)].filter(
    (candidate) => candidate === issueId || downstream.has(candidate),
  );
}

function findCycle(edges: Map<string, BlockingEdge>): BlockingEdge[] | null {
  const adjacency = adjacencyOf(edges.values());
  const state = new Map<string, 1 | 2>(); // 1 = on stack, 2 = finished
  for (const root of adjacency.keys()) {
    if (state.has(root)) continue;
    const path: BlockingEdge[] = [];
    const frames: Array<{ node: string; next: number }> = [{ node: root, next: 0 }];
    state.set(root, 1);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1]!;
      const outgoing = adjacency.get(frame.node) ?? [];
      if (frame.next >= outgoing.length) {
        state.set(frame.node, 2);
        frames.pop();
        path.pop();
        continue;
      }
      const edge = outgoing[frame.next++]!;
      const target = edge.blockedIssueId;
      const targetState = state.get(target);
      if (targetState === 1) {
        // Cycle: the path segment from `target` back to it, closed by `edge`.
        const startIndex = path.findIndex((step) => step.blockerIssueId === target);
        return [...(startIndex >= 0 ? path.slice(startIndex) : []), edge];
      }
      if (targetState === 2) continue;
      state.set(target, 1);
      path.push(edge);
      frames.push({ node: target, next: 0 });
    }
  }
  return null;
}

function newestEdge(cycle: BlockingEdge[]) {
  return cycle.reduce((newest, edge) => {
    const delta = edge.createdAt.getTime() - newest.createdAt.getTime();
    return delta > 0 || (delta === 0 && edge.id > newest.id) ? edge : newest;
  });
}

/**
 * Plans the minimal set of edges to delete so the blocking graph becomes
 * acyclic. Each cycle is broken at its most recently created edge, which is
 * the edge that closed the deadlock. When `scopeIssueIds` is given, only
 * cycles upstream of those issues (i.e. that can hold them blocked) are repaired.
 */
export function planBlockingCycleRepair(
  edges: readonly BlockingEdge[],
  scopeIssueIds?: readonly string[],
): BlockingEdge[] {
  let relevant: readonly BlockingEdge[] = edges;
  if (scopeIssueIds) {
    // Every node on a cycle that reaches a scoped issue also reaches it, so
    // restricting to upstream nodes keeps every cycle that can block the scope.
    const upstream = reachableFrom(scopeIssueIds, adjacencyOf(edges, true), true);
    relevant = edges.filter(
      (edge) => upstream.has(edge.blockerIssueId) && upstream.has(edge.blockedIssueId),
    );
  }
  const remaining = new Map(relevant.map((edge) => [edge.id, edge]));
  const removed: BlockingEdge[] = [];
  for (let guard = remaining.size; guard > 0; guard -= 1) {
    const cycle = findCycle(remaining);
    if (!cycle) break;
    const edge = newestEdge(cycle);
    remaining.delete(edge.id);
    removed.push(edge);
  }
  return removed;
}

