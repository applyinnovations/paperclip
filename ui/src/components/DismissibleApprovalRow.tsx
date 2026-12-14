import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Approval } from "@paperclipai/shared";
import { cn } from "../lib/utils";

/** Matches `--motion-duration-base`, the collapse duration used below. */
export const APPROVAL_DISMISS_COLLAPSE_MS = 240;

/**
 * Wraps one approval card so it can collapse out of a list. The row animates
 * `grid-template-rows: 1fr -> 0fr` together with opacity, so the cards below
 * glide up instead of jumping when a decision removes this one. The spacing
 * below the card sits inside the collapsing area, so it collapses with it.
 */
export function DismissibleApprovalRow({
  collapsed,
  children,
}: {
  collapsed: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-testid="dismissible-approval-row"
      data-collapsed={collapsed ? "true" : "false"}
      aria-hidden={collapsed || undefined}
      inert={collapsed}
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-(--motion-duration-base) ease-(--motion-ease-out) motion-reduce:transition-none",
        collapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="pb-3">{children}</div>
      </div>
    </div>
  );
}

function isOpenApproval(approval: Approval) {
  return approval.status === "pending" || approval.status === "revision_requested";
}

function updatedAtMs(approval: Pick<Approval, "updatedAt"> | null | undefined) {
  const ms = approval ? new Date(approval.updatedAt).getTime() : Number.NaN;
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

interface Dismissal {
  /** The card as it was when the decision was sent; rendered while it collapses. */
  snapshot: Approval;
  /** Id of the card above it when the decision was sent, to keep its place. */
  afterId: string | null;
  index: number;
  /** `exiting`: collapsing or waiting on the server. `gone`: decided and collapsed. */
  phase: "exiting" | "gone";
  /**
   * The decision's generation. An open copy of this id whose `updatedAt` is
   * not newer is this decision's card (a refetch that started before the
   * commit). A newer one is a new decision cycle on the same stage (for
   * example the stage is pending again after Request changes), so it shows.
   */
  watermarkMs: number;
  /** Bumped by every `begin`, so a timer from an earlier decision is ignored. */
  token: number;
}

export interface ApprovalDismissalHandlers {
  onDecisionStart: () => void;
  onDecisionError: () => void;
  onResolved: (action: unknown, resolved: Approval) => void;
}

/**
 * Optimistic dismissal for an approvals list.
 *
 * - A decision collapses its row at once (`onDecisionStart`).
 * - While it collapses, the row renders from a snapshot in its old place,
 *   even if a fresh list no longer contains it, so the exit is never cut short.
 * - Once the decision succeeds and the collapse has run, the row leaves. A
 *   refetch that started before the commit cannot bring it back, but a newer
 *   pending copy of the same id (a new decision cycle) is shown and actionable.
 * - A failed decision expands the row back in place (`onDecisionError`).
 *
 * When `enabled` is false the list is passed through unchanged.
 */
export function useApprovalListDismissals(
  data: readonly Approval[] | undefined,
  enabled: boolean,
) {
  const [dismissals, setDismissals] = useState<ReadonlyMap<string, Dismissal>>(() => new Map());
  const dataRef = useRef(data);
  dataRef.current = data;
  const tokenRef = useRef(0);
  const inFlight = useRef(new Map<string, { token: number; startedAt: number }>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const update = useCallback((id: string, fn: (prev: Dismissal | undefined) => Dismissal | undefined) => {
    setDismissals((prev) => {
      const current = prev.get(id);
      const next = fn(current);
      if (next === current) return prev;
      const copy = new Map(prev);
      if (next) copy.set(id, next);
      else copy.delete(id);
      return copy;
    });
  }, []);

  const begin = useCallback((approval: Approval) => {
    const list = dataRef.current ?? [];
    const index = list.findIndex((item) => item.id === approval.id);
    const snapshot = index >= 0 ? list[index]! : approval;
    tokenRef.current += 1;
    const token = tokenRef.current;
    const startedAt = Date.now();
    inFlight.current.set(approval.id, { token, startedAt });
    update(approval.id, () => ({
      snapshot,
      afterId: index > 0 ? list[index - 1]!.id : null,
      index: Math.max(index, 0),
      phase: "exiting",
      watermarkMs: updatedAtMs(snapshot),
      token,
    }));
  }, [update]);

  const restore = useCallback((id: string) => {
    const current = inFlight.current.get(id);
    if (!current) return;
    inFlight.current.delete(id);
    update(id, (prev) => (prev?.token === current.token ? undefined : prev));
  }, [update]);

  const resolve = useCallback((id: string, resolved: Approval) => {
    const current = inFlight.current.get(id);
    if (!current) return;
    inFlight.current.delete(id);
    const { token, startedAt } = current;
    const resolvedMs = updatedAtMs(resolved);
    update(id, (prev) =>
      prev?.token === token ? { ...prev, watermarkMs: Math.max(prev.watermarkMs, resolvedMs) } : prev);
    const remaining = Math.max(0, APPROVAL_DISMISS_COLLAPSE_MS - (Date.now() - startedAt));
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      update(id, (prev) => (prev?.token === token && prev.phase === "exiting" ? { ...prev, phase: "gone" } : prev));
    }, remaining);
    timers.current.add(timer);
  }, [update]);

  const approvals = useMemo(() => {
    const list = data ?? [];
    if (!enabled || dismissals.size === 0) return list;
    const result: Approval[] = [];
    const present = new Set<string>();
    for (const approval of list) {
      present.add(approval.id);
      const dismissal = dismissals.get(approval.id);
      if (
        dismissal?.phase === "gone" &&
        isOpenApproval(approval) &&
        updatedAtMs(approval) <= dismissal.watermarkMs
      ) {
        continue;
      }
      result.push(approval);
    }
    // Rows still collapsing that the fresh list has dropped stay in their old place.
    const retained = [...dismissals.entries()]
      .filter(([id, dismissal]) => dismissal.phase === "exiting" && !present.has(id))
      .sort((a, b) => a[1].index - b[1].index);
    for (const [, dismissal] of retained) {
      const anchor = dismissal.afterId === null
        ? -1
        : result.findIndex((item) => item.id === dismissal.afterId);
      const at = anchor >= 0 || dismissal.afterId === null
        ? anchor + 1
        : Math.min(dismissal.index, result.length);
      result.splice(at, 0, dismissal.snapshot);
    }
    return result;
  }, [data, dismissals, enabled]);

  const isCollapsed = useCallback(
    (approval: Approval) => enabled && dismissals.get(approval.id)?.phase === "exiting",
    [dismissals, enabled],
  );

  const handlersFor = useCallback(
    (approval: Approval): Partial<ApprovalDismissalHandlers> => {
      if (!enabled) return {};
      return {
        onDecisionStart: () => begin(approval),
        onDecisionError: () => restore(approval.id),
        onResolved: (_action, resolved) => resolve(approval.id, resolved),
      };
    },
    [begin, enabled, resolve, restore],
  );

  return { approvals, isCollapsed, handlersFor };
}
