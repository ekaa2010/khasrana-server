// test-records-race.js — KH-126-04 residual race suite (v127 retest).
// Each scenario runs in a CHILD process (fresh module state, own stub
// Supabase on 127.0.0.1) and prints one JSON verdict line; the parent
// aggregates. Scenarios:
//   concurrent  two simultaneous recordMatchForSeat calls, same seat key
//   retry503    RPC 503 then 200 — legitimate retry, one ledger record
//   retry429    RPC 429 (Retry-After) then 200 — one ledger record
//   lostreply   RPC applies the write but the reply is a 500 — the retry
//               meets the idempotency ledger ('duplicate') and stops
//   missing404  RPC 404 — record stays queued, readiness gate engages
//   fatal400    RPC definitive 400 — dead-letter, queue drains
//   netdown     RPC network-refused during the seat loop, provider
//               returns later — the flusher delivers exactly once
//   restart     process dies with the record queued; a fresh boot
//               recovers it from the file outbox and delivers it once
const http = require("http"), os = require("os"), path = require("path"), fs = require("fs");
const { execFileSync } = require("child_process");

const scenario = process.argv[2];

function startStub(behaviour) {
  const state = { writes: 0, mirrors: 0, rpcCalls: 0, ledger: new Set() };
  const stub = http.createServer((req, res) => {
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      let b; try { b = JSON.parse(body); } catch {}
      const send = (status, obj) => { try { res.writeHead(status, { "content-type": "application/json" }); res.end(typeof obj === "string" ? obj : JSON.stringify(obj)); } catch {} };
      if (req.url.startsWith("/rest/v1/pending_records")) {
        if (req.method === "GET") return send(200, []);
        if (req.method === "POST") { state.mirrors++; return send(201, ""); }
        if (req.method === "DELETE") return send(200, "");
      }
      if (req.url.startsWith("/rest/v1/rpc/record_match")) {
        if (!b || b.p_match_key === "__probe__") return send(400, { code: "P0001", message: "invalid result __probe__" });
        state.rpcCalls++;
        return behaviour(state, b, send);
      }
      return send(404, {});
    });
  });
  return { stub, state };
}

function recordOnce(state, b, send) {
  state.writes++;
  const k = b.p_match_key + "|" + b.p_user_id;
  const dup = state.ledger.has(k); state.ledger.add(k);
  return send(200, dup ? "duplicate" : "recorded");
}

async function childMain(name) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kh-race-"));
  const outbox = path.join(tmp, "outbox.jsonl"), dead = path.join(tmp, "dead.jsonl");
  let behaviour, extraEnv = {};
  if (name === "concurrent" || name === "retry503" || name === "retry429" || name === "lostreply") {
    let n = 0;
    behaviour = (state, b, send) => {
      n++;
      if (name === "retry503" && n === 1) return send(503, { message: "upstream down" });
      if (name === "retry429" && n === 1) { res429(send); return; }
      if (name === "lostreply" && n === 1) { // write lands, reply lies
        state.writes++; state.ledger.add(b.p_match_key + "|" + b.p_user_id);
        return send(500, { message: "reply lost" });
      }
      return recordOnce(state, b, send);
    };
    function res429(send) { send(429, { message: "slow down" }); }
  } else if (name === "missing404") {
    behaviour = (state, b, send) => send(404, { code: "PGRST202", message: "function not found" });
  } else if (name === "fatal400") {
    behaviour = (state, b, send) => send(400, { code: "22023", message: "definitive rejection" });
  } else if (name === "netdown") {
    const until = Date.now() + 700;
    behaviour = (state, b, send) => (Date.now() < until ? send(503, { message: "down" }) : recordOnce(state, b, send));
  } else if (name === "restart") {
    // Phase is chosen by env: down = RPC refuses at TCP level is hard to
    // fake with one stub, so phase "down" answers 503 to everything and
    // the parent kills the child mid-queue; phase "up" is healthy.
    if (process.env.KH_RACE_PHASE === "down") behaviour = (state, b, send) => send(503, { message: "down" });
    else behaviour = recordOnce;
    extraEnv = { KHASRANA_OUTBOX_SHARED: "1" };
    // shared outbox across the two phases:
    const shared = process.env.KH_RACE_SHARED_DIR;
    if (shared) { /* paths overridden below via env */ }
  }
  const { stub, state } = startStub(behaviour);
  await new Promise(r => stub.listen(0, "127.0.0.1", r));
  const sharedDir = process.env.KH_RACE_SHARED_DIR || tmp;
  Object.assign(process.env, {
    KHASRANA_SB_URL: "http://127.0.0.1:" + stub.address().port,
    SUPABASE_SERVICE_KEY: "service-test-key",
    KHASRANA_RECORDS_FLUSH_MS: "100",
    KHASRANA_RECORDS_BACKOFF_MS: "5",
    KHASRANA_OUTBOX_PATH: path.join(sharedDir, "outbox.jsonl"),
    KHASRANA_DEADLETTER_PATH: path.join(sharedDir, "dead.jsonl"),
    PORT: "0",
  });
  const srv = require("./server.js");
  const room = { seats: [{ name: "QA A", userId: "fake-a", authToken: "fake-a" }, { name: "QA B", userId: "fake-b", authToken: "fake-b" }] };
  const verdict = { scenario: name };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  await sleep(150);
  if (name === "concurrent") {
    await Promise.all([
      srv.recordMatchForSeat(room, 0, [10, 40], 0, "conc-key"),
      srv.recordMatchForSeat(room, 0, [10, 40], 0, "conc-key"),
    ]);
    await sleep(600);
    verdict.writes = state.writes; verdict.mirrors = state.mirrors; verdict.ledger = state.ledger.size; verdict.pending = srv.pendingRecordsCount();
    verdict.pass = verdict.writes === 1 && verdict.mirrors === 1 && verdict.ledger === 1 && verdict.pending === 0;
  } else if (name === "restart") {
    if (process.env.KH_RACE_PHASE === "down") {
      srv.recordMatchForSeat(room, 0, [10, 40], 0, "restart-key"); // not awaited: process "dies" mid-queue
      await sleep(900);
      verdict.queued = srv.pendingRecordsCount();
      console.log("VERDICT " + JSON.stringify(verdict));
      process.exit(0); // sudden death: no cleanup, outbox file is the truth
    }
    await sleep(1500); // boot recovery + flusher
    verdict.writes = state.writes; verdict.ledger = state.ledger.size; verdict.pending = srv.pendingRecordsCount();
    verdict.pass = verdict.ledger === 1 && verdict.pending === 0;
  } else {
    await srv.recordMatchForSeat(room, 0, [10, 40], 0, name + "-key");
    await sleep(name === "netdown" ? 2500 : 700);
    verdict.writes = state.writes; verdict.rpcCalls = state.rpcCalls; verdict.mirrors = state.mirrors;
    verdict.ledger = state.ledger.size; verdict.pending = srv.pendingRecordsCount();
    if (name === "retry503" || name === "retry429") verdict.pass = verdict.ledger === 1 && verdict.pending === 0 && verdict.rpcCalls >= 2;
    if (name === "lostreply") verdict.pass = verdict.ledger === 1 && verdict.pending === 0 && verdict.rpcCalls >= 2;
    if (name === "missing404") { verdict.gate = srv.matchStartBlocked(); verdict.pass = verdict.pending === 1 && verdict.gate === true && verdict.ledger === 0; }
    if (name === "fatal400") {
      let deadHas = false;
      try { deadHas = fs.readFileSync(path.join(sharedDir, "dead.jsonl"), "utf8").includes("fatal400-key"); } catch {}
      verdict.deadLettered = deadHas;
      verdict.pass = verdict.pending === 0 && deadHas && verdict.ledger === 0;
    }
    if (name === "netdown") verdict.pass = verdict.ledger === 1 && verdict.pending === 0;
  }
  console.log("VERDICT " + JSON.stringify(verdict));
  process.exit(verdict.pass ? 0 : 1);
}

if (scenario) { childMain(scenario).catch(e => { console.log("VERDICT " + JSON.stringify({ scenario, pass: false, error: String(e && e.message || e) })); process.exit(1); }); }
else {
  const names = ["concurrent", "retry503", "retry429", "lostreply", "missing404", "fatal400", "netdown"];
  let fails = 0;
  for (const n of names) {
    let out = "", code = 0;
    try { out = execFileSync(process.execPath, [__filename, n], { encoding: "utf8", timeout: 60000, env: { ...process.env } }); }
    catch (e) { out = e.stdout || ""; code = e.status || 1; }
    const line = out.split("\n").find(l => l.startsWith("VERDICT "));
    console.log((code === 0 ? "PASS " : "FAIL ") + (line ? line.slice(8) : n + " (no verdict)"));
    if (code !== 0) fails++;
  }
  // restart: two phases sharing one outbox dir
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), "kh-race-shared-"));
  const runPhase = phase => {
    try {
      const out = execFileSync(process.execPath, [__filename, "restart"], { encoding: "utf8", timeout: 60000, env: { ...process.env, KH_RACE_PHASE: phase, KH_RACE_SHARED_DIR: shared } });
      return out.split("\n").find(l => l.startsWith("VERDICT "));
    } catch (e) { return (e.stdout || "").split("\n").find(l => l.startsWith("VERDICT ")) || null; }
  };
  const v1 = runPhase("down");
  const v2 = runPhase("up");
  const okRestart = v2 && JSON.parse(v2.slice(8)).pass === true;
  console.log((okRestart ? "PASS " : "FAIL ") + "restart down:" + (v1 ? v1.slice(8) : "?") + " up:" + (v2 ? v2.slice(8) : "?"));
  if (!okRestart) fails++;
  console.log(fails === 0 ? "test-records-race: ALL PASS" : "test-records-race: " + fails + " FAILED");
  process.exit(fails ? 1 : 0);
}
