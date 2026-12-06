// Plugin worker fixture for the memory containment tests (APP-2077).
// `health` reports the worker's execArgv and V8 heap limit; `configChanged`
// with `{ leakHeap: true }` allocates until the V8 heap is exhausted.
const readline = require("node:readline");
const v8 = require("node:v8");

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const retained = [];
function leak() {
  for (let i = 0; i < 100_000; i++) retained.push({ i, s: `leak-${i}-${retained.length}` });
  setImmediate(leak);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  const method = message.method;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { ok: true, supportedMethods: ["configChanged", "health"] } });
    return;
  }
  if (method === "health") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        status: "ok",
        details: {
          execArgv: process.execArgv.filter((arg) => !arg.startsWith("--allow-fs-")),
          heapSizeLimit: v8.getHeapStatistics().heap_size_limit,
          samplerEnvVisible: Object.keys(process.env).some((k) => k.includes("MEMORY_SAMPLER")),
        },
      },
    });
    return;
  }
  if (method === "configChanged") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    if (message.params?.config?.leakHeap) setImmediate(leak);
    return;
  }
  if (method === "shutdown") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    setImmediate(() => process.exit(0));
    return;
  }
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Unhandled method: ${method}` } });
});
