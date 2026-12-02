import { describeError } from "../api/errors";
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useLocation } from "@/lib/router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { approvalsApi } from "../api/approvals";
import { agentsApi } from "../api/agents";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { PageTabBar } from "../components/PageTabBar";
import { Tabs } from "@/components/ui/tabs";
import { Search, ShieldCheck } from "lucide-react";
import { ApprovalCard } from "../components/ApprovalCard";
import { ExecutionStageApprovalCard } from "../components/ExecutionStageApprovalCard";
import {
  DismissibleApprovalRow,
  useOptimisticApprovalDismissals,
} from "../components/DismissibleApprovalRow";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import {
  APPROVAL_LIST_PREFERENCES_STORAGE_KEY,
  APPROVAL_SORT_OPTIONS,
  buildApprovalListEntry,
  compareApprovalEntries,
  filterApprovalEntriesExceptReadiness,
  matchesReadiness,
  parseApprovalListPreferences,
  type ApprovalListPreferences,
  type ApprovalReadinessFilter,
} from "../lib/approval-board";

type StatusFilter = "pending" | "all";

function isOpenApproval(status: string) {
  return status === "pending" || status === "revision_requested";
}

function readStoredPreferences(): ApprovalListPreferences {
  try {
    return parseApprovalListPreferences(localStorage.getItem(APPROVAL_LIST_PREFERENCES_STORAGE_KEY));
  } catch {
    return parseApprovalListPreferences(null);
  }
}

function useApprovalListPreferences() {
  const [prefs, setPrefs] = useState<ApprovalListPreferences>(readStoredPreferences);
  const update = (patch: Partial<ApprovalListPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(APPROVAL_LIST_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Storage can be unavailable (private mode / quota); keep in-memory state.
      }
      return next;
    });
  };
  return [prefs, update] as const;
}

const READINESS_TABS: ReadonlyArray<{ value: ApprovalReadinessFilter; label: string }> = [
  { value: "ready", label: "Ready to approve" },
  { value: "blocked", label: "Blocked / Stale" },
  { value: "all", label: "All" },
];

export function Approvals() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const pathSegment = location.pathname.split("/").pop() ?? "pending";
  const statusFilter: StatusFilter = pathSegment === "all" ? "all" : "pending";
  const [actionError, setActionError] = useState<string | null>(null);
  const [prefs, updatePrefs] = useApprovalListPreferences();
  const [search, setSearch] = useState("");
  const dismissals = useOptimisticApprovalDismissals();

  useEffect(() => {
    setBreadcrumbs([{ label: "Approvals" }]);
  }, [setBreadcrumbs]);

  const approvalsQuery = useQuery({
    queryKey: queryKeys.approvals.list(selectedCompanyId!),
    queryFn: () => approvalsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data, isLoading } = approvalsQuery;
  const approvalsView = useQueryView(approvalsQuery);

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const approveMutation = useMutation({
    mutationFn: (id: string) => approvalsApi.approve(id),
    onSuccess: (_approval, id) => {
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(selectedCompanyId!) });
      navigate(`/approvals/${id}?resolved=approved`);
    },
    onError: (err) => {
      setActionError(describeError(err, { action: "approve this request" }).body);
    },
  });

  const rejectMutation = useMutation({
    mutationFn: (id: string) => approvalsApi.reject(id),
    onSuccess: () => {
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(selectedCompanyId!) });
    },
    onError: (err) => {
      setActionError(describeError(err, { action: "reject this request" }).body);
    },
  });

  // Entries are built once per data change; filters/sort run over them.
  // Decided cards leave the list once their collapse finishes, even if a
  // refetch that started before the decision still reports them pending.
  const entries = useMemo(
    () =>
      (data ?? [])
        .filter((approval) => !(dismissals.removed.has(approval.id) && isOpenApproval(approval.status)))
        .map(buildApprovalListEntry),
    [data, dismissals.removed],
  );
  const pendingCount = useMemo(
    () => entries.filter((e) => e.approval.status === "pending" || e.approval.status === "revision_requested").length,
    [entries],
  );
  const projectOptions = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const entry of entries) {
      if (entry.projectKey && !byKey.has(entry.projectKey)) {
        byKey.set(entry.projectKey, entry.projectLabel ?? entry.projectKey);
      }
    }
    return [...byKey.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [entries]);

  const { visible, readinessCounts } = useMemo(() => {
    const statusScoped = entries.filter(
      (e) => statusFilter === "all" || e.approval.status === "pending" || e.approval.status === "revision_requested",
    );
    const scoped = filterApprovalEntriesExceptReadiness(statusScoped, {
      priority: prefs.priority,
      project: prefs.project,
      type: prefs.type,
      search,
    });
    const counts = { ready: 0, blocked: 0, all: scoped.length };
    for (const e of scoped) counts[e.readiness.readiness] += 1;
    const readiness = statusFilter === "pending" ? prefs.readiness : "all";
    return {
      visible: scoped.filter((e) => matchesReadiness(e, readiness)).sort(compareApprovalEntries(prefs.sort)),
      readinessCounts: counts,
    };
  }, [entries, statusFilter, prefs, search]);
  const filtered = visible.map((e) => e.approval);
  const hasActiveFilters =
    prefs.priority !== "all" || prefs.project !== "all" || prefs.type !== "all" || search.trim() !== "";

  if (!selectedCompanyId) {
    return <p className="text-sm text-muted-foreground">Select an organization first.</p>;
  }

  // Keep loaded approvals on screen through a failed refetch; only a real
  // failure, or an outage before the first load, replaces the page.
  if (isLoading || approvalsView.kind === "reconnecting") {
    return <PageSkeleton variant="approvals" />;
  }
  if (approvalsView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={approvalsView.error}
        action="load approvals"
        onRetry={approvalsView.retry}
        retrying={approvalsView.isFetching}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <Tabs value={statusFilter} onValueChange={(v) => navigate(`/approvals/${v}`)}>
          <PageTabBar items={[
            { value: "pending", label: <>Pending{pendingCount > 0 && (
              <Badge variant="ghost" className={cn(
                "ml-1.5 px-1.5 text-(length:--text-nano)",
                "bg-yellow-500/20 text-yellow-500"
              )}>
                {pendingCount}
              </Badge>
            )}</> },
            { value: "all", label: "All" },
          ]} />
        </Tabs>
      </div>

      <div className="space-y-2" data-testid="approvals-toolbar">
        {statusFilter === "pending" && (
          <div role="tablist" aria-label="Readiness" className="inline-flex flex-wrap gap-1 rounded-lg border border-border/70 bg-muted/30 p-0.5">
            {READINESS_TABS.map((tab) => {
              const active = prefs.readiness === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`approvals-readiness-${tab.value}`}
                  onClick={() => updatePrefs({ readiness: tab.value })}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    active ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tab.label}
                  <span className="ml-1.5 text-muted-foreground">{readinessCounts[tab.value]}</span>
                </button>
              );
            })}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search issue, PR #, title or brief…"
              aria-label="Search approvals"
              className="h-8 pl-8 text-sm"
            />
          </div>
          <NativeSelect
            aria-label="Sort approvals"
            value={prefs.sort}
            onChange={(event) => updatePrefs({ sort: event.target.value as ApprovalListPreferences["sort"] })}
            className="h-8 w-auto py-1 text-xs"
          >
            {APPROVAL_SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                Sort: {option.label}
              </option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Filter by priority"
            value={prefs.priority}
            onChange={(event) => updatePrefs({ priority: event.target.value as ApprovalListPreferences["priority"] })}
            className="h-8 w-auto py-1 text-xs"
          >
            <option value="all">All priorities</option>
            <option value="critical">Critical</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </NativeSelect>
          <NativeSelect
            aria-label="Filter by project"
            value={prefs.project}
            onChange={(event) => updatePrefs({ project: event.target.value })}
            className="h-8 w-auto max-w-48 py-1 text-xs"
          >
            <option value="all">All projects</option>
            {prefs.project !== "all" && !projectOptions.some(([key]) => key === prefs.project) && (
              <option value={prefs.project}>Selected project</option>
            )}
            {projectOptions.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Filter by approval type"
            value={prefs.type}
            onChange={(event) => updatePrefs({ type: event.target.value as ApprovalListPreferences["type"] })}
            className="h-8 w-auto py-1 text-xs"
          >
            <option value="all">All types</option>
            <option value="board">Board Approval</option>
            <option value="governance">Governance</option>
          </NativeSelect>
        </div>
      </div>

      {actionError && <p role="alert" className="text-sm text-destructive">{actionError}</p>}

      {filtered.length === 0 && (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <ShieldCheck className="h-8 w-8 text-muted-foreground/30 mb-3" />
          <p className="text-sm text-muted-foreground">
            {hasActiveFilters
              ? "No approvals match these filters."
              : statusFilter === "pending"
                ? prefs.readiness === "ready" && readinessCounts.blocked > 0
                  ? "Nothing ready to approve — check Blocked / Stale."
                  : prefs.readiness === "blocked"
                    ? "No blocked or stale approvals."
                    : "No pending approvals."
                : "No approvals yet."}
          </p>
        </div>
      )}

      {filtered.length > 0 && (
        <div className="flex flex-col" data-testid="approvals-list">
          {filtered.map((approval) =>
            approval.type === "issue_execution_stage" ? (
              <DismissibleApprovalRow
                key={approval.id}
                collapsed={statusFilter === "pending" && dismissals.collapsed.has(approval.id)}
              >
                <ExecutionStageApprovalCard
                  approval={approval}
                  agents={agents}
                  onDecisionStart={() => dismissals.begin(approval.id)}
                  onDecisionError={() => dismissals.restore(approval.id)}
                  onResolved={() => dismissals.resolve(approval.id)}
                />
              </DismissibleApprovalRow>
            ) : (
              <DismissibleApprovalRow key={approval.id} collapsed={false}>
                <ApprovalCard
                  approval={approval}
                  requesterAgent={approval.requestedByAgentId ? (agents ?? []).find((a) => a.id === approval.requestedByAgentId) ?? null : null}
                  onApprove={() => approveMutation.mutate(approval.id)}
                  onReject={() => rejectMutation.mutate(approval.id)}
                  detailLink={`/approvals/${approval.id}`}
                  isPending={approveMutation.isPending || rejectMutation.isPending}
                  pendingAction={
                    approveMutation.isPending ? "approve" : rejectMutation.isPending ? "reject" : null
                  }
                />
              </DismissibleApprovalRow>
            ),
          )}
        </div>
      )}
    </div>
  );
}
