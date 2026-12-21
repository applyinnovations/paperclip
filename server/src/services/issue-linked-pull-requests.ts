import { and, eq, ilike, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  externalObjectMentions,
  issueComments,
  issueExecutionDecisions,
  issueWorkProducts,
  pluginEntities,
} from "@paperclipai/db";
import { REVIEWED_TARGET_NO_PR, parseReviewedSha, parseReviewedTarget } from "@paperclipai/shared";
import { extractLinkedPullRequestUrls } from "./reviewed-target-no-pr.js";

/**
 * Text-derived external object mention sources. A pull request URL typed into
 * an issue's text is a reference, not ownership: `findIssueOwnedPullRequests`
 * ignores these, `findIssueLinkedPullRequests` counts them.
 */
const TEXT_MENTION_SOURCE_KINDS = new Set(["title", "description", "comment", "document"]);

type PullRequestLinks = Map<string, string>;

function newPullRequestLinks(): PullRequestLinks {
  return new Map();
}

/** Keyed case-insensitively so one PR linked in several places is listed once. */
function addPullRequestLink(links: PullRequestLinks, url: string) {
  const key = url.replace(/\/+$/, "").toLowerCase();
  if (!links.has(key)) links.set(key, url);
}

/**
 * The pull requests an issue owns through structured records: `pull_request`
 * work products, pull-request external object mentions and issue-scoped plugin
 * entities (e.g. `paperclip-plugin-github` link records). With
 * `includeTextMentions: false`, mentions derived from the issue's title,
 * description, comments or documents are skipped.
 */
async function addStructuredPullRequestLinks(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string },
  links: PullRequestLinks,
  options: { includeTextMentions: boolean },
): Promise<void> {
  const [workProducts, mentions, entities] = await Promise.all([
    selectPullRequestWorkProducts(db, input),
    db
      .select({
        id: externalObjectMentions.id,
        objectType: externalObjectMentions.objectType,
        sourceKind: externalObjectMentions.sourceKind,
        url: externalObjectMentions.sanitizedDisplayUrl,
      })
      .from(externalObjectMentions)
      .where(
        and(
          eq(externalObjectMentions.companyId, input.companyId),
          eq(externalObjectMentions.sourceIssueId, input.issueId),
        ),
      ),
    selectPullRequestPluginEntities(db, input),
  ]);

  for (const product of workProducts) {
    addPullRequestLink(links, product.url?.trim() || `work-product:${product.id}`);
  }
  for (const mention of mentions) {
    if (!options.includeTextMentions && TEXT_MENTION_SOURCE_KINDS.has(mention.sourceKind)) continue;
    const [url] = extractLinkedPullRequestUrls([mention.url]);
    if (url) addPullRequestLink(links, url);
    else if (mention.objectType === "pull_request") {
      addPullRequestLink(links, mention.url?.trim() || `external-object-mention:${mention.id}`);
    }
  }
  for (const entity of entities) {
    const [url] = extractLinkedPullRequestUrls([entity.externalId, entity.title]);
    addPullRequestLink(links, url ?? `plugin-entity:${entity.id}`);
  }
}

/**
 * The pull requests an issue owns (APP-3751): structured links only, never PR
 * URLs written in its text. A manager relaxing `requireReviewedSha` states the
 * issue is not a PR build, which this must not contradict.
 */
export async function findIssueOwnedPullRequests(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string },
): Promise<string[]> {
  const links = newPullRequestLinks();
  await addStructuredPullRequestLinks(db, input, links, { includeTextMentions: false });
  return [...links.values()];
}

/**
 * Every pull request linked to an issue: its `pull_request` work products, any
 * pull-request external object mention or issue-scoped plugin entity (e.g.
 * `paperclip-plugin-github` link records), and any GitHub PR reference
 * (matched case-insensitively) in its title, description, comments (deleted
 * ones included), recorded execution decisions and the pending comment.
 * Fail-closed by design: anything that looks like a PR counts, so the
 * `Reviewed-SHA` waiver only applies to an issue with nothing PR-shaped
 * attached.
 */
export async function findIssueLinkedPullRequests(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    issueId: string;
    title?: string | null;
    description?: string | null;
    pendingComment?: string | null;
  },
): Promise<string[]> {
  const links = newPullRequestLinks();
  const [, comments, decisions] = await Promise.all([
    addStructuredPullRequestLinks(db, input, links, { includeTextMentions: true }),
    db
      .select({ body: issueComments.body })
      .from(issueComments)
      .where(and(eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId))),
    db
      .select({ body: issueExecutionDecisions.body })
      .from(issueExecutionDecisions)
      .where(
        and(
          eq(issueExecutionDecisions.companyId, input.companyId),
          eq(issueExecutionDecisions.issueId, input.issueId),
        ),
      ),
  ]);
  for (const url of extractLinkedPullRequestUrls([
    input.title,
    input.description,
    input.pendingComment,
    ...comments.map((row) => row.body),
    ...decisions.map((row) => row.body),
  ])) {
    addPullRequestLink(links, url);
  }
  return [...links.values()];
}

type IssueRef = { companyId: string; issueId: string };

function selectPullRequestWorkProducts(db: Pick<Db, "select">, input: IssueRef) {
  return db
    .select({ id: issueWorkProducts.id, url: issueWorkProducts.url })
    .from(issueWorkProducts)
    .where(
      and(
        eq(issueWorkProducts.companyId, input.companyId),
        eq(issueWorkProducts.issueId, input.issueId),
        eq(issueWorkProducts.type, "pull_request"),
      ),
    );
}

function selectPullRequestPluginEntities(db: Pick<Db, "select">, input: IssueRef) {
  return db
    .select({
      id: pluginEntities.id,
      entityType: pluginEntities.entityType,
      externalId: pluginEntities.externalId,
      title: pluginEntities.title,
    })
    .from(pluginEntities)
    .where(
      and(
        // Issue ids are globally unique; no company filter, so an entity
        // stored without a company still counts (fail closed).
        eq(pluginEntities.scopeKind, "issue"),
        eq(pluginEntities.scopeId, input.issueId),
        or(
          ilike(pluginEntities.entityType, "%pull%"),
          ilike(pluginEntities.externalId, "%/pull%"),
          ilike(pluginEntities.title, "%/pull%"),
        ),
      ),
    );
}

function attachedPullRequestRefs(
  workProducts: ReadonlyArray<{ id: string; url: string | null }>,
  entities: ReadonlyArray<{ id: string; externalId: string | null; title: string | null }>,
): string[] {
  return [
    ...workProducts.map((product) => product.url?.trim() || `work-product:${product.id}`),
    ...entities.map(
      (entity) => extractLinkedPullRequestUrls([entity.externalId, entity.title])[0] ?? `plugin-entity:${entity.id}`,
    ),
  ];
}

/**
 * The pull requests an issue itself carries: its `pull_request` work products
 * and issue-scoped plugin entities that look like a PR (the GitHub plugin's
 * link records). Unlike `findIssueLinkedPullRequests`, free-text PR URLs in the
 * title, description or comments don't count: they reference other work, not
 * this issue's own PR (APP-3779).
 */
export async function findIssueAttachedPullRequests(
  db: Pick<Db, "select">,
  input: IssueRef,
): Promise<string[]> {
  const [workProducts, entities] = await Promise.all([
    selectPullRequestWorkProducts(db, input),
    selectPullRequestPluginEntities(db, input),
  ]);
  return attachedPullRequestRefs(workProducts, entities);
}

/** True when any stage of a stored execution policy is flagged `requireReviewedSha`. */
function policyRequiresReviewedSha(policy: unknown): boolean {
  const stages = (policy as { stages?: unknown } | null | undefined)?.stages;
  return (
    Array.isArray(stages) &&
    stages.some((stage) => (stage as { requireReviewedSha?: unknown } | null)?.requireReviewedSha === true)
  );
}

/**
 * The `linkedPullRequests` transition input for an approval comment. Looked up
 * when the comment has no valid `Reviewed-SHA` and either the issue's stored
 * policy has a `requireReviewedSha` stage or the comment carries
 * `Reviewed-Target: no-pr`; otherwise undefined (the transition never needs it
 * then, and an unchecked list fails closed). `patched` carries a title and
 * description set in the same request: both the stored and the patched text
 * count, so one request can neither drop a PR link nor add one to get the
 * waiver.
 */
export async function linkedPullRequestsForReviewedShaWaiver(
  db: Pick<Db, "select">,
  issue: {
    companyId: string;
    id: string;
    title?: string | null;
    description?: string | null;
    executionPolicy?: unknown;
  },
  commentBody: string | null | undefined,
  patched?: { title?: unknown; description?: unknown },
): Promise<string[] | undefined> {
  if (parseReviewedSha(commentBody) !== null) return undefined;
  if (
    !policyRequiresReviewedSha(issue.executionPolicy) &&
    parseReviewedTarget(commentBody) !== REVIEWED_TARGET_NO_PR
  ) {
    return undefined;
  }
  return findIssueLinkedPullRequests(db, {
    companyId: issue.companyId,
    issueId: issue.id,
    title: joinText(issue.title, patched?.title),
    description: joinText(issue.description, patched?.description),
    pendingComment: commentBody,
  });
}

function joinText(...texts: unknown[]): string {
  return texts.filter((text): text is string => typeof text === "string").join("\n");
}
