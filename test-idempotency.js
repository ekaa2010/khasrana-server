"use strict";
// Server v21 — durable trusted records (retest v90 V90-01/02, on top of
// the v20 atomic write). STEP 5 (record_match) still does the delivery:
// ONE function that commits the idempotency ledger entry, the match row
// and the ranked increment in a single transaction, keyed by the match
// key. What v21 adds is DURABILITY for the records that cannot be
// delivered yet:
//   - a FILE outbox (append + fsync before a record counts as queued;
//     atomic rewrite on removal) — the queue survives a process restart;
//   - a Supabase MIRROR (pending_records, STEP 6) — the queue survives
//     even a full redeploy; boot recovery merges it back;
//   - NO silent loss: a 404 no longer drops a queued record, and the
//     only exit besides delivery is the 7-day dead-letter file (loud);
//   - a READINESS GATE: while record_match is missing, starting a new
//     online match is refused with a clear Arabic message.
//
// Server v22 (retest v91 V91-01..05) hardens the ORDERING, one theme —
// durable-first, continuous sync: a record is enqueued (file + mirror
// attempt) BEFORE its first delivery attempt; HTTP 408/429 are
// retryable and honour Retry-After; a failed mirror upsert is retried
// by the flusher until it lands; boot mirror recovery retries itself
// with backoff and reads ALL pages (adopting a capped page size); and
// a definitive 4xx moves the record to the dead-letter file — loudly,
// mirror row kept — instead of dropping it.
//
// The mock below implements record_match AND pending_records semantics,
// including a mode that APPLIES the write and then destroys the socket,
// so the client sees a network error for a write that actually
// committed.
//
// IMPORTANT: no real key is used anywhere here — the "service key" is
// the fake value "service-test-key", and the mock runs on localhost only.
const http = require("http");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { randomUUID } = require("crypto");
const WebSocket = require("ws");

const SERVICE_KEY = "service-test-key";
const GATE_MESSAGE = "السيرفر بيتصلّح دلوقتي — تسجيل النتائج واقف مؤقتاً، جرّب كمان شوية";

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  PASS " + name); }
  else { failed++; console.log("  FAIL " + name + (extra ? " — " + extra : "")); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (fn()) return true; await sleep(50); }
  return fn();
}

// Throwaway durable-queue files for this suite run (set BEFORE the
// server module is required — it resolves its paths at startup).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "khasrana-v21-test-"));
const OUTBOX = path.join(tmpDir, "pending-records.jsonl");
const DEADLETTER = path.join(tmpDir, "dead-letter.jsonl");
process.env.KHASRANA_OUTBOX_PATH = OUTBOX;
process.env.KHASRANA_DEADLETTER_PATH = DEADLETTER;
function readFileSafe(p) { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } }

// ---- Mock PostgREST: STEP 5 record_match + STEP 6 pending_records ----
const reqs = [];              // every request: {method, path, headers, body}
const stats = new Map();      // userId -> {played, wins, losses, ties}
const ledger = new Set();     // "match_key|user_id" already applied
const matchRows = [];         // rows written by record_match
const mirror = new Map();     // "match_key|user_id" -> {match_key, user_id, payload, created_at}
let record404 = false;        // record_match does not exist (STEP 5 not run)
let recordErrorOnce = 0;      // next record_match POST answers this status, no apply
let recordErrorAlways = 0;    // every record_match POST answers this status, no apply
let dropNextRecord = false;   // apply the write, then kill the socket (lost response)
let recordRetryAfterOnce = null; // Retry-After header riding on the recordErrorOnce response
let mirrorPostError = 0;      // pending_records POST answers this status (mirror write down)
let mirrorGetError = 0;       // pending_records GET answers this status (mirror read down)
let mirrorPageSize = 0;       // pending_records GET caps each page at this many rows (0 = no cap)

function applyRecord(body) {
  const lk = body.p_match_key + "|" + body.p_user_id;
  if (ledger.has(lk)) return "duplicate"; // idempotent: change nothing
  ledger.add(lk);
  matchRows.push({
    user_id: body.p_user_id, players: body.p_players, my_score: body.p_my_score,
    winner_name: body.p_winner_name, result: body.p_result, mode: body.p_mode,
    match_key: body.p_match_key,
  });
  const row = stats.get(body.p_user_id) || { played: 0, wins: 0, losses: 0, ties: 0 };
  row.played += 1;
  if (body.p_result === "win") row.wins += 1;
  else if (body.p_result === "loss") row.losses += 1;
  else if (body.p_result === "tie") row.ties += 1;
  stats.set(body.p_user_id, row);
  return "recorded";
}

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = null;
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null; } catch { body = null; }
    reqs.push({ method: req.method, path: req.url, headers: req.headers, body });
    const url = new URL(req.url, "http://127.0.0.1");
    const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(obj === undefined ? "" : JSON.stringify(obj)); };

    if (url.pathname === "/rest/v1/rpc/record_match") {
      if (record404) return json(404, { code: "PGRST202", message: "Could not find the function public.record_match in the schema cache" });
      // Production PostgREST: a parameterless GET cannot be matched to an
      // argument-requiring function, so it answers 404 PGRST202 whether or
      // not the function exists — a GET can never prove presence.
      if (req.method === "GET") return json(404, { code: "PGRST202", message: "Could not find the function public.record_match in the schema cache" });
      if (recordErrorAlways) return json(recordErrorAlways, { code: "XX000", message: "mock record error" });
      if (recordErrorOnce) {
        const s = recordErrorOnce; recordErrorOnce = 0;
        const h = { "Content-Type": "application/json" };
        if (recordRetryAfterOnce) { h["Retry-After"] = recordRetryAfterOnce; recordRetryAfterOnce = null; }
        res.writeHead(s, h);
        return res.end(JSON.stringify({ code: "XX000", message: "mock record error" }));
      }
      // The real function validates the result BEFORE any write; the boot
      // probe's sentinel relies on exactly this to prove presence safely.
      if (!body || !["win", "loss", "tie"].includes(body.p_result)) return json(400, { code: "P0001", message: "invalid result " + (body && body.p_result) });
      const outcome = applyRecord(body);
      if (dropNextRecord) { dropNextRecord = false; req.socket.destroy(); return; } // committed, response lost
      return json(200, outcome);
    }
    if (url.pathname === "/rest/v1/pending_records") {
      if (req.method === "POST" && mirrorPostError) return json(mirrorPostError, { code: "XX000", message: "mock mirror write error" });
      if (req.method === "GET" && mirrorGetError) return json(mirrorGetError, { code: "XX000", message: "mock mirror read error" });
      if (req.method === "POST" && body) {
        const lk = body.match_key + "|" + body.user_id;
        if (!mirror.has(lk)) mirror.set(lk, { match_key: body.match_key, user_id: body.user_id, payload: body.payload, created_at: new Date().toISOString() });
        return json(201, "");
      }
      if (req.method === "GET") {
        // PostgREST-style paging: honour limit/offset, then apply the
        // suite's page-size cap (a provider that silently caps pages).
        const all = Array.from(mirror.values());
        const off = parseInt(url.searchParams.get("offset") || "0", 10) || 0;
        let lim = parseInt(url.searchParams.get("limit") || "0", 10) || all.length;
        if (mirrorPageSize > 0) lim = Math.min(lim, mirrorPageSize);
        return json(200, all.slice(off, off + lim));
      }
      if (req.method === "DELETE") {
        const strip = (v) => (v || "").replace(/^eq\./, ""); // PostgREST filter syntax: match_key=eq.<value>
        mirror.delete(strip(url.searchParams.get("match_key")) + "|" + strip(url.searchParams.get("user_id")));
        return json(200, "");
      }
    }
    // The v19 endpoints stay implemented so the suite can prove the
    // trusted flow never touches them.
    if (url.pathname === "/rest/v1/rpc/apply_ranked_result") return json(200, null);
    if (url.pathname === "/rest/v1/matches") return json(201, "");
    if (url.pathname === "/rest/v1/ranked_stats") return json(200, []);
    return json(404, { message: "not found" });
  });
});

function recordCalls(key) {
  return reqs.filter((r) => r.path.includes("/rest/v1/rpc/record_match") && r.method === "POST" && (key === undefined || (r.body && r.body.p_match_key === key)));
}
function legacyCalls() {
  return reqs.filter((r) =>
    r.path.includes("/rest/v1/rpc/apply_ranked_result") ||
    (r.path.includes("/rest/v1/matches") && r.method === "POST") ||
    r.path.includes("/rest/v1/ranked_stats"));
}
function mirrorCalls() {
  return reqs.filter((r) => r.path.includes("/rest/v1/pending_records"));
}

function roomOf(users) {
  return { seats: users.map((u, i) => ({ name: "P" + i, userId: u, authToken: "tok-" + u, avatar: null })) };
}

function getHealth(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 1500 }, (res) => {
      let data = "";
      res.on("data", (d) => { data += d; });
      res.on("end", () => resolve(data));
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

function wsClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket("ws://127.0.0.1:" + port);
    const c = { ws, msgs: [], errors: [], seat: -1, code: null };
    ws.on("message", (d) => {
      try {
        const m = JSON.parse(d.toString());
        c.msgs.push(m);
        if (m.t === "error") c.errors.push(m);
        if (m.t === "joined") { c.seat = m.seat; c.code = m.code; }
      } catch { /* ignore */ }
    });
    ws.on("open", () => resolve(c));
    ws.on("error", reject);
  });
}

(async () => {
  await new Promise((res) => mock.listen(0, "127.0.0.1", res));
  const mockBase = "http://127.0.0.1:" + mock.address().port;
  process.env.SUPABASE_SERVICE_KEY = SERVICE_KEY;
  process.env.KHASRANA_SB_URL = mockBase;
  process.env.KHASRANA_RECORDS_BACKOFF_MS = "5";   // keep the suite fast
  process.env.KHASRANA_RECORDS_FLUSH_MS = "150";   // pending queue flushes quickly
  process.env.KHASRANA_RECORDS_RECOVERY_MS = "150"; // mirror-recovery retries are quick too
  let srv = require("./server.js");
  let recordMatchForSeat = srv.recordMatchForSeat;
  let publicState = srv.publicState;

  check("exports: SERVER_VERSION is 28", srv.SERVER_VERSION === 28, "got " + srv.SERVER_VERSION);
  // Boot probe (production regression): PostgREST 404s a parameterless
  // GET on record_match even when the function exists, so the probe must
  // be a POST sentinel that fails inside the function's own validation.
  await until(() => reqs.some((r) => r.body && r.body.p_match_key === "__probe__"), 3000);
  await sleep(50); // let the probe's response land and settle the flag
  check("boot probe: records not degraded against a healthy provider", srv.recordsDegraded() === false);
  const probeReqs = reqs.filter((r) => r.path.includes("/rest/v1/rpc/record_match") && r.body && r.body.p_match_key === "__probe__");
  check("boot probe: exactly one probe call, a POST with the sentinel body",
    probeReqs.length === 1 && probeReqs[0].method === "POST" && probeReqs[0].body.p_result === "__probe__" &&
    probeReqs[0].body.p_user_id === "00000000-0000-0000-0000-000000000000" && probeReqs[0].body.p_mode === "probe",
    JSON.stringify(probeReqs.map((r) => r.method + " " + (r.body && r.body.p_result))));
  check("boot probe: no GET was issued against the rpc path",
    reqs.filter((r) => r.path.includes("/rest/v1/rpc/record_match") && r.method === "GET").length === 0);
  check("boot probe: wrote nothing (no rows, no stats, no ledger entries)",
    matchRows.length === 0 && stats.size === 0 && ledger.size === 0,
    "rows=" + matchRows.length + " stats=" + stats.size + " ledger=" + ledger.size);

  // --- (a) 503 on the first attempt, then 200 → 1 row + played=1 ---
  {
    const room = roomOf(["user-503", "user-other"]);
    const k = randomUUID();
    recordErrorOnce = 503;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    const rows = matchRows.filter((r) => r.match_key === k);
    const s = stats.get("user-503");
    check("(a) transient 503 retried: exactly 1 match row", rows.length === 1, "rows=" + rows.length);
    check("(a) transient 503 retried: played = 1", s && s.played === 1 && s.wins === 1, JSON.stringify(s));
    check("(a) exactly 2 record_match attempts", recordCalls(k).length === 2, "calls=" + recordCalls(k).length);
    check("(a) nothing queued after a successful retry", srv.pendingRecordsCount() === 0);
  }

  // --- (b) Response dropped AFTER commit → retry → still 1 row + played=1 ---
  {
    const room = roomOf(["user-drop", "user-other"]);
    const k = randomUUID();
    dropNextRecord = true;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    const rows = matchRows.filter((r) => r.match_key === k);
    const s = stats.get("user-drop");
    check("(b) lost response after commit: exactly 1 match row", rows.length === 1, "rows=" + rows.length);
    check("(b) lost response after commit: played = 1, not 2", s && s.played === 1 && s.wins === 1, JSON.stringify(s));
    check("(b) retried with the SAME key ('duplicate' = success)", recordCalls(k).length === 2, "calls=" + recordCalls(k).length);
  }

  // --- (par) Two parallel results, DIFFERENT match keys → played = 2 ---
  {
    const room = roomOf(["user-par", "user-other"]);
    const k1 = randomUUID(), k2 = randomUUID();
    await Promise.all([
      recordMatchForSeat(room, 0, [10, 40], 0, k1),
      recordMatchForSeat(room, 0, [20, 30], 0, k2),
    ]);
    const s = stats.get("user-par");
    check("(par) parallel different keys: played = 2", s && s.played === 2 && s.wins === 2, JSON.stringify(s));
  }

  // v28: duplicated same-key completion calls must not overlap.
  {
    const room = roomOf(["user-v28-duplicate", "user-other"]);
    const k = randomUUID();
    recordErrorOnce = 429;
    recordRetryAfterOnce = "1";
    await Promise.all([
      recordMatchForSeat(room, 0, [10, 40], 0, k),
      recordMatchForSeat(room, 0, [10, 40], 0, k),
    ]);
    check("(v28) concurrent same-key completion writes once", stats.get("user-v28-duplicate")?.played === 1);
    check("(v28) duplicate completion cannot bypass Retry-After", recordCalls(k).length === 2, "calls=" + recordCalls(k).length);
    check("(v28) concurrent duplicate leaves no pending row", srv.pendingRecordsCount() === 0);
  }

  // --- (c) Persistent 503 → pending queue → recovery → flush → 1 row + played=1 ---
  {
    const room = roomOf(["user-down", "user-other"]);
    const k = randomUUID();
    recordErrorAlways = 503;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    check("(c) persistent 503: record lands in the pending queue", srv.pendingRecordsCount() === 1, "depth=" + srv.pendingRecordsCount());
    check("(c) persistent 503: nothing written yet", matchRows.filter((r) => r.match_key === k).length === 0 && !stats.has("user-down"));
    check("(c) all 5 attempts used the same key", recordCalls(k).length === 5, "calls=" + recordCalls(k).length);
    recordErrorAlways = 0; // provider recovers
    const flushed = await until(() => srv.pendingRecordsCount() === 0, 5000);
    const rows = matchRows.filter((r) => r.match_key === k);
    const s = stats.get("user-down");
    check("(c) queue flushes after recovery", flushed && rows.length === 1, "rows=" + rows.length);
    check("(c) flushed exactly once: played = 1", s && s.played === 1 && s.wins === 1, JSON.stringify(s));
  }

  // --- (restart) The queue survives a process restart (V90-01) ---
  // Queue a record while the provider is down, prove BOTH durable
  // layers hold it, then simulate a restart by dropping the module from
  // the require cache and loading it fresh: the new instance must find
  // the record in the file outbox at boot, and after the provider
  // recovers it is delivered exactly once, leaving the file empty and
  // the mirror row deleted.
  {
    const room = roomOf(["user-restart", "user-other"]);
    const k = randomUUID();
    recordErrorAlways = 503;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    check("(restart) record queued while the provider is down", srv.pendingRecordsCount() === 1, "depth=" + srv.pendingRecordsCount());
    check("(restart) the file outbox holds the record", readFileSafe(OUTBOX).includes(k));
    await until(() => mirror.has(k + "|user-restart"), 3000);
    check("(restart) the pending_records mirror holds the record", mirror.has(k + "|user-restart"));
    // Simulate the restart: a completely fresh module instance.
    await srv.stopRecordWorkersForTest();
    delete require.cache[require.resolve("./server.js")];
    srv = require("./server.js");
    recordMatchForSeat = srv.recordMatchForSeat;
    publicState = srv.publicState;
    check("(restart) fresh instance recovers the queue from disk at boot", srv.pendingRecordsCount() === 1, "depth=" + srv.pendingRecordsCount());
    recordErrorAlways = 0; // provider recovers
    const flushed = await until(() => srv.pendingRecordsCount() === 0, 8000);
    const rows = matchRows.filter((r) => r.match_key === k);
    const s = stats.get("user-restart");
    check("(restart) delivered after recovery", flushed && rows.length === 1, "rows=" + rows.length);
    check("(restart) delivered exactly once: played = 1", s && s.played === 1 && s.wins === 1, JSON.stringify(s));
    check("(restart) file outbox is empty after delivery", !readFileSafe(OUTBOX).includes(k), readFileSafe(OUTBOX).slice(0, 120));
    check("(restart) mirror row deleted after delivery", !mirror.has(k + "|user-restart"));
  }

  // --- (mirror-boot) A mirror-only record is recovered on boot (STEP 6) ---
  {
    const k = randomUUID();
    const rec = {
      matchKey: k, userId: "user-mirror", result: "loss",
      players: [{ name: "P0", score: 40, avatar: null }, { name: "P1", score: 10, avatar: null }],
      myScore: 40, winnerName: "P1", mode: "online",
    };
    mirror.set(k + "|user-mirror", { match_key: k, user_id: "user-mirror", payload: rec, created_at: new Date().toISOString() });
    check("(mirror-boot) file outbox does not hold the record yet", !readFileSafe(OUTBOX).includes(k));
    const merged = await srv.recoverPendingRecords();
    check("(mirror-boot) boot recovery merges the mirror row", merged >= 1 && srv.pendingRecordsCount() >= 1, "merged=" + merged);
    check("(mirror-boot) the merged record joins the file outbox", readFileSafe(OUTBOX).includes(k));
    const flushed = await until(() => srv.pendingRecordsCount() === 0, 8000);
    const rows = matchRows.filter((r) => r.match_key === k);
    const s = stats.get("user-mirror");
    check("(mirror-boot) delivered exactly once", flushed && rows.length === 1 && s && s.played === 1 && s.losses === 1,
      "rows=" + rows.length + " stats=" + JSON.stringify(s));
    check("(mirror-boot) mirror row deleted after delivery", !mirror.has(k + "|user-mirror"));
  }

  // --- (d) 404: queued durably, NOT dropped, delivered when STEP 5 lands (V90-02) ---
  {
    const room = roomOf(["user-404", "user-other"]);
    const k = randomUUID();
    const legacyBefore = legacyCalls().length;
    record404 = true;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    check("(d) 404: record_match attempted exactly once (no retry)", recordCalls(k).length === 1, "calls=" + recordCalls(k).length);
    check("(d) 404: NO legacy/table fallback calls at all", legacyCalls().length === legacyBefore, "legacy=" + (legacyCalls().length - legacyBefore));
    check("(d) 404: the record is QUEUED, not dropped", srv.pendingRecordsCount() === 1 && !stats.has("user-404"), "depth=" + srv.pendingRecordsCount());
    check("(d) 404: the file outbox holds the queued record", readFileSafe(OUTBOX).includes(k));
    check("(d) 404: recordsDegraded is set", srv.recordsDegraded() === true);
    await sleep(600); // several flush cycles against the missing function
    check("(d) 404: still queued after flush cycles (never dropped)", srv.pendingRecordsCount() === 1 && !stats.has("user-404"), "depth=" + srv.pendingRecordsCount());
    check("(d) 404: flush retries never fall back either", legacyCalls().length === legacyBefore);
    record404 = false; // STEP 5 lands
    const flushed = await until(() => srv.pendingRecordsCount() === 0, 8000);
    const s = stats.get("user-404");
    check("(d) delivered once the function appears", flushed && s && s.played === 1 && s.wins === 1, JSON.stringify(s));
    check("(d) delivery clears recordsDegraded", srv.recordsDegraded() === false);
  }

  // --- (d2) /health reports the records state + pending depth (child processes) ---
  {
    const childEnv = (port, tag) => Object.assign({}, process.env, {
      PORT: String(port), SUPABASE_SERVICE_KEY: SERVICE_KEY, KHASRANA_SB_URL: mockBase,
      KHASRANA_RECORDS_BACKOFF_MS: "5", KHASRANA_RECORDS_FLUSH_MS: "150",
      KHASRANA_OUTBOX_PATH: path.join(tmpDir, "child-" + tag + ".jsonl"),
      KHASRANA_DEADLETTER_PATH: path.join(tmpDir, "child-" + tag + "-dead.jsonl"),
    });
    // Broken provider (record_match missing): health must say DEGRADED
    // (with the pending depth) and the boot log must name STEP 5.
    record404 = true;
    const broken = spawn(process.execPath, [path.join(__dirname, "server.js")], { env: childEnv(18099, "broken"), stdio: ["ignore", "pipe", "pipe"] });
    let brokenErr = "";
    broken.stderr.on("data", (d) => { brokenErr += d; });
    broken.stdout.on("data", (d) => { brokenErr += d; });
    let body = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) { body = await getHealth(18099); if (body && body.includes("records:DEGRADED")) break; await sleep(150); }
    check("(d2) health reports DEGRADED + pending depth while STEP 5 is missing",
      !!body && body.includes("Khasrana server OK v28") && body.includes("records:DEGRADED (STEP 5 migration missing)") && body.includes("pending:0"),
      JSON.stringify(body));
    check("(d2) boot log names the STEP 5 migration", brokenErr.includes("STEP 5") && brokenErr.includes("missing at boot"), brokenErr.slice(0, 200));
    broken.kill();
    // Healthy provider: health must say records:ok with the depth.
    record404 = false;
    const healthy = spawn(process.execPath, [path.join(__dirname, "server.js")], { env: childEnv(18100, "healthy"), stdio: ["ignore", "pipe", "pipe"] });
    body = null;
    const t1 = Date.now();
    while (Date.now() - t1 < 8000) { body = await getHealth(18100); if (body && body.includes("records:ok")) break; await sleep(150); }
    check("(d2) health reports records:ok + pending depth against a healthy provider",
      !!body && body.includes("Khasrana server OK v28") && body.includes("records:ok") && body.includes("pending:0") && !body.includes("DEGRADED"),
      JSON.stringify(body));
    healthy.kill();
  }

  // --- (gate-unit) The readiness gate follows recordsDegraded ---
  {
    check("(gate) gate is open while records are healthy", srv.matchStartBlocked() === false);
    check("(gate) the refusal message is the agreed Arabic text", srv.RECORDS_GATE_MESSAGE === GATE_MESSAGE, srv.RECORDS_GATE_MESSAGE);
    record404 = true;
    await srv.probeRecordMatch();
    check("(gate) a missing function closes the gate", srv.recordsDegraded() === true && srv.matchStartBlocked() === true);
    record404 = false;
    await srv.probeRecordMatch();
    check("(gate) a successful re-probe lifts the gate automatically", srv.recordsDegraded() === false && srv.matchStartBlocked() === false);
  }

  // --- (gate-ws) Match start is refused over WS while degraded, then works ---
  {
    record404 = true;
    const child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
      env: Object.assign({}, process.env, {
        PORT: "18101", SUPABASE_SERVICE_KEY: SERVICE_KEY, KHASRANA_SB_URL: mockBase,
        KHASRANA_RECORDS_BACKOFF_MS: "5", KHASRANA_RECORDS_FLUSH_MS: "150", KHASRANA_RECORDS_REPROBE_MS: "300",
        KHASRANA_OUTBOX_PATH: path.join(tmpDir, "child-gate.jsonl"),
        KHASRANA_DEADLETTER_PATH: path.join(tmpDir, "child-gate-dead.jsonl"),
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let childLog = "";
    child.stderr.on("data", (d) => { childLog += d; });
    child.stdout.on("data", (d) => { childLog += d; });
    let body = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) { body = await getHealth(18101); if (body && body.includes("records:DEGRADED")) break; await sleep(150); }
    check("(gate-ws) child boots degraded (STEP 5 missing)", !!body && body.includes("records:DEGRADED"), JSON.stringify(body));
    const A = await wsClient(18101);
    A.ws.send(JSON.stringify({ t: "create", name: "راشد", size: 2 }));
    await until(() => !!A.code, 3000);
    const B = await wsClient(18101);
    B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "صاحب" }));
    await until(() => B.seat === 1, 3000);
    check("(gate-ws) room creation and joining still work while degraded", !!A.code && B.seat === 1, "code=" + A.code + " seat=" + B.seat);
    A.ws.send(JSON.stringify({ t: "start" }));
    const refused = await until(() => A.errors.some((e) => e.code === "records-down"), 3000);
    check("(gate-ws) match start is refused with the records-down error", refused, JSON.stringify(A.errors));
    check("(gate-ws) the refusal carries the Arabic gate message",
      A.errors.some((e) => e.code === "records-down" && e.error === GATE_MESSAGE), JSON.stringify(A.errors));
    check("(gate-ws) the room stayed in the lobby (no state broadcast)", !A.msgs.some((m) => m.t === "state" && m.phase === "playing"));
    check("(gate-ws) the refusal is logged server-side", childLog.includes("match start refused"), childLog.slice(0, 200));
    record404 = false; // STEP 5 lands; the child's 300ms re-probe must lift the gate
    let lifted = false;
    const t2 = Date.now();
    while (Date.now() - t2 < 8000) { const h = await getHealth(18101); if (h && h.includes("records:ok")) { lifted = true; break; } await sleep(150); }
    check("(gate-ws) the gate lifts by itself after recovery (re-probe)", lifted);
    A.errors.length = 0;
    A.ws.send(JSON.stringify({ t: "start" }));
    const started = await until(() => A.msgs.some((m) => m.t === "state" && m.phase === "playing"), 5000);
    check("(gate-ws) match start works again once the gate lifts", started && !A.errors.some((e) => e.code === "records-down"),
      "msgs=" + JSON.stringify(A.msgs.map((m) => m.t + ":" + (m.phase || ""))));
    A.ws.close(); B.ws.close();
    child.kill();
  }

  // --- (e) 3-player tie at the minimum: [50,50,100] → tie / tie / loss, one call per seat ---
  {
    const room = roomOf(["user-t1", "user-t2", "user-t3"]);
    const k = randomUUID();
    for (let i = 0; i < 3; i++) await recordMatchForSeat(room, i, [50, 50, 100], -2, k);
    const rows = matchRows.filter((r) => r.match_key === k);
    check("(e) three match rows, one per seat", rows.length === 3, "rows=" + rows.length);
    const byUser = {};
    rows.forEach((r) => { byUser[r.user_id] = r; });
    check("(e) match rows: tie / tie / loss",
      byUser["user-t1"] && byUser["user-t1"].result === "tie" &&
      byUser["user-t2"] && byUser["user-t2"].result === "tie" &&
      byUser["user-t3"] && byUser["user-t3"].result === "loss",
      JSON.stringify(rows.map((r) => r.user_id + "=" + r.result)));
    check("(e) winner_name stays null on a tie", rows.every((r) => r.winner_name === null));
    check("(e) payload carries players / my_score / mode online",
      rows.every((r) => Array.isArray(r.players) && r.players.length === 3 && r.mode === "online") &&
      byUser["user-t3"] && byUser["user-t3"].my_score === 100);
    const s1 = stats.get("user-t1"), s2 = stats.get("user-t2"), s3 = stats.get("user-t3");
    check("(e) ranked: tied seats get a tie each",
      s1 && s1.ties === 1 && s1.played === 1 && s2 && s2.ties === 1 && s2.played === 1, JSON.stringify([s1, s2]));
    check("(e) ranked: the seat above the minimum gets a loss",
      s3 && s3.losses === 1 && s3.ties === 0 && s3.played === 1, JSON.stringify(s3));
    check("(e) one record_match call per seat, all with the match key", recordCalls(k).length === 3, "calls=" + recordCalls(k).length);
  }

  // --- (f) KH-11 lifecycle sweep: stale entries reaped, fresh ones kept ---
  {
    const { rooms, tokenCache, joinFailures } = srv._internals;
    const now = Date.now();
    const staleRoom = { code: "STALE1", phase: "matchOver", seats: [], turnTimer: null, botTimer: null, createdAt: now - 40 * 60 * 1000, lastActivity: now - 40 * 60 * 1000 };
    const freshRoom = { code: "FRESH1", phase: "lobby", seats: [], turnTimer: null, botTimer: null, createdAt: now, lastActivity: now };
    rooms.set("STALE1", staleRoom);
    rooms.set("FRESH1", freshRoom);
    tokenCache.set("tok-stale", { userId: "u-old", exp: now - 1000 });
    tokenCache.set("tok-fresh", { userId: "u-new", exp: now + 60 * 1000 });
    joinFailures.set("10.0.0.1", [now - 120 * 1000, now - 90 * 1000]);
    joinFailures.set("10.0.0.2", [now]);
    const summary = srv.sweepNow();
    check("(f) sweep reaps the stale room", !rooms.has("STALE1") && summary.roomsReaped >= 1);
    check("(f) sweep keeps the fresh room", rooms.has("FRESH1"));
    check("(f) sweep reaps the expired token, keeps the fresh one", !tokenCache.has("tok-stale") && tokenCache.has("tok-fresh") && summary.tokensReaped >= 1);
    check("(f) sweep reaps the aged-out join-throttle entry, keeps the fresh one", !joinFailures.has("10.0.0.1") && joinFailures.has("10.0.0.2") && summary.joinIpsReaped >= 1);
    rooms.delete("FRESH1"); tokenCache.delete("tok-fresh"); joinFailures.delete("10.0.0.2");
  }

  // --- (g) matchKey exposure: present once finished, null mid-match ---
  {
    const seats = [
      { name: "A", connected: true, bot: false, avatar: null, userId: "user-t1" },
      { name: "B", connected: true, bot: false, avatar: null, userId: "user-t2" },
    ];
    const base = { code: "TEST", size: 2, theme: null, target: 100, turnTime: 20, turnDeadline: null, hostSeat: 0, seats, state: null, summary: null, lastEvent: null };
    const mid = publicState(Object.assign({}, base, { phase: "playing", matchKey: null }), 0);
    check("(g) mid-match state carries matchKey null", mid.matchKey === null, JSON.stringify(mid.matchKey));
    const fin = publicState(Object.assign({}, base, { phase: "matchOver", matchKey: "key-123" }), 0);
    check("(g) finished state carries the matchKey", fin.matchKey === "key-123", JSON.stringify(fin.matchKey));
  }

  // --- (v22a) Kill-during-backoff: the record is durable BEFORE the first attempt (V91-01) ---
  // v21 enqueued only after the attempt loop gave up, so a process kill
  // during the backoff lost the record. v22 enqueues first: the file
  // append happens synchronously inside the recordMatchForSeat call,
  // before its promise can even settle.
  {
    const room = roomOf(["user-v22a", "user-other"]);
    const k = randomUUID();
    recordErrorAlways = 503;
    const p = recordMatchForSeat(room, 0, [10, 40], 0, k); // deliberately NOT awaited yet
    check("(v22a) record is in the file outbox BEFORE the first attempt completes", readFileSafe(OUTBOX).includes(k));
    check("(v22a) record is queued in memory from the start", srv.pendingRecordsCount() === 1, "depth=" + srv.pendingRecordsCount());
    await p; // all 5 attempts fail against the down provider
    check("(v22a) still queued after the attempts are exhausted", srv.pendingRecordsCount() === 1 && !stats.has("user-v22a"), "depth=" + srv.pendingRecordsCount());
    // "Kill" the process: a fresh module instance must find the record.
    await srv.stopRecordWorkersForTest();
    delete require.cache[require.resolve("./server.js")];
    srv = require("./server.js");
    recordMatchForSeat = srv.recordMatchForSeat;
    publicState = srv.publicState;
    check("(v22a) fresh instance recovers the record at boot", srv._internals.pendingRecords.has(k + "|user-v22a"), "depth=" + srv.pendingRecordsCount());
    recordErrorAlways = 0; // provider recovers
    const flushed = await until(() => srv.pendingRecordsCount() === 0, 8000);
    const rows = matchRows.filter((r) => r.match_key === k);
    const s = stats.get("user-v22a");
    check("(v22a) delivered exactly once after recovery", flushed && rows.length === 1 && s && s.played === 1 && s.wins === 1,
      "rows=" + rows.length + " stats=" + JSON.stringify(s));
  }

  // --- (v22b) HTTP 429 + Retry-After: retryable, hint honoured (V91-02) ---
  {
    const room = roomOf(["user-v22b", "user-other"]);
    const k = randomUUID();
    recordErrorOnce = 429;
    recordRetryAfterOnce = "1"; // seconds — far above the suite's 5ms backoff
    const t0 = Date.now();
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    const elapsed = Date.now() - t0;
    const rows = matchRows.filter((r) => r.match_key === k);
    const s = stats.get("user-v22b");
    check("(v22b) 429 retried: exactly 1 match row", rows.length === 1, "rows=" + rows.length);
    check("(v22b) 429 retried: played = 1", s && s.played === 1 && s.wins === 1, JSON.stringify(s));
    check("(v28) exclusive ownership: exactly 2 attempts, not a concurrent flush", recordCalls(k).length === 2, "calls=" + recordCalls(k).length);
    check("(v22b) Retry-After honoured (waited ~1s, not the 5ms backoff)", elapsed >= 900, "elapsed=" + elapsed + "ms");
    check("(v22b) nothing left queued", srv.pendingRecordsCount() === 0, "depth=" + srv.pendingRecordsCount());
  }

  // --- (v22f) Definitive 400: dead-lettered loudly, mirror kept, never dropped (V91-02) ---
  {
    const room = roomOf(["user-v22f", "user-other"]);
    const k = randomUUID();
    recordErrorAlways = 400;
    const errs = [];
    const origError = console.error;
    console.error = (...a) => { errs.push(a.join(" ")); origError(...a); };
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    console.error = origError;
    recordErrorAlways = 0;
    check("(v22f) definitive 400 does NOT stay queued", srv.pendingRecordsCount() === 0, "depth=" + srv.pendingRecordsCount());
    check("(v22f) the record EXISTS in the dead-letter file", readFileSafe(DEADLETTER).includes(k), readFileSafe(DEADLETTER).slice(0, 120));
    check("(v22f) a loud ERROR log names the match key", errs.some((l) => l.includes("DEAD-LETTERED") && l.includes(k)), errs.join(" | ").slice(0, 200));
    check("(v22f) the mirror row is KEPT for manual reconciliation", mirror.has(k + "|user-v22f"));
    check("(v22f) nothing was delivered (no row, no stats)", matchRows.filter((r) => r.match_key === k).length === 0 && !stats.has("user-v22f"));
    check("(v22f) the file outbox no longer holds it", !readFileSafe(OUTBOX).includes(k));
    // Test cleanup: simulate the operator reconciling the dead letter —
    // remove the kept mirror row so later recoveries don't resurrect it.
    mirror.delete(k + "|user-v22f");
  }

  // --- (v22e) Mirror recovery paginates past a capped page size (V91-05) ---
  {
    const users = ["user-v22e1", "user-v22e2", "user-v22e3"];
    const keys = users.map(() => randomUUID());
    users.forEach((u, i) => {
      const rec = {
        matchKey: keys[i], userId: u, result: "win",
        players: [{ name: "P0", score: 10, avatar: null }, { name: "P1", score: 40, avatar: null }],
        myScore: 10, winnerName: "P0", mode: "online",
      };
      mirror.set(keys[i] + "|" + u, { match_key: keys[i], user_id: u, payload: rec, created_at: new Date().toISOString() });
    });
    mirrorPageSize = 2; // the provider silently caps every page at 2 rows
    const getsBefore = mirrorCalls().filter((r) => r.method === "GET").length;
    const merged = await srv.recoverPendingRecords();
    mirrorPageSize = 0;
    check("(v22e) recovery merged all 3 rows despite the 2-row page cap",
      merged >= 3 && keys.every((k, i) => srv._internals.pendingRecords.has(k + "|" + users[i]) || stats.has(users[i])),
      "merged=" + merged);
    const gets = mirrorCalls().filter((r) => r.method === "GET").length - getsBefore;
    check("(v22e) recovery paged (more than one GET)", gets >= 2, "gets=" + gets);
    const allIn = await until(() => users.every((u) => stats.has(u)), 8000);
    check("(v22e) all 3 delivered exactly once",
      allIn && keys.every((k) => matchRows.filter((r) => r.match_key === k).length === 1) && users.every((u) => stats.get(u).played === 1),
      JSON.stringify(users.map((u) => stats.get(u))));
    const cleaned = await until(() => keys.every((k, i) => !mirror.has(k + "|" + users[i]) && !srv._internals.pendingRecords.has(k + "|" + users[i])), 8000);
    check("(v22e) mirror rows deleted after delivery", cleaned);
  }

  // --- (v22c) Mirror failure at enqueue heals; a wiped disk is saved by the mirror (V91-03) ---
  {
    const room = roomOf(["user-v22c", "user-other"]);
    const k = randomUUID();
    record404 = true;      // the RPC is missing the whole first act
    mirrorPostError = 503; // ...and the mirror write is down at enqueue time
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    check("(v22c) record queued on disk despite mirror + RPC both down",
      srv.pendingRecordsCount() === 1 && readFileSafe(OUTBOX).includes(k), "depth=" + srv.pendingRecordsCount());
    check("(v22c) not mirrored yet", !mirror.has(k + "|user-v22c"));
    mirrorPostError = 0; // the mirror recovers while the RPC is still missing
    const mirrored = await until(() => mirror.has(k + "|user-v22c"), 5000);
    check("(v22c) the flusher re-mirrors the entry once the mirror recovers", mirrored);
    const ent = srv._internals.pendingRecords.get(k + "|user-v22c");
    check("(v22c) the entry is flagged mirrored", !!ent && ent.mirrored === true);
    // Wipe the local disk layer entirely (a redeploy): only the mirror
    // can bring the record back now.
    fs.rmSync(OUTBOX, { force: true });
    await srv.stopRecordWorkersForTest();
    delete require.cache[require.resolve("./server.js")];
    srv = require("./server.js");
    recordMatchForSeat = srv.recordMatchForSeat;
    publicState = srv.publicState;
    const recovered = await until(() => srv._internals.pendingRecords.has(k + "|user-v22c"), 5000);
    check("(v22c) fresh instance recovers the record from the mirror alone", recovered, "depth=" + srv.pendingRecordsCount());
    record404 = false; // the RPC returns
    const flushed = await until(() => srv.pendingRecordsCount() === 0, 8000);
    const rows = matchRows.filter((r) => r.match_key === k);
    const s = stats.get("user-v22c");
    check("(v22c) delivered exactly once after the RPC returns", flushed && rows.length === 1 && s && s.played === 1 && s.wins === 1,
      "rows=" + rows.length + " stats=" + JSON.stringify(s));
    check("(v22c) mirror row deleted after delivery", !mirror.has(k + "|user-v22c"));
  }

  // --- (v22d) A failed boot mirror read heals itself — no restart (V91-04) ---
  {
    const k = randomUUID();
    const rec = {
      matchKey: k, userId: "user-v22d", result: "win",
      players: [{ name: "P0", score: 10, avatar: null }, { name: "P1", score: 40, avatar: null }],
      myScore: 10, winnerName: "P0", mode: "online",
    };
    mirror.set(k + "|user-v22d", { match_key: k, user_id: "user-v22d", payload: rec, created_at: new Date().toISOString() });
    mirrorGetError = 503; // the boot recovery read will fail
    await srv.stopRecordWorkersForTest();
    delete require.cache[require.resolve("./server.js")];
    srv = require("./server.js");
    recordMatchForSeat = srv.recordMatchForSeat;
    publicState = srv.publicState;
    await sleep(300); // boot read + at least one retry have failed by now
    check("(v22d) the failed boot read merged nothing yet", srv.pendingRecordsCount() === 0 && !stats.has("user-v22d"), "depth=" + srv.pendingRecordsCount());
    mirrorGetError = 0; // the provider recovers — WITHOUT another restart
    const delivered = await until(() => stats.has("user-v22d"), 8000);
    const rows = matchRows.filter((r) => r.match_key === k);
    const s = stats.get("user-v22d");
    check("(v22d) recovery self-heals and delivers exactly once", delivered && rows.length === 1 && s && s.played === 1 && s.wins === 1,
      "rows=" + rows.length + " stats=" + JSON.stringify(s));
    const mirrorGone = await until(() => !mirror.has(k + "|user-v22d"), 3000);
    check("(v22d) mirror row deleted after delivery", mirrorGone);
  }

  // --- (dead-letter) An entry undeliverable for 7 days is dead-lettered, never deleted ---
  {
    const room = roomOf(["user-dead", "user-other"]);
    const k = randomUUID();
    recordErrorAlways = 503;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    check("(dead) record queued while the provider is down", srv.pendingRecordsCount() === 1, "depth=" + srv.pendingRecordsCount());
    await until(() => mirror.has(k + "|user-dead"), 3000);
    // Age the entry past the 7-day threshold, then let a flush cycle run.
    const entry = srv._internals.pendingRecords.get(k + "|user-dead");
    check("(dead) the live queue entry is reachable for ageing", !!entry);
    entry.firstFailedAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const errs = [];
    const origError = console.error;
    console.error = (...a) => { errs.push(a.join(" ")); origError(...a); };
    const gone = await until(() => srv.pendingRecordsCount() === 0, 8000);
    console.error = origError;
    check("(dead) the aged entry leaves the queue", gone, "depth=" + srv.pendingRecordsCount());
    check("(dead) it EXISTS in the dead-letter file (not silently deleted)", readFileSafe(DEADLETTER).includes(k), readFileSafe(DEADLETTER).slice(0, 120));
    check("(dead) a loud ERROR log names the match key", errs.some((l) => l.includes("DEAD-LETTERED") && l.includes(k)), errs.join(" | ").slice(0, 200));
    check("(dead) the mirror row is KEPT for manual reconciliation", mirror.has(k + "|user-dead"));
    check("(dead) the file outbox no longer holds it", !readFileSafe(OUTBOX).includes(k));
    check("(dead) it was never delivered (no row, no stats)", matchRows.filter((r) => r.match_key === k).length === 0 && !stats.has("user-dead"));
    recordErrorAlways = 0;
  }

  // --- Global: the trusted flow never touched the v19 endpoints ---
  check("global: zero legacy two-step calls across the whole suite", legacyCalls().length === 0, "legacy=" + legacyCalls().length);
  check("global: the mirror layer was exercised (STEP 6)", mirrorCalls().length > 0, "mirror calls=" + mirrorCalls().length);

  mock.close();
  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
