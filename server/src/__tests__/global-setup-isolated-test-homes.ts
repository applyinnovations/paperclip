import type { TestProject } from "vitest/node";
import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";

declare module "vitest" {
  export interface ProvidedContext {
    paperclipIsolatedTestHomeRoot: string;
  }
}

// Forked workers can end without firing "exit", so their own cleanup is not
// reliable. Workers create their homes under this per-run directory, which the
// main process removes after every worker, and its async work, has finished.
export default function setup(project: TestProject) {
  const root = createIsolatedTestHome("paperclip-vitest-homes-");
  project.provide("paperclipIsolatedTestHomeRoot", root.home);
  return root.cleanup;
}
