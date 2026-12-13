import { eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { agentInstructionRevisionService } from "./agent-instruction-revisions.js";
import { hasUnsettledLocalInstructionCopies } from "./agent-instruction-copy-preservation.js";
import { agentInstructionsBundleMode, agentInstructionsService, deriveBundleState } from "./agent-instructions.js";
import { restoreInstructionsBundleBinding } from "./import-instructions-binding.js";
import type { AuthorizationActor } from "./authorization.js";

export type { AuthorizationActor as ImportInstructionActor };

const IMPORT_ENTRY_FILE = "AGENTS.md";

type ImportedAgent = { id: string; companyId: string; name: string; adapterConfig: Record<string, unknown> };

export type ExistingAgentInstructionsImportResult =
  | { status: "applied"; adapterConfig: Record<string, unknown>; revisionId: string | null; changed: boolean; warnings: string[] }
  | { status: "skipped"; reason: string };

function errorCode(err: unknown) {
  if (!(err instanceof HttpError) || !err.details || typeof err.details !== "object") return null;
  const code = (err.details as Record<string, unknown>).code;
  return typeof code === "string" ? code : null;
}

export function isInstructionRevisionRequired(err: unknown) {
  return errorCode(err) === "INSTRUCTION_REVISION_REQUIRED";
}

/**
 * Write an imported AGENTS.md bundle over an existing agent whose entry is
 * already versioned (or whose current entry bytes differ), through the
 * canonical revision service. The current head is the base, so a concurrent
 * change is refused instead of overwritten; an unsettled local working copy
 * is refused before reading. Identical content records nothing.
 */
export async function importExistingAgentInstructions(
  db: Db,
  input: {
    agent: ImportedAgent;
    files: Record<string, string>;
    actor: AuthorizationActor | null;
    /** Test seam for interleaving a concurrent writer. */
    revisions?: ReturnType<typeof agentInstructionRevisionService>;
  },
): Promise<ExistingAgentInstructionsImportResult> {
  const { agent, files, actor } = input;
  const target = { companyId: agent.companyId, agentId: agent.id };
  const entryFile = deriveBundleState(agent).entryFile;
  if (entryFile !== IMPORT_ENTRY_FILE) {
    return { status: "skipped", reason: `Configured instructions entry ${entryFile} differs from the imported ${IMPORT_ENTRY_FILE}; save it through the instructions editor.` };
  }
  if (await hasUnsettledLocalInstructionCopies(db, target)) {
    return { status: "skipped", reason: "A run has an unsettled local working copy of these instructions; save or resolve it, then import again." };
  }
  if (!actor) {
    return { status: "skipped", reason: "Updating versioned instructions requires an authenticated importing actor." };
  }
  const revisions = input.revisions ?? agentInstructionRevisionService(db);
  const instructions = agentInstructionsService(db);
  const incoming = files[IMPORT_ENTRY_FILE] ?? "";
  const warnings: string[] = [];
  let revisionId: string | null;
  let changed = false;
  try {
    const baseline = await revisions.readCurrent(target, actor);
    revisionId = baseline?.revision.id ?? null;
    if (baseline?.content !== incoming) {
      const receipt = await revisions.commit({
        ...target,
        entryFile,
        content: incoming,
        baseRevisionId: revisionId,
        source: actor.type === "board" ? "board" : "api",
      }, actor);
      revisionId = receipt.revision.id;
      changed = receipt.changed;
    }
  } catch (err) {
    const code = errorCode(err);
    const message = err instanceof Error ? err.message : String(err);
    return { status: "skipped", reason: code ? `${message} (${code})` : message };
  }

  // Supporting files are not versioned; only write the ones that differ, and
  // keep local-only files rather than replacing the whole bundle.
  const [current] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, agent.id));
  let refreshed: ImportedAgent = current ? { ...agent, adapterConfig: current.adapterConfig as Record<string, unknown> } : agent;
  const existing = (await instructions.exportFiles(refreshed)).files;
  for (const [relativePath, content] of Object.entries(files)) {
    if (relativePath === IMPORT_ENTRY_FILE || existing[relativePath] === content) continue;
    try {
      const written = await instructions.writeFile(refreshed, relativePath, content);
      refreshed = { ...refreshed, adapterConfig: written.adapterConfig };
      changed = true;
    } catch (err) {
      warnings.push(`Failed to update instructions file ${relativePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const adapterConfig = { ...refreshed.adapterConfig };
  delete adapterConfig.promptTemplate;
  delete adapterConfig.bootstrapPromptTemplate;
  return { status: "applied", adapterConfig, revisionId, changed, warnings };
}

const INSTRUCTIONS_BINDING_KEYS = ["instructionsBundleMode", "instructionsRootPath", "instructionsEntryFile", "instructionsFilePath"] as const;

/** Imported adapter config never carries an instructions binding; an update
 * keeps the existing managed one so a refused instructions write still leaves
 * the agent bound to its current, versioned bundle. */
function withExistingManagedInstructionsBinding<A extends ImportedAgent>(
  agent: A,
  existing: { companyId: string; id: string; name: string; adapterConfig: Record<string, unknown> } | null | undefined,
): A {
  if (!existing || existing.adapterConfig.instructionsBundleMode !== "managed"
    || agentInstructionsBundleMode(existing) !== "managed") return agent;
  const adapterConfig = { ...agent.adapterConfig };
  for (const key of INSTRUCTIONS_BINDING_KEYS) {
    if (existing.adapterConfig[key] !== undefined) adapterConfig[key] = existing.adapterConfig[key];
  }
  return { ...agent, adapterConfig };
}

/**
 * Company import's instructions step for an agent it updates in place. It
 * replaces the bundle unversioned, as upstream does; when the entry is
 * versioned (`INSTRUCTION_REVISION_REQUIRED`) it keeps the agent's managed
 * binding and commits the incoming AGENTS.md as a new revision on the current
 * head, attributed to the importing actor. `outcome` is set when the
 * instructions were not updated, so the import reports the agent as skipped.
 */
export async function importUpdatedAgentInstructions<A extends ImportedAgent>(
  db: Db,
  deps: {
    instructions: Pick<ReturnType<typeof agentInstructionsService>, "materializeManagedBundle">;
    updateAgent: (id: string, patch: { adapterConfig: Record<string, unknown> }) => Promise<A | null>;
  },
  input: {
    agent: A;
    existing: { companyId: string; id: string; name: string; adapterConfig: Record<string, unknown> } | null | undefined;
    files: Record<string, string>;
    slug: string;
    actor: AuthorizationActor | null | undefined;
    actorUserId: string | null | undefined;
    warnings: string[];
  },
): Promise<{ agent: A; outcome?: { action: "skipped"; reason: string } }> {
  const { files, slug, warnings } = input;
  const agent = withExistingManagedInstructionsBinding(input.agent, input.existing);
  try {
    const materialized = await deps.instructions.materializeManagedBundle(agent, files, {
      clearLegacyPromptTemplate: true,
      replaceExisting: true,
    });
    return { agent: await deps.updateAgent(agent.id, { adapterConfig: materialized.adapterConfig }) ?? input.agent };
  } catch (err) {
    if (!isInstructionRevisionRequired(err)) {
      warnings.push(`Failed to materialize instructions bundle for ${slug}: ${err instanceof Error ? err.message : String(err)}`);
      const restored = await restoreInstructionsBundleBinding(
        { update: deps.updateAgent },
        input.agent,
        input.existing?.adapterConfig,
      );
      return { agent: restored };
    }
  }
  // A versioned or locally changed entry cannot be replaced unversioned.
  const bound = agent === input.agent ? agent : await deps.updateAgent(agent.id, { adapterConfig: agent.adapterConfig }) ?? agent;
  const canonical = await importExistingAgentInstructions(db, {
    agent: bound,
    files,
    actor: input.actor ?? (input.actorUserId ? { type: "board", userId: input.actorUserId } : null),
  });
  if (canonical.status === "skipped") {
    warnings.push(`Skipped instructions update for ${slug}: ${canonical.reason}`);
    return { agent: bound, outcome: { action: "skipped", reason: `Instructions were not updated: ${canonical.reason}` } };
  }
  warnings.push(...canonical.warnings.map((warning) => `${slug}: ${warning}`));
  return { agent: await deps.updateAgent(bound.id, { adapterConfig: canonical.adapterConfig }) ?? bound };
}
