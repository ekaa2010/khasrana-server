"use strict";
// Trusted match records (audit T3/F2, server v16 → v20).
// The game server writes online results with the service-role key;
// clients can no longer forge the leaderboard. This suite stubs the
// Supabase REST API with a tiny local HTTP server and drives the
// server's recordMatchForSeat directly.
//
// Server v20 (STEP 5): the write is ONE atomic record_match RPC — the
// stub implements it against its in-memory stores (ledger + match row +
// ranked increment together). One case kills the function (404) to
// prove the server does NOT fall back to any older write path: the
// record is simply not written, recordsDegraded is set, and a later
// success clears it.
//
// IMPORTANT: no real key is used anywhere here — the "service key" is
// the fake value "service-test-key", and the stub runs on localhost only.
//
// The server's boot probe POSTs one record_match call with the sentinel
// match key "__probe__" at startup; the stub rejects it in validation
// (like the real function), and the call counts below exclude it.
const http = require("http");
const { spawn } = require("child_process");
const path = require("path");

const SERVICE_KEY = "service-test-key";
const PLAYER_TOKEN_A = "player-token-a";
const PLAYER_TOKEN_B = "player-token-b";
const PLAYER_TOKEN_C = "player-token-c-1234567890";   // v24 rescue case: validates to user-c
const PLAYER_TOKEN_BAD = "player-token-bad-1234567890"; // v24 rescue case: never validates

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  PASS " + name); }
  else { failed++; console.log("  FAIL " + name + (extra ? " — " + extra : "")); }
}

// ---- Stub Supabase ----
const requests = [];          // every request: {method, path, headers, body}
const statsStore = new Map(); // userId -> {user_id, played, wins, losses, ties, updated_at}
const matchRows = [];
const ledger = new Set();     // "match_key|user_id" already applied by record_match
let rpcBroken = false;        // when true, record_match answers 404 (STEP 5 not run)

const stub = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = null;
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null; } catch { body = null; }
    requests.push({ method: req.method, path: req.url, headers: req.headers, body });
    const url = new URL(req.url, "http://127.0.0.1");
    const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (url.pathname === "/rest/v1/rpc/record_match") {
      if (rpcBroken) return json(404, { code: "PGRST202", message: "Could not find the function public.record_match in the schema cache" });
      // Production PostgREST 404s a parameterless GET on an
      // argument-requiring function whether or not it exists.
      if (req.method === "GET") return json(404, { code: "PGRST202", message: "Could not find the function public.record_match in the schema cache" });
      const uid = body && body.p_user_id;
      const result = body && body.p_result;
      if (!uid) return json(400, { message: "p_user_id required" });
      // The real function validates the result BEFORE any write — this
      // is what makes the server's boot-probe sentinel write-free here.
      if (!["win", "loss", "tie"].includes(result)) return json(400, { code: "P0001", message: "invalid result " + result });
      const lk = (body.p_match_key || "") + "|" + uid;
      if (ledger.has(lk)) return json(200, "duplicate");
      ledger.add(lk);
      matchRows.push({
        user_id: uid, players: body.p_players, my_score: body.p_my_score,
        winner_name: body.p_winner_name, result, mode: body.p_mode, match_key: body.p_match_key,
      });
      const row = statsStore.get(uid) || { user_id: uid, played: 0, wins: 0, losses: 0, ties: 0, updated_at: null };
      row.played += 1;
      if (result === "win") row.wins += 1;
      else if (result === "loss") row.losses += 1;
      else if (result === "tie") row.ties += 1;
      row.updated_at = new Date().toISOString();
      statsStore.set(uid, row);
      return json(200, "recorded");
    }
    if (url.pathname === "/rest/v1/matches" && req.method === "POST") {
      matchRows.push(body);
      return json(201, [Object.assign({ id: matchRows.length }, body)]);
    }
    if (url.pathname === "/rest/v1/ranked_stats") {
      if (req.method === "GET") {
        const uid = url.searchParams.get("user_id") || "";
        const m = uid.match(/^eq\.(.+)$/);
        const row = m ? statsStore.get(decodeURIComponent(m[1])) : null;
        return json(200, row ? [row] : []);
      }
      if (req.method === "POST") {
        if (body && body.user_id) statsStore.set(body.user_id, body);
        return json(201, [body]);
      }
    }
    if (url.pathname === "/auth/v1/user") {
      // Server v24: token validation endpoint for the binding-rescue cases.
      const bearer = (req.headers.authorization || "").replace(/^Bearer /, "");
      if (bearer === PLAYER_TOKEN_C) return json(200, { id: "user-c" });
      return json(401, { message: "invalid token" });
    }
    return json(404, { message: "not found" });
  });
});

function requestsSince(n, pathPart) {
  return requests.slice(n).filter((r) => r.path.includes(pathPart));
}
function authOf(r) { return r.headers.authorization || ""; }
function apiKeyOf(r) { return r.headers.apikey || ""; }

function fakeRoom() {
  return {
    seats: [
      { name: "A", userId: "user-a", authToken: PLAYER_TOKEN_A, avatar: null },
      { name: "B", userId: "user-b", authToken: PLAYER_TOKEN_B, avatar: null },
    ],
  };
}

(async () => {
  await new Promise((res) => stub.listen(0, "127.0.0.1", res));
  const stubBase = "http://127.0.0.1:" + stub.address().port;

  // Env must be set BEFORE requiring server.js (it reads the key once at startup).
  process.env.SUPABASE_SERVICE_KEY = SERVICE_KEY;
  process.env.KHASRANA_SB_URL = stubBase;
  const srv = require("./server.js");
  const { recordMatchForSeat } = srv;
  const room = fakeRoom();

  // --- 1. Trusted win: ONE atomic record_match call, service key, nothing else ---
  let mark = requests.length;
  await recordMatchForSeat(room, 0, [10, 50], 0);
  let rec = requestsSince(mark, "/rest/v1/rpc/record_match").filter((r) => r.method === "POST" && !(r.body && r.body.p_match_key === "__probe__"));
  let m = requestsSince(mark, "/rest/v1/matches");
  let rs = requestsSince(mark, "/rest/v1/ranked_stats");
  let oldRpc = requestsSince(mark, "/rest/v1/rpc/apply_ranked_result");
  check("trusted win: exactly one record_match call", rec.length === 1, "got " + rec.length);
  check("trusted win: no direct matches insert, no old RPC, no ranked_stats table call", m.length === 0 && oldRpc.length === 0 && rs.length === 0,
    "matches=" + m.length + " oldRpc=" + oldRpc.length + " table=" + rs.length);
  check("trusted win: record_match uses service key in Authorization", rec[0] && authOf(rec[0]) === "Bearer " + SERVICE_KEY);
  check("trusted win: record_match uses service key as apikey", rec[0] && apiKeyOf(rec[0]) === SERVICE_KEY);
  check("trusted win: player token never sent", !requests.slice(mark).some((r) => authOf(r).includes(PLAYER_TOKEN_A) || authOf(r).includes(PLAYER_TOKEN_B)));
  check("trusted win: payload carries user/result/score/winner/mode",
    rec[0] && rec[0].body.p_user_id === "user-a" && rec[0].body.p_result === "win" && rec[0].body.p_my_score === 10 &&
    rec[0].body.p_winner_name === "A" && rec[0].body.p_mode === "online" && Array.isArray(rec[0].body.p_players) && rec[0].body.p_players.length === 2,
    JSON.stringify(rec[0] && rec[0].body));
  check("trusted win: payload carries a match key", rec[0] && typeof rec[0].body.p_match_key === "string" && rec[0].body.p_match_key.length >= 8);
  const a1 = statsStore.get("user-a");
  check("trusted win: totals start at played 1 / wins 1", a1 && a1.played === 1 && a1.wins === 1 && a1.losses === 0 && a1.ties === 0, JSON.stringify(a1));
  check("trusted win: row carries updated_at", a1 && typeof a1.updated_at === "string" && !Number.isNaN(Date.parse(a1.updated_at)));
  check("trusted win: the match row landed with the same key", matchRows.length === 1 && matchRows[0].match_key === (rec[0] && rec[0].body.p_match_key));

  // --- 2. Second win increments (atomically, one more call) ---
  mark = requests.length;
  await recordMatchForSeat(room, 0, [20, 60], 0);
  rec = requestsSince(mark, "/rest/v1/rpc/record_match").filter((r) => r.method === "POST" && !(r.body && r.body.p_match_key === "__probe__"));
  const a2 = statsStore.get("user-a");
  check("second win: exactly one more record_match call", rec.length === 1, "got " + rec.length);
  check("second win: totals increment to played 2 / wins 2", a2 && a2.played === 2 && a2.wins === 2, JSON.stringify(a2));

  // --- 3. Trusted loss ---
  mark = requests.length;
  await recordMatchForSeat(room, 1, [10, 50], 0);
  rec = requestsSince(mark, "/rest/v1/rpc/record_match").filter((r) => r.method === "POST" && !(r.body && r.body.p_match_key === "__probe__"));
  check("trusted loss: payload carries user-b + loss + score 50", rec[0] && rec[0].body.p_user_id === "user-b" && rec[0].body.p_result === "loss" && rec[0].body.p_my_score === 50);
  const b1 = statsStore.get("user-b");
  check("trusted loss: totals played 1 / losses 1", b1 && b1.played === 1 && b1.wins === 0 && b1.losses === 1 && b1.ties === 0, JSON.stringify(b1));

  // --- 4. Tie at the minimum records a tie for both seats ---
  mark = requests.length;
  await recordMatchForSeat(room, 0, [30, 30], -2);
  await recordMatchForSeat(room, 1, [30, 30], -2);
  rec = requestsSince(mark, "/rest/v1/rpc/record_match").filter((r) => r.method === "POST" && !(r.body && r.body.p_match_key === "__probe__"));
  check("tie: two record_match calls with p_result tie and null winner", rec.length === 2 && rec.every((r) => r.body.p_result === "tie") && rec.every((r) => r.body.p_winner_name === null), "got " + rec.length);
  const aRow = statsStore.get("user-a"), bRow = statsStore.get("user-b");
  check("tie: user-a totals played 3 / wins 2 / ties 1", aRow && aRow.played === 3 && aRow.wins === 2 && aRow.ties === 1, JSON.stringify(aRow));
  check("tie: user-b totals played 2 / losses 1 / ties 1", bRow && bRow.played === 2 && bRow.losses === 1 && bRow.ties === 1, JSON.stringify(bRow));

  // --- 5. record_match missing (404, STEP 5 not run): NO fallback, degraded set ---
  rpcBroken = true;
  const rowsBefore = matchRows.length;
  mark = requests.length;
  await recordMatchForSeat(room, 0, [15, 40], 0); // must not throw
  rec = requestsSince(mark, "/rest/v1/rpc/record_match").filter((r) => r.method === "POST" && !(r.body && r.body.p_match_key === "__probe__"));
  m = requestsSince(mark, "/rest/v1/matches");
  rs = requestsSince(mark, "/rest/v1/ranked_stats");
  oldRpc = requestsSince(mark, "/rest/v1/rpc/apply_ranked_result");
  check("rpc 404: record_match attempted once with the service key", rec.length === 1 && authOf(rec[0]) === "Bearer " + SERVICE_KEY, "got " + rec.length);
  check("rpc 404: NO fallback — no matches insert, no table write, no old RPC", m.length === 0 && rs.length === 0 && oldRpc.length === 0,
    "matches=" + m.length + " table=" + rs.length + " oldRpc=" + oldRpc.length);
  check("rpc 404: nothing recorded (row count unchanged)", matchRows.length === rowsBefore);
  const aBroken = statsStore.get("user-a");
  check("rpc 404: stats untouched (played stays 3)", aBroken && aBroken.played === 3, JSON.stringify(aBroken));
  check("rpc 404: recordsDegraded is set", srv.recordsDegraded() === true);
  rpcBroken = false;
  await recordMatchForSeat(room, 0, [15, 40], 0);
  check("rpc recovered: the next success clears recordsDegraded", srv.recordsDegraded() === false);
  const aFixed = statsStore.get("user-a");
  check("rpc recovered: stats land again (played 4)", aFixed && aFixed.played === 4, JSON.stringify(aFixed));

  // --- 6. Fallback (no service key): player-token path, no RPC at all ---
  // Runs in a child process because the key is read once at server startup.
  const child = spawn(process.execPath, [path.join(__dirname, "test-trusted-fallback-run.js")], {
    env: Object.assign({}, process.env, { KHASRANA_SB_URL: stubBase, SUPABASE_SERVICE_KEY: "" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childOut = "", childErr = "";
  child.stdout.on("data", (d) => { childOut += d; });
  child.stderr.on("data", (d) => { childErr += d; });
  const childCode = await new Promise((res) => { child.on("exit", res); setTimeout(() => { try { child.kill(); } catch {} res(-1); }, 10000); });
  const fbMatches = requests.filter((r) => r.path.includes("/rest/v1/matches") && authOf(r).includes("player-token-fb"));
  const fbStats = requests.filter((r) => r.path.includes("/rest/v1/ranked_stats") && authOf(r).includes("player-token-fb"));
  const fbRpc = requests.filter((r) => r.path.includes("/rest/v1/rpc/") && authOf(r).includes("player-token-fb"));
  check("fallback: child exited cleanly", childCode === 0 && childOut.includes("FALLBACK-DONE"), "code=" + childCode + " out=" + childOut + " err=" + childErr);
  check("fallback: startup warning printed", (childOut + childErr).includes("SUPABASE_SERVICE_KEY not set"));
  check("fallback: matches insert uses the player token", fbMatches.length === 1 && authOf(fbMatches[0]) === "Bearer player-token-fb");
  check("fallback: no ranked_stats call with the player token", fbStats.length === 0);
  check("fallback: no RPC call with the player token", fbRpc.length === 0);

  // --- 7. Server v24: match-end binding rescue (v93 retest nit 2) ---
  // A seat that reached match end with a token but NO bound account used
  // to be skipped silently. Now the validation is retried once at record
  // time: a valid token binds the seat and the record lands; an invalid
  // token records nothing and does not throw.
  const room2 = { code: "TEST", seats: [
    { name: "C", userId: null, authToken: PLAYER_TOKEN_C, memberId: "mc", avatar: null },
    { name: "D", userId: null, authToken: PLAYER_TOKEN_BAD, memberId: "md", avatar: null },
  ] };
  mark = requests.length;
  await recordMatchForSeat(room2, 0, [10, 50], 0);
  check("rescue: unbound seat with a valid token is bound at match end", room2.seats[0].userId === "user-c", "userId=" + room2.seats[0].userId);
  rec = requestsSince(mark, "/rest/v1/rpc/record_match").filter((r) => r.method === "POST" && !(r.body && r.body.p_match_key === "__probe__"));
  check("rescue: the rescued seat's record is delivered", rec.some((r) => r.body && r.body.p_user_id === "user-c"), "calls=" + rec.length);
  const cRow = statsStore.get("user-c");
  check("rescue: stats landed for user-c (played 1, wins 1)", !!cRow && cRow.played === 1 && cRow.wins === 1, JSON.stringify(cRow));
  mark = requests.length;
  await recordMatchForSeat(room2, 1, [10, 50], 0); // must not throw
  check("rescue: invalid-token seat stays unbound", !room2.seats[1].userId, "userId=" + room2.seats[1].userId);
  rec = requestsSince(mark, "/rest/v1/rpc/record_match").filter((r) => r.method === "POST" && !(r.body && r.body.p_match_key === "__probe__"));
  check("rescue: NO record attempted for the invalid-token seat", rec.length === 0, "calls=" + rec.length);

  // --- 8. Server v25: rematch needs every connected human's consent ---
  // Rashed's call after the v93 retest flagged the one-sided rematch.
  // The state machine is driven here against stub rooms with a spy
  // starter: bots and disconnected seats never vote.
  function rematchRoom(seatDefs) {
    return { code: "TEST", phase: "matchOver", target: 100, rematch: null, rematchTimer: null,
      seats: seatDefs.map((d) => Object.assign({ name: "P", bot: false, connected: true, ws: null, token: "t", memberId: "m" }, d)) };
  }
  let starts = 0; const startSpy = () => { starts++; };
  const rr = rematchRoom([{ name: "A" }, { name: "B" }]);
  check("rematch: needed = both connected humans", JSON.stringify(srv.rematchNeeded(rr)) === "[0,1]", JSON.stringify(srv.rematchNeeded(rr)));
  let out = srv.rematchAsk(rr, 0, startSpy);
  check("rematch: the first ask pends, nothing starts", out === "pending" && !!rr.rematch && starts === 0, "out=" + out);
  out = srv.rematchAnswer(rr, 1, true, startSpy);
  check("rematch: the second consent starts the match", out === "started" && starts === 1 && rr.rematch === null, "out=" + out + " starts=" + starts);
  starts = 0;
  out = srv.rematchAsk(rr, 0, startSpy);
  out = srv.rematchAnswer(rr, 1, false, startSpy);
  check("rematch: a decline cancels the ask", out === "declined" && rr.rematch === null && starts === 0, "out=" + out);
  const rr2 = rematchRoom([{ name: "A" }, { name: "B", connected: false }]);
  out = srv.rematchAsk(rr2, 0, startSpy);
  check("rematch: a disconnected seat is not needed — ask starts at once", out === "started" && starts === 1, "out=" + out);
  starts = 0;
  const rr3 = rematchRoom([{ name: "A" }, { name: "Bot", bot: true }]);
  out = srv.rematchAsk(rr3, 0, startSpy);
  check("rematch: a bot seat never votes — ask starts at once", out === "started" && starts === 1, "out=" + out);
  starts = 0;
  const rr4 = rematchRoom([{ name: "A" }, { name: "B" }, { name: "C" }]);
  out = srv.rematchAsk(rr4, 0, startSpy);
  out = srv.rematchAnswer(rr4, 1, true, startSpy);
  check("rematch: 3-player room still pends at 2 of 3", out === "pending" && starts === 0, "out=" + out);
  out = srv.rematchAnswer(rr4, 2, true, startSpy);
  check("rematch: 3 of 3 starts", out === "started" && starts === 1, "out=" + out);

  stub.close();
  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
