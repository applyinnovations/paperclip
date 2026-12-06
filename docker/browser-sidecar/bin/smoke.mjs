// Image smoke test and cold-start measurement for paperclip-browser-sidecar.
//
//   docker run --rm --read-only --tmpfs /tmp --cap-drop ALL \
//     --security-opt no-new-privileges <image> \
//     node /opt/paperclip-browser/bin/smoke.mjs
//
// Starts the pinned Playwright server (launchServer, the same path the B3
// supervisor uses), connects to it as a client would, and takes a screenshot
// of about:blank and of a static page served on loopback. Prints one JSON line
// with timings in milliseconds from process start; the screenshots go to
// $SMOKE_OUT_DIR (default /tmp/smoke). Exits non-zero on any failure.
//
// This is a test tool only. It launches Chromium without the guard proxy, so
// the static page is served by this script and nothing else is loaded.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { chromium } from "playwright-core";

const outDir = process.env.SMOKE_OUT_DIR || "/tmp/smoke";
mkdirSync(outDir, { recursive: true });

const html = `<!doctype html><html><head><meta charset="utf-8"><title>paperclip-browser-sidecar smoke</title></head>
<body style="font-family: sans-serif; margin: 40px">
<h1>paperclip-browser-sidecar</h1>
<p>Latin: The quick brown fox jumps over the lazy dog.</p>
<p>Monospace: <code>const answer = 42;</code></p>
<p>CJK: 日本語のテキスト / 中文文本</p>
<p>Thai: ภาษาไทย</p>
<p>Emoji: 📎 ✅ 🚀</p>
</body></html>`;

const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const staticUrl = `http://127.0.0.1:${server.address().port}/`;

const timings = {};
const mark = (name) => {
  timings[name] = Math.round(performance.now());
};

let browserServer;
let browser;
try {
  browserServer = await chromium.launchServer({
    headless: true,
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });
  mark("playwrightServerReady");
  browser = await chromium.connect(browserServer.wsEndpoint());
  mark("clientConnected");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

  await page.goto("about:blank");
  const blankShot = join(outDir, "about-blank.png");
  await page.screenshot({ path: blankShot });
  mark("firstScreenshotAboutBlank");

  await page.goto(staticUrl);
  const staticShot = join(outDir, "static-page.png");
  const staticPng = await page.screenshot({ path: staticShot, fullPage: true });
  mark("firstScreenshotStaticPage");

  // A page whose text renders with no usable font comes out as a blank PNG
  // the size of about:blank's. Fail on that rather than report a pass.
  const blankPng = readFileSync(blankShot);
  if (staticPng.length <= blankPng.length * 2) {
    throw new Error(
      `static page screenshot (${staticPng.length} bytes) looks blank next to about:blank (${blankPng.length} bytes): are fonts installed?`,
    );
  }

  console.log(
    JSON.stringify({
      ok: true,
      browserVersion: browser.version(),
      timingsMsFromProcessStart: timings,
      screenshots: { [blankShot]: statSync(blankShot).size, [staticShot]: statSync(staticShot).size },
    }),
  );
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: String(error?.stack || error), timingsMsFromProcessStart: timings }));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await browserServer?.close().catch(() => {});
  server.close();
}
