import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";

// The plugin host `issues.list` pages in SQL after the privacy predicate. These
// checks complement upstream's paging test with what it does not cover: private
// issues interleaved between pages, and numeric-string `limit`/`offset`.

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres plugin issues.list paging tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function createEventBusStub() {
  return {
    forPlugin() {
      return { emit: async () => {}, subscribe: () => {} };
    },
  } as any;
}

describeEmbeddedPostgres("plugin issues.list paging", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-issues-paging-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("pages once, with private issues filtered before paging", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const base = Date.UTC(2026, 0, 1);
    const openIds: string[] = [];
    const privateIds: string[] = [];
    const rows = Array.from({ length: 9 }, (_, index) => {
      const id = randomUUID();
      // Interleave private issues so a post-paging privacy filter would
      // produce short pages.
      const visibility = index === 2 || index === 5 ? "private" : "open";
      (visibility === "private" ? privateIds : openIds).push(id);
      return {
        id,
        companyId,
        title: `Paged issue ${index}`,
        status: "todo",
        priority: "medium",
        visibility,
        createdAt: new Date(base + index * 60_000),
        updatedAt: new Date(base + index * 60_000),
      };
    });
    await db.insert(issues).values(rows as any);
    const services = buildHostServices(db, "plugin-record-id", "paperclip.slack-digest", createEventBusStub());

    const all = (await services.issues.list({ companyId })).map((issue) => issue.id);
    expect(all).toHaveLength(7);
    expect(new Set(all)).toEqual(new Set(openIds));

    const pages: string[][] = [];
    for (let offset = 0; offset < 9; offset += 3) {
      const page = (await services.issues.list({ companyId, limit: 3, offset })).map((issue) => issue.id);
      expect(page).toEqual(all.slice(offset, offset + 3));
      pages.push(page);
    }
    expect(pages.map((page) => page.length)).toEqual([3, 3, 1]);
    const union = pages.flat();
    expect(union).toHaveLength(new Set(union).size);
    expect(union).toEqual(all);

    const stringPage = (await services.issues.list({ companyId, limit: "3", offset: "3" } as any))
      .map((issue) => issue.id);
    const numberPage = (await services.issues.list({ companyId, limit: 3, offset: 3 })).map((issue) => issue.id);
    expect(stringPage).toEqual(numberPage);
    expect(stringPage).toEqual(all.slice(3, 6));

    await expect(services.issues.list({ companyId, limit: 0 })).resolves.toEqual([]);

    for (const id of [...all, ...union, ...stringPage]) {
      expect(privateIds).not.toContain(id);
    }
  });
});
