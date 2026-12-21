import { randomUUID } from "node:crypto";
import type { LifecycleDriver, LifecycleStore, LifecycleFailure, LifecycleAgent } from "./ports.js";
import { isLifecycleWorkPending } from "../domain/policy.js";
import { lifecycleFailureCode, lifecycleFailureMessage, lifecycleVerificationNeedsRetry, LifecycleStepTimedOut } from "./failure.js";

/** A step that stays pending this long stops retrying, records a classified
 * error and waits for Retry (or, for a pause, a resume). */
export const LIFECYCLE_PENDING_CEILING_MS = 30 * 60_000;

/** Database leases protect each attempt across server processes. */
export function createLifecycleWorker(store: LifecycleStore, driver: LifecycleDriver, reportFailure: (context: LifecycleFailure, error: unknown) => void, canRun = () => true,
  reportPending: (context: LifecycleFailure) => void = () => {}) {
  let stopped = false;
  const active = new Map<string, Promise<void>>();
  let running: Promise<void> | undefined;

  async function attempt<T>(context: LifecycleFailure, work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) { reportFailure(context, error); throw error; }
  }

  /**
   * Park a pending step: retry shortly, but end it once it exceeds the ceiling.
   * `problem` is a failure message to show while the step stays pending.
   */
  function deferPending(agent: LifecycleAgent, owner: string, context: LifecycleFailure, pendingReason: string,
    started: string | undefined, problem: string | null = null) {
    const now = new Date();
    const pendingSince = started && !Number.isNaN(Date.parse(started)) ? started : now.toISOString();
    const pending: LifecycleFailure = { ...context, waitingFor: pendingReason, pendingForMs: now.getTime() - Date.parse(pendingSince) };
    if (pending.pendingForMs! < LIFECYCLE_PENDING_CEILING_MS) {
      if (!started) reportPending(pending);
      return store.defer(agent, owner, problem, now, { pendingReason, pendingSince });
    }
    const error = new LifecycleStepTimedOut(pending.waitingFor!);
    reportFailure(pending, error);
    return store.defer(agent, owner, lifecycleFailureMessage(pending, error), now, { pendingSince, retryRequired: true });
  }

  async function process(id: string) {
    phase: for (let step = 0; !stopped && canRun() && step < 8; step++) {
      const owner = randomUUID();
      const agent = await attempt({ stage: "claim", agentId: id }, () => store.claim(id, owner, new Date()));
      if (!agent || !isLifecycleWorkPending(agent.lifecycleState)) return;
      const context = { agentId: agent.id, companyId: agent.companyId, phase: agent.lifecycleState,
        operationId: agent.lifecycleOperation?.id, version: agent.lifecycleVersion,
        attempts: agent.lifecycleOperation?.attempts };
      let failureContext: LifecycleFailure = { ...context, stage: "host" };
      const runStep = <T>(stage: LifecycleFailure["stage"], work: () => Promise<T>, pluginId?: string) => {
        const stepContext = { ...context, stage, ...(pluginId ? { pluginId } : {}) };
        return attempt(stepContext, work).catch(error => { failureContext = stepContext; throw error; });
      };
      const renewal = setInterval(() => {
        void attempt({ ...context, stage: "renew" }, () => store.renew(agent, owner, new Date())).catch(() => {});
      }, 30_000);
      renewal.unref?.();
      try {
        const operation = agent.lifecycleOperation!;
        // The saved start belongs to the step that was pending. completeHost and
        // completePlugin drop it in Postgres, so the next step starts its own timer.
        let pendingSince = operation.pendingSince;
        const saved = agent.lifecycleRequiredPluginIds;
        const selecting = saved === null || (["preparing", "resuming"].includes(agent.lifecycleState)
          && !operation.hostComplete && operation.completedPluginIds.length === 0);
        const pluginIds = !selecting ? saved
          : [...new Set([...(saved ?? []), ...await runStep("select_plugins", () => driver.requiredPluginIds(agent))])];
        if ((saved === null || pluginIds.length !== saved.length) && !await runStep("save_plugins", () => store.setRequiredPlugins(agent, owner, pluginIds))) continue;
        if (!canRun()) {
          await runStep("defer", () => store.defer(agent, owner, null, new Date()));
          return;
        }
        if (!operation.hostComplete) {
          if (!await runStep("renew", () => store.renew(agent, owner, new Date()))) continue;
          const host = await runStep("host", () => driver.runHost(agent));
          if (host === "waiting") {
            if (agent.lifecycleState !== "verifying") throw new Error("Only host verification may await an external event");
            if (!await runStep("defer", () => store.defer(agent, owner, null, new Date(), { waitForSignal: true }))) continue;
            return;
          }
          if (host === "pending" || typeof host === "object") {
            const pendingReason = typeof host === "object" ? host.pending : "host_step_pending";
            const problem = typeof host === "object" && host.problem
              ? lifecycleFailureMessage({ ...context, stage: "host" }, { code: host.problem }) : null;
            if (!await runStep("defer", () => deferPending(agent, owner, { ...context, stage: "host" }, pendingReason, pendingSince, problem))) continue;
            return;
          }
          if (!await runStep("complete_host", () => store.completeHost(agent, owner))) continue;
          pendingSince = undefined;
        }
        for (const pluginId of pluginIds) {
          if (operation.completedPluginIds.includes(pluginId)) continue;
          if (!canRun()) {
            await runStep("defer", () => store.defer(agent, owner, null, new Date()));
            return;
          }
          if (!await runStep("renew", () => store.renew(agent, owner, new Date()))) continue phase;
          if (await runStep("plugin", () => driver.runPlugin(agent, pluginId), pluginId) === "pending") {
            if (!await runStep("defer", () => deferPending(agent, owner, { ...context, stage: "plugin", pluginId }, "plugin_step_pending", pendingSince))) continue phase;
            return;
          }
          if (!await runStep("complete_plugin", () => store.completePlugin(agent, owner, pluginId), pluginId)) continue phase;
          pendingSince = undefined;
        }
        const changed = await runStep("transition", () => store.change(id, "complete", { version: agent.lifecycleVersion, owner }));
        if (changed?.lifecycleState === "ready" && !stopped && canRun()) {
          // Accepted messages may already be waiting for verification. Do not
          // leave them until the periodic queue sweep. Readiness is committed;
          // a dispatch failure must not replay setup or defer the old phase.
          await attempt({ ...context, stage: "ready", phase: changed.lifecycleState,
            version: changed.lifecycleVersion, operationId: changed.lifecycleOperation?.id },
          async () => { await driver.onReady?.(changed); }).catch(() => {});
        }
        if (changed && !isLifecycleWorkPending(changed.lifecycleState)) return;
      } catch (error) {
        // Claims can defer before runHost. Only a failed host test spends this budget.
        const verificationFailures = failureContext.stage === "host" && agent.lifecycleState === "verifying"
          && lifecycleFailureCode(error) === "harness_test_failed"
          ? (agent.lifecycleOperation?.verificationFailures ?? 0) + 1 : undefined;
        failureContext = { ...failureContext, verificationFailures };
        const message = lifecycleFailureMessage(failureContext, error);
        const retryRequired = lifecycleVerificationNeedsRetry(failureContext, error);
        if (!await runStep("defer", () => retryRequired || verificationFailures !== undefined
          ? store.defer(agent, owner, message, new Date(), { retryRequired, ...(verificationFailures !== undefined ? { verificationFailures } : {}) })
          : store.defer(agent, owner, message, new Date()))) continue;
        return;
      } finally {
        clearInterval(renewal);
      }
    }
  }

  async function sweep() {
    const pending = await attempt({ stage: "scan" }, () => store.pending(100, new Date()));
    const entries = pending.values();
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
      for (const id of entries) await start(id);
    }));
  }

  function start(id: string): Promise<void> {
    if (stopped || !canRun()) return Promise.resolve();
    const existing = active.get(id);
    if (existing) return existing;
    const work = process(id).finally(() => { active.delete(id); });
    active.set(id, work);
    return work;
  }

  return {
    process: start,
    async stop() {
      stopped = true;
      await Promise.allSettled([...active.values()]);
    },
    sweep() {
      return running ??= sweep().finally(() => { running = undefined; });
    },
  };
}
