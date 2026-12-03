// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../lib/queryKeys";
import { PluginSettings } from "./PluginSettings";

const mockPluginsApi = vi.hoisted(() => ({
  get: vi.fn(),
  health: vi.fn(),
  dashboard: vi.fn(),
  logs: vi.fn(),
  getConfig: vi.fn(),
  listLocalFolders: vi.fn(),
  configureLocalFolder: vi.fn(),
}));

const mockSetBreadcrumbs = vi.hoisted(() => vi.fn());
const mockRoute = vi.hoisted(() => ({ pluginId: "plugin-1" }));
const mockSlots = vi.hoisted(() => ({ slots: [] as Array<Record<string, unknown>> }));

vi.mock("@/api/plugins", () => ({
  pluginsApi: mockPluginsApi,
}));

vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({
    setBreadcrumbs: mockSetBreadcrumbs,
  }),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" },
    selectedCompanyId: "company-1",
  }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  Navigate: () => null,
  useParams: () => ({ companyPrefix: "PAP", pluginId: mockRoute.pluginId }),
}));

vi.mock("@/plugins/slots", () => ({
  PluginSlotMount: ({ slot }: { slot: { id: string } }) => <div data-testid="settings-slot">{slot.id}</div>,
  usePluginSlots: () => ({ slots: mockSlots.slots }),
}));

vi.mock("@/components/PageTabBar", () => ({
  PageTabBar: () => null,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function flushReact() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  });
}

function basePlugin(overrides: Record<string, unknown> = {}) {
  return {
    id: "plugin-1",
    pluginKey: "paperclip.e2b-sandbox-provider",
    packageName: "@paperclipai/plugin-e2b",
    version: "0.1.0",
    status: "error",
    categories: ["automation"],
    manifestJson: {
      displayName: "E2B Sandbox Provider",
      version: "0.1.0",
      description: "E2B environments for Paperclip.",
      author: "Paperclip",
      capabilities: ["environment.drivers.register"],
      environmentDrivers: [
        {
          driverKey: "e2b",
          kind: "sandbox_provider",
          displayName: "E2B Cloud Sandbox",
        },
      ],
    },
    lastError: null,
    ...overrides,
  };
}

async function renderSettings(
  container: HTMLDivElement,
  experimentalSettings: Record<string, unknown> = {},
) {
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // The local-folders section is a host-path surface, so it stays hidden until
  // the managed-sandbox-only policy is known. Seed the policy as off; the tests
  // below are about folder rendering, not about the gate.
  queryClient.setQueryData(queryKeys.instance.experimentalSettings, experimentalSettings);

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <PluginSettings />
      </QueryClientProvider>,
    );
  });
  await flushReact();
  await flushReact();
  return root;
}

describe("PluginSettings with a plugin config file", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);

    mockPluginsApi.get.mockResolvedValue(basePlugin());
    mockPluginsApi.dashboard.mockResolvedValue(null);
    mockPluginsApi.health.mockResolvedValue({ pluginId: "plugin-1", status: "ready", healthy: true, checks: [] });
    mockPluginsApi.logs.mockResolvedValue([]);
    mockPluginsApi.listLocalFolders.mockResolvedValue({
      pluginId: "plugin-1",
      companyId: "company-1",
      declarations: [],
      folders: [],
    });
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
    mockRoute.pluginId = "plugin-1";
    mockSlots.slots = [];
  });

  function configurablePlugin() {
    return basePlugin({
      pluginKey: "acme.approval-gate",
      status: "ready",
      manifestJson: {
        displayName: "Approval Gate",
        version: "0.1.0",
        capabilities: [],
        instanceConfigSchema: {
          type: "object",
          properties: { mode: { type: "string", title: "Mode" } },
        },
      },
    });
  }

  it("renders a file-managed plugin config read-only with a note", async () => {
    mockPluginsApi.get.mockResolvedValue(configurablePlugin());
    mockPluginsApi.getConfig.mockResolvedValue({
      id: "config-1",
      pluginId: "plugin-1",
      companyId: "company-1",
      configJson: { mode: "enforce" },
      lastError: null,
      managedBy: "file",
    });

    const root = await renderSettings(container);

    expect(container.querySelector('[data-testid="plugin-config-managed-note"]')?.textContent)
      .toContain("PAPERCLIP_PLUGIN_CONFIG_FILE");
    expect(container.textContent).not.toContain("Save Configuration");
    const input = container.querySelector("input") as HTMLInputElement | null;
    expect(input?.value).toBe("enforce");
    expect(input?.disabled).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it("renders a file-managed pair with no stored config read-only, without Save", async () => {
    mockPluginsApi.get.mockResolvedValue(configurablePlugin());
    mockPluginsApi.getConfig.mockResolvedValue({
      id: null,
      pluginId: "plugin-1",
      companyId: "company-1",
      configJson: {},
      lastError: null,
      managedBy: "file",
      createdAt: null,
      updatedAt: null,
    });

    const root = await renderSettings(container);

    const note = container.querySelector('[data-testid="plugin-config-managed-note"]')?.textContent;
    expect(note).toContain("PAPERCLIP_PLUGIN_CONFIG_FILE");
    expect(note).toContain("has not been applied yet");
    expect(container.textContent).not.toContain("Save Configuration");
    expect((container.querySelector("input") as HTMLInputElement | null)?.disabled).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it("keeps a plugin config the file does not manage editable", async () => {
    mockPluginsApi.get.mockResolvedValue(configurablePlugin());
    mockPluginsApi.getConfig.mockResolvedValue({
      id: "config-1",
      pluginId: "plugin-1",
      companyId: "company-1",
      configJson: { mode: "shadow" },
      lastError: null,
    });

    const root = await renderSettings(container);

    expect(container.querySelector('[data-testid="plugin-config-managed-note"]')).toBeNull();
    expect(container.textContent).toContain("Save Configuration");
    expect((container.querySelector("input") as HTMLInputElement | null)?.disabled).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });
});
