/**
 * Decides whether a Sandbox gets the browser sidecar (APP-1574, RFC §4.1) and
 * which image it runs. The pod shape itself is in sandbox-cr-builder.ts.
 */

import { globMatch } from "./image-allowlist.js";
import type { BrowserSidecarInput } from "./sandbox-cr-builder.js";
import type { KubernetesProviderConfig } from "./types.js";

/**
 * The sidecar for this lease, or undefined when the agent did not ask for a
 * browser. An agent that asked for one never gets a sandbox without it: a
 * missing or unapproved image, or the Job backend, fails the acquire before
 * anything is created in the cluster.
 */
export function resolveBrowserSidecar(input: {
  requested: boolean;
  config: Pick<KubernetesProviderConfig, "backend" | "browserSidecar" | "imageAllowList">;
  runId: string;
}): BrowserSidecarInput | undefined {
  if (!input.requested) return undefined;
  const { config } = input;
  if (config.backend !== "sandbox-cr") {
    throw new Error(
      "Kubernetes lease: the agent has runtimeCapabilities.browser, but the browser sidecar needs the sandbox-cr backend.",
    );
  }
  const image = config.browserSidecar?.image;
  if (!image) {
    throw new Error(
      "Kubernetes lease: the agent has runtimeCapabilities.browser, but this environment sets no browserSidecar.image.",
    );
  }
  if (!config.imageAllowList.some((pattern) => globMatch(pattern, image))) {
    throw new Error(`Kubernetes lease: browser sidecar image "${image}" is not in imageAllowList.`);
  }
  return { image, runId: input.runId, devShm: config.browserSidecar?.devShm ?? true };
}
