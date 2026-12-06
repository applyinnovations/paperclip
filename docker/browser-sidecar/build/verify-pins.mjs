// Build-time check, run in the Dockerfile's `playwright` stage after
// `npm install playwright-core@$PLAYWRIGHT_VERSION`. Playwright ships exactly
// one chromium-headless-shell build per release (its browsers.json); fail the
// build unless the Dockerfile's CHROMIUM_VERSION pin names that build, so every
// Playwright bump also states the Chromium it brings in. Writes versions.json
// for the runtime image.
import { readFileSync, writeFileSync } from "node:fs";

const [packageDir, outFile] = process.argv.slice(2);
const { PLAYWRIGHT_VERSION, CHROMIUM_VERSION } = process.env;

const pkg = JSON.parse(readFileSync(`${packageDir}/package.json`, "utf8"));
if (pkg.version !== PLAYWRIGHT_VERSION) {
  console.error(`installed playwright-core ${pkg.version}, but PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}`);
  process.exit(1);
}

const shell = JSON.parse(readFileSync(`${packageDir}/browsers.json`, "utf8"))
  .browsers.find((browser) => browser.name === "chromium-headless-shell");
if (!shell || shell.browserVersion !== CHROMIUM_VERSION) {
  console.error(
    `playwright-core@${PLAYWRIGHT_VERSION} ships chromium-headless-shell ${shell?.browserVersion}, ` +
      `but CHROMIUM_VERSION=${CHROMIUM_VERSION}; update the pin in docker/browser-sidecar/Dockerfile`,
  );
  process.exit(1);
}

writeFileSync(
  outFile,
  `${JSON.stringify(
    {
      playwright: PLAYWRIGHT_VERSION,
      chromiumHeadlessShell: { browserVersion: shell.browserVersion, revision: shell.revision },
      node: process.versions.node,
    },
    null,
    2,
  )}\n`,
);
console.log(`pins ok: playwright-core ${PLAYWRIGHT_VERSION}, chromium-headless-shell ${shell.browserVersion} (r${shell.revision})`);
