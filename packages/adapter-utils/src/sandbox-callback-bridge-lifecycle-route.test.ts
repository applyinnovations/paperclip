import { describe, expect, it } from "vitest";
import {
  authorizeSandboxCallbackBridgeRequestWithRoutes,
  HTTP2_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST,
} from "./sandbox-callback-bridge.js";

describe("sandbox callback bridge: agent lifecycle read", () => {
  const lifecycle = "/api/agents/agent-1/lifecycle";

  it.each([undefined, HTTP2_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST])("admits only GET for the lifecycle read (routes=%s)", (routes) => {
    expect(authorizeSandboxCallbackBridgeRequestWithRoutes({ method: "GET", path: lifecycle }, routes)).toBeNull();
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(authorizeSandboxCallbackBridgeRequestWithRoutes({ method, path: lifecycle }, routes))
        .toBe(`Route not allowed: ${method} ${lifecycle}`);
    }
  });

  it.each([
    { method: "POST", path: "/api/agents/agent-1/lifecycle/retry" },
    { method: "GET", path: "/api/agents/agent-1/lifecycle/retry" },
    { method: "POST", path: "/api/companies/co-1/adapters/claude_local/test-environment" },
    { method: "GET", path: "/api/companies/co-1/adapters/claude_local/test-environment" },
  ])("keeps lifecycle and test actions denied: $method $path", (request) => {
    for (const routes of [undefined, HTTP2_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST]) {
      expect(authorizeSandboxCallbackBridgeRequestWithRoutes(request, routes))
        .toBe(`Route not allowed: ${request.method} ${request.path}`);
    }
  });
});
