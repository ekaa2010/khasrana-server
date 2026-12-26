"use strict";
// npm test: run the pure engine suite, then the WebSocket suites against
// a local server on ws://localhost:8080 (the suites' default TEST_URL).
// If a server is already listening on 8080 it is used as-is; otherwise
// this runner spawns one and shuts it down afterwards.
const { spawn } = require("child_process");
const http = require("http");
const path = require("path");

const SUITES = ["test-engine.js", "test-bitmask.js", "test-deal-fairness.js", "test-trusted-records.js", "test-idempotency.js", "test-guards.js", "test-chatfilter.js", "test.js", "test-names.js", "test-recovery.js", "test-turntimeout.js", "test-departure.js", "test-records-race.js", "test-v157-names.js", "test-v157-outcome.js", "test-v157-recovery.js", "test-v157-authadmission.js", "test-v157-cacheexpiry.js", "test-v157-lifecycle.js", "test-v157-envguard.js", "test-v157-authbudget.js", "test-fairness-oracle.js", "test-departure-boundary.js", "test-v158-roundboundary.js", "test-v158-departure.js", "test-v158-fad.js", "test-v159-econ-latency.js", "test-v159r2-ratelimit.js", "test-v159r2-history.js", "test-v159r2-closure.js", "test-v160-mm-unit.js", "test-v160-matchmaking.js"];
const PORT = 8080;

function health() {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: PORT, path: "/health", timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}

function run(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, file)], {
      stdio: "inherit",
      // Suites that exercise the durable records queue get throwaway
      // outbox/dead-letter files in the temp dir, never in the repo.
      env: Object.assign({}, process.env, {
        KHASRANA_OUTBOX_PATH: path.join(require("os").tmpdir(), "khasrana-test-outbox-" + process.pid + ".jsonl"),
        KHASRANA_DEADLETTER_PATH: path.join(require("os").tmpdir(), "khasrana-test-deadletter-" + process.pid + ".jsonl"),
      }),
    });
    child.on("exit", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
}

(async () => {
  let serverChild = null;
  if (await health()) {
    console.log("[run-tests] a server is already listening on :" + PORT + " — using it");
  } else {
    serverChild = spawn(process.execPath, [path.join(__dirname, "server.js")], {
      env: Object.assign({}, process.env, { PORT: String(PORT) }),
      stdio: "inherit",
    });
    let up = false;
    for (let i = 0; i < 50 && !up; i++) { await new Promise((r) => setTimeout(r, 200)); up = await health(); }
    if (!up) { console.error("[run-tests] local server did not come up"); serverChild.kill(); process.exit(1); }
    console.log("[run-tests] local server up on :" + PORT);
  }

  let failed = 0;
  for (const suite of SUITES) {
    console.log("\n===== " + suite + " =====");
    if (!await run(suite)) { failed++; console.log("[run-tests] FAILED: " + suite); }
  }

  if (serverChild) serverChild.kill();
  console.log(failed ? "\n[run-tests] " + failed + " suite(s) failed" : "\n[run-tests] all suites passed");
  process.exit(failed ? 1 : 0);
})();
