import { describe, expect, it } from "vitest";
import ordinary from "../../../antigravity-distributions.json" with { type: "json" };
import declaration from "../../../antigravity-cli-distributions.json" with { type: "json" };
import { ANTIGRAVITY_CLI_DISTRIBUTION } from "./antigravity-cli-pins.js";

describe("Antigravity CLI pins", () => {
  it("uses the same unmodified vendor executable for ACP, quota and swarm on every platform", () => {
    expect(ordinary.version).toBe(declaration.version);
    expect(ordinary.build).toBe(declaration.build);
    expect(Object.keys(ordinary.platforms)).toEqual(Object.keys(declaration.platforms));
    for (const [target, pinned] of Object.entries(declaration.platforms)) {
      expect(ordinary.platforms[target as keyof typeof ordinary.platforms]).toMatchObject(pinned);
      expect(pinned.entries).toHaveLength(1);
      expect(pinned.entries[0]).toMatchObject({ path: "agy", executable: true });
    }
  });

  it("compile in exactly the checked-in declaration's launch identity", () => {
    expect(ANTIGRAVITY_CLI_DISTRIBUTION).toEqual({
      version: declaration.version,
      build: declaration.build,
      args: declaration.args,
      environment: declaration.environment,
      platforms: Object.fromEntries(Object.entries(declaration.platforms).map(([target, item]) => [target, {
        executable: item.executable, closureSha256: item.closureSha256, entries: item.entries,
      }])),
    });
  });
});
