"use strict";
// Server v20 — atomic trusted records (retest v89 V89-01/03/04/05).
// STEP 5 (migrations/record-match-atomic.sql) replaces the v19 two-step
// write (matches insert + apply_ranked_result RPC) with ONE function —
// record_match — that commits the idempotency ledger entry, the match
// row and the ranked increment in a single transaction, keyed by the
// match key. This suite stubs PostgREST with a local HTTP mock that
// faithfully implements those semantics — including a mode that APPLIES
// the write and then destroys the socket, so the client sees a network
// error for a write that actually committed.
//
// Scenarios: (a) 503 once, then success → exactly 1 row + played=1;
// (b) response dropped after commit → retry → still 1 row + played=1;
// (par) two parallel results with different keys → played=2;
// (c) persistent 503 → pending queue → provider recovers → flush →
// exactly 1 row + played=1; (d) 404 → NO legacy/table fallback at all,
// recordsDegraded set, /health reports DEGRADED (child process), and a
// later success clears the flag; (e) the [50,50,100] tie matrix through
// the single-call path; (f) the KH-11 lifecycle sweep reaps stale
// rooms/tokens/join-throttle entries and keeps fresh ones;
// (g) matchKey exposure in the public state; (probe) the boot probe is a
// POST sentinel that fails inside the function's result validation —
// the mock 404s GETs on the rpc path exactly like production PostgREST,
// so a GET-based probe would report DEGRADED against a healthy provider.
//
// IMPORTANT: no real key is used anywhere here — the "service key" is
// the fake value "service-test-key", and the mock runs on localhost only.
const http = require("http");
const { spawn } = require("child_process");
const path = require("path");
const { randomUUID } = require("crypto");

const SERVICE_KEY = "service-test-key";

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

// ---- Mock PostgREST implementing STEP 5 record_match semantics ----
const reqs = [];              // every request: {method, path, headers, body}
const stats = new Map();      // userId -> {played, wins, losses, ties}
const ledger = new Set();     // "match_key|user_id" already applied
const matchRows = [];         // rows written by record_match
let record404 = false;        // record_match does not exist (STEP 5 not run)
let recordErrorOnce = 0;      // next record_match POST answers this status, no apply
let recordErrorAlways = 0;    // every record_match POST answers this status, no apply
let dropNextRecord = false;   // apply the write, then kill the socket (lost response)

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
      if (recordErrorOnce) { const s = recordErrorOnce; recordErrorOnce = 0; return json(s, { code: "XX000", message: "mock record error" }); }
      // The real function validates the result BEFORE any write; the boot
      // probe's sentinel relies on exactly this to prove presence safely.
      if (!body || !["win", "loss", "tie"].includes(body.p_result)) return json(400, { code: "P0001", message: "invalid result " + (body && body.p_result) });
      const outcome = applyRecord(body);
      if (dropNextRecord) { dropNextRecord = false; req.socket.destroy(); return; } // committed, response lost
      return json(200, outcome);
    }
    // The v19 endpoints stay implemented so the suite can prove the v20
    // flow never touches them.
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

(async () => {
  await new Promise((res) => mock.listen(0, "127.0.0.1", res));
  const mockBase = "http://127.0.0.1:" + mock.address().port;
  process.env.SUPABASE_SERVICE_KEY = SERVICE_KEY;
  process.env.KHASRANA_SB_URL = mockBase;
  process.env.KHASRANA_RECORDS_BACKOFF_MS = "5";   // keep the suite fast
  process.env.KHASRANA_RECORDS_FLUSH_MS = "150";   // pending queue flushes quickly
  const srv = require("./server.js");
  const { recordMatchForSeat, publicState } = srv;

  check("exports: SERVER_VERSION is 20", srv.SERVER_VERSION === 20, "got " + srv.SERVER_VERSION);
  // Boot probe (production regression): PostgREST 404s a parameterless
  // GET on record_match even when the function exists, so the probe must
  // be a POST sentinel that fails inside the function's own validation.
  // The mock above behaves exactly like production (GET → 404 PGRST202,
  // sentinel POST → 400 'invalid result', no write).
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

  // --- (d) 404: NO fallback of any kind, degraded set, later success clears it ---
  {
    const room = roomOf(["user-404", "user-other"]);
    const k = randomUUID();
    const legacyBefore = legacyCalls().length;
    record404 = true;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    check("(d) 404: record_match attempted exactly once (no retry)", recordCalls(k).length === 1, "calls=" + recordCalls(k).length);
    check("(d) 404: NO legacy/table fallback calls at all", legacyCalls().length === legacyBefore, "legacy=" + (legacyCalls().length - legacyBefore));
    check("(d) 404: nothing queued, nothing written", srv.pendingRecordsCount() === 0 && !stats.has("user-404"));
    check("(d) 404: recordsDegraded is set", srv.recordsDegraded() === true);
    record404 = false;
    const k2 = randomUUID();
    await recordMatchForSeat(room, 0, [10, 40], 0, k2);
    check("(d) first success after the 404 clears recordsDegraded", srv.recordsDegraded() === false);
    const s = stats.get("user-404");
    check("(d) the recovered write lands normally", s && s.played === 1, JSON.stringify(s));
  }

  // --- (d2) /health reports the records state (real child processes) ---
  {
    const childEnv = (port) => Object.assign({}, process.env, {
      PORT: String(port), SUPABASE_SERVICE_KEY: SERVICE_KEY, KHASRANA_SB_URL: mockBase,
      KHASRANA_RECORDS_BACKOFF_MS: "5", KHASRANA_RECORDS_FLUSH_MS: "150",
    });
    // Broken provider (record_match missing): health must say DEGRADED
    // and the boot log must name STEP 5.
    record404 = true;
    const broken = spawn(process.execPath, [path.join(__dirname, "server.js")], { env: childEnv(18099), stdio: ["ignore", "pipe", "pipe"] });
    let brokenErr = "";
    broken.stderr.on("data", (d) => { brokenErr += d; });
    broken.stdout.on("data", (d) => { brokenErr += d; });
    let body = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) { body = await getHealth(18099); if (body && body.includes("records:DEGRADED")) break; await sleep(150); }
    check("(d2) health reports DEGRADED while STEP 5 is missing", !!body && body.includes("Khasrana server OK v20") && body.includes("records:DEGRADED (STEP 5 migration missing)"), JSON.stringify(body));
    check("(d2) boot log names the STEP 5 migration", brokenErr.includes("STEP 5") && brokenErr.includes("missing at boot"), brokenErr.slice(0, 200));
    broken.kill();
    // Healthy provider: health must say records:ok.
    record404 = false;
    const healthy = spawn(process.execPath, [path.join(__dirname, "server.js")], { env: childEnv(18100), stdio: ["ignore", "pipe", "pipe"] });
    body = null;
    const t1 = Date.now();
    while (Date.now() - t1 < 8000) { body = await getHealth(18100); if (body && body.includes("records:ok")) break; await sleep(150); }
    check("(d2) health reports records:ok against a healthy provider", !!body && body.includes("Khasrana server OK v20") && body.includes("records:ok") && !body.includes("DEGRADED"), JSON.stringify(body));
    healthy.kill();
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

  // --- Global: the v20 trusted flow never touched the v19 endpoints ---
  check("global: zero legacy two-step calls across the whole suite", legacyCalls().length === 0, "legacy=" + legacyCalls().length);

  mock.close();
  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
