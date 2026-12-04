import { describe, expect, it } from "vitest";
import { githubTokenProfileFromPermissions } from "./github-token-profiles.js";
import { agentPermissionsSchema, updateAgentPermissionsSchema } from "./validators/agent.js";

describe("GitHub token profiles", () => {
  it("defaults to write and fails closed to read-only on an unknown value", () => {
    expect(githubTokenProfileFromPermissions(undefined)).toBe("write");
    expect(githubTokenProfileFromPermissions({})).toBe("write");
    expect(githubTokenProfileFromPermissions({ githubTokenProfile: null })).toBe("write");
    expect(githubTokenProfileFromPermissions({ githubTokenProfile: "review" })).toBe("review");
    expect(githubTokenProfileFromPermissions({ githubTokenProfile: "read-only" })).toBe("read-only");
    expect(githubTokenProfileFromPermissions({ githubTokenProfile: "admin" })).toBe("read-only");
    expect(githubTokenProfileFromPermissions({ githubTokenProfile: 1 })).toBe("read-only");
  });

  it("is accepted by the agent permission validators only with a known profile", () => {
    expect(agentPermissionsSchema.parse({ githubTokenProfile: "review" }).githubTokenProfile).toBe("review");
    expect(agentPermissionsSchema.safeParse({ githubTokenProfile: "admin" }).success).toBe(false);
    const update = { canCreateAgents: false, canAssignTasks: true };
    expect(updateAgentPermissionsSchema.parse({ ...update, githubTokenProfile: "read-only" }).githubTokenProfile).toBe("read-only");
    expect(updateAgentPermissionsSchema.safeParse({ ...update, githubTokenProfile: "admin" }).success).toBe(false);
  });
});
