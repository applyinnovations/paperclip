import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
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

/**
 * Optimistic dismissal state for an approvals list.
 *
 * - `begin(id)` collapses the row as soon as a decision is sent.
 * - `resolve(id)` (decision succeeded) drops the row from the list once the
 *   collapse has finished. The id stays hidden for the rest of the session,
 *   so a refetch that started before the decision committed cannot bring the
 *   card back. Stage approval ids include the stage id, so a resolved id is
 *   never legitimately pending again.
 * - `restore(id)` (decision failed) expands the row back in place.
 */
export function useOptimisticApprovalDismissals() {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const startedAt = useRef(new Map<string, number>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const begin = useCallback((id: string) => {
    startedAt.current.set(id, Date.now());
    setCollapsed((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  }, []);

  const restore = useCallback((id: string) => {
    startedAt.current.delete(id);
    setCollapsed((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const resolve = useCallback((id: string) => {
    const started = startedAt.current.get(id) ?? Date.now();
    startedAt.current.delete(id);
    const remaining = Math.max(0, APPROVAL_DISMISS_COLLAPSE_MS - (Date.now() - started));
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setRemoved((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
    }, remaining);
    timers.current.add(timer);
  }, []);

  return { collapsed, removed, begin, restore, resolve };
}
