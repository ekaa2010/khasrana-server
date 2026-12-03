"use strict";
// Server v16 — trusted match records (audit T3/F2).
// The game server writes online results with the service-role key and keeps
// competitive stats in public.ranked_stats; clients can no longer forge
// the leaderboard. This suite stubs the Supabase REST API with a tiny local
// HTTP server and drives the server's recordMatchForSeat directly.
//
// Server v18: stats increments go through the atomic apply_ranked_result
// RPC (single INSERT ... ON CONFLICT) instead of a read-modify-write that
// lost increments under parallel match ends (retest R02 / TR-03). The stub
// implements the RPC against its in-memory store, and one case below kills
// the RPC (404) to prove the server falls back to read+upsert.
//
// IMPORTANT: no real key is used anywhere here — the "service key" is the
// fake value "service-test-key", and the stub runs on localhost only.
const http = require("http");
const { spawn } = require("child_process");
const path = require("path");

const SERVICE_KEY = "service-test-key";
const PLAYER_TOKEN_A = "player-token-a";
const PLAYER_TOKEN_B = "player-token-b";

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  PASS " + name); }
  else { failed++; console.log("  FAIL " + name + (extra ? " — " + extra : "")); }
}

// ---- Stub Supabase ----
const requests = [];          // every request: {method, path, headers, body}
const statsStore = new Map(); // userId -> {user_id, played, wins, losses, ties, updated_at}
const matchRows = [];
let rankedStatsBroken = false; // when true, ranked_stats answers 404 (table missing)
let rpcBroken = false;         // when true, apply_ranked_result answers 404 (migration not run)

const stub = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = null;
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null; } catch { body = null; }
    requests.push({ method: req.method, path: req.url, headers: req.headers, body });
    const url = new URL(req.url, "http://127.0.0.1");
    const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (url.pathname === "/rest/v1/matches" && req.method === "POST") {
      matchRows.push(body);
      return json(201, [Object.assign({ id: matchRows.length }, body)]);
    }
    if (url.pathname === "/rest/v1/rpc/apply_ranked_result" && req.method === "POST") {
      if (rankedStatsBroken) return json(404, { code: "42P01", message: 'relation "public.ranked_stats" does not exist' });
      if (rpcBroken) return json(404, { code: "PGRST202", message: "Could not find the function public.apply_ranked_result in the schema cache" });
      const uid = body && body.p_user_id;
      const result = body && body.p_result;
      if (!uid) return json(400, { message: "p_user_id required" });
      const row = statsStore.get(uid) || { user_id: uid, played: 0, wins: 0, losses: 0, ties: 0, updated_at: null };
      row.played += 1;
      if (result === "win") row.wins += 1;
      else if (result === "loss") row.losses += 1;
      else if (result === "tie") row.ties += 1;
      row.updated_at = new Date().toISOString();
      statsStore.set(uid, row);
      return json(200, null);
    }
    if (url.pathname === "/rest/v1/ranked_stats") {
      if (rankedStatsBroken) return json(404, { code: "42P01", message: 'relation "public.ranked_stats" does not exist' });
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
  const { recordMatchForSeat } = require("./server.js");
  const room = fakeRoom();

  // --- 1. Trusted win: service key on both writes, player token nowhere ---
  let mark = requests.length;
  await recordMatchForSeat(room, 0, [10, 50], 0);
  let m = requestsSince(mark, "/rest/v1/matches");
  let rs = requestsSince(mark, "/rest/v1/ranked_stats");
  let rpc = requestsSince(mark, "/rest/v1/rpc/apply_ranked_result");
  check("trusted win: matches insert called once", m.length === 1, "got " + m.length);
  check("trusted win: matches uses service key in Authorization", m[0] && authOf(m[0]) === "Bearer " + SERVICE_KEY);
  check("trusted win: matches uses service key as apikey", m[0] && apiKeyOf(m[0]) === SERVICE_KEY);
  check("trusted win: matches body user/result/score/mode", m[0] && m[0].body.user_id === "user-a" && m[0].body.result === "win" && m[0].body.my_score === 10 && m[0].body.mode === "online");
  check("trusted win: player token never sent", !requests.slice(mark).some((r) => authOf(r).includes(PLAYER_TOKEN_A) || authOf(r).includes(PLAYER_TOKEN_B)));
  check("trusted win: stats via a single RPC call, no table read/write", rpc.length === 1 && rpc[0].method === "POST" && rs.length === 0, "rpc=" + rpc.length + " table=" + rs.length);
  check("trusted win: RPC uses service key", rpc[0] && authOf(rpc[0]) === "Bearer " + SERVICE_KEY && apiKeyOf(rpc[0]) === SERVICE_KEY);
  check("trusted win: RPC body carries user + result", rpc[0] && rpc[0].body.p_user_id === "user-a" && rpc[0].body.p_result === "win", JSON.stringify(rpc[0] && rpc[0].body));
  const a1 = statsStore.get("user-a");
  check("trusted win: totals start at played 1 / wins 1", a1 && a1.played === 1 && a1.wins === 1 && a1.losses === 0 && a1.ties === 0, JSON.stringify(a1));
  check("trusted win: row carries updated_at", a1 && typeof a1.updated_at === "string" && !Number.isNaN(Date.parse(a1.updated_at)));

  // --- 2. Second win increments (atomically, via the RPC) ---
  mark = requests.length;
  await recordMatchForSeat(room, 0, [20, 60], 0);
  rpc = requestsSince(mark, "/rest/v1/rpc/apply_ranked_result");
  rs = requestsSince(mark, "/rest/v1/ranked_stats");
  const a2 = statsStore.get("user-a");
  check("second win: one more RPC call, still no table read/write", rpc.length === 1 && rs.length === 0, "rpc=" + rpc.length + " table=" + rs.length);
  check("second win: totals increment to played 2 / wins 2", a2 && a2.played === 2 && a2.wins === 2, JSON.stringify(a2));

  // --- 3. Trusted loss ---
  mark = requests.length;
  await recordMatchForSeat(room, 1, [10, 50], 0);
  m = requestsSince(mark, "/rest/v1/matches");
  rpc = requestsSince(mark, "/rest/v1/rpc/apply_ranked_result");
  check("trusted loss: matches result loss for seat B", m[0] && m[0].body.user_id === "user-b" && m[0].body.result === "loss" && m[0].body.my_score === 50);
  check("trusted loss: RPC body carries user-b + loss", rpc[0] && rpc[0].body.p_user_id === "user-b" && rpc[0].body.p_result === "loss");
  const b1 = statsStore.get("user-b");
  check("trusted loss: totals played 1 / losses 1", b1 && b1.played === 1 && b1.wins === 0 && b1.losses === 1 && b1.ties === 0, JSON.stringify(b1));

  // --- 4. Tie records a tie for both seats ---
  mark = requests.length;
  await recordMatchForSeat(room, 0, [30, 30], -2);
  await recordMatchForSeat(room, 1, [30, 30], -2);
  m = requestsSince(mark, "/rest/v1/matches");
  rpc = requestsSince(mark, "/rest/v1/rpc/apply_ranked_result");
  check("tie: both seats record result tie", m.length === 2 && m.every((r) => r.body.result === "tie") && m[0].body.winner_name === null);
  check("tie: two RPC calls with p_result tie", rpc.length === 2 && rpc.every((r) => r.body.p_result === "tie"), "got " + rpc.length);
  const aRow = statsStore.get("user-a"), bRow = statsStore.get("user-b");
  check("tie: user-a totals played 3 / wins 2 / ties 1", aRow && aRow.played === 3 && aRow.wins === 2 && aRow.ties === 1, JSON.stringify(aRow));
  check("tie: user-b totals played 2 / losses 1 / ties 1", bRow && bRow.played === 2 && bRow.losses === 1 && bRow.ties === 1, JSON.stringify(bRow));

  // --- 5. Missing ranked_stats table (404) must not lose the match row ---
  rankedStatsBroken = true;
  const before = matchRows.length;
  mark = requests.length;
  await recordMatchForSeat(room, 0, [15, 40], 0); // must not throw
  m = requestsSince(mark, "/rest/v1/matches");
  check("ranked_stats 404: matches row still recorded", matchRows.length === before + 1 && m.length === 1 && m[0].body.result === "win");
  const aBroken = statsStore.get("user-a");
  check("ranked_stats 404: stats untouched (played stays 3)", aBroken && aBroken.played === 3, JSON.stringify(aBroken));
  rankedStatsBroken = false;

  // --- 5b. RPC missing (404, migration not run): fall back to read+upsert ---
  rpcBroken = true;
  mark = requests.length;
  await recordMatchForSeat(room, 1, [10, 50], 0); // user-b loss
  rpc = requestsSince(mark, "/rest/v1/rpc/apply_ranked_result");
  rs = requestsSince(mark, "/rest/v1/ranked_stats");
  check("rpc 404: RPC attempted once with the service key", rpc.length === 1 && authOf(rpc[0]) === "Bearer " + SERVICE_KEY, "got " + rpc.length);
  check("rpc 404: fallback does ranked_stats GET then POST", rs.length === 2 && rs[0].method === "GET" && rs[1].method === "POST", "got " + rs.map((r) => r.method).join(","));
  check("rpc 404: fallback writes with the service key", rs.every((r) => authOf(r) === "Bearer " + SERVICE_KEY));
  check("rpc 404: fallback upsert totals played 3 / losses 2", rs[1] && rs[1].body.played === 3 && rs[1].body.losses === 2 && typeof rs[1].body.updated_at === "string", JSON.stringify(rs[1] && rs[1].body));
  const bFb = statsStore.get("user-b");
  check("rpc 404: stats still land (user-b played 3 / losses 2 / ties 1)", bFb && bFb.played === 3 && bFb.losses === 2 && bFb.ties === 1, JSON.stringify(bFb));
  rpcBroken = false;

  // --- 6. Fallback (no service key): player-token path, no ranked_stats ---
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

  stub.close();
  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
