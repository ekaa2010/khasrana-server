"use strict";
// Server v19 — idempotent trusted records (retest v88 R02/R03/R04/R05/R07).
// STEP 4 (migrations/trusted-records-idempotent.sql) gives every finished
// match ONE stable match key. The ranked increment runs through the 3-arg
// apply_ranked_result RPC whose ranked_applied ledger makes a retry after
// a lost response a no-op, and the matches insert carries match_key under
// a unique (match_key, user_id) index with resolution=ignore-duplicates,
// so a retried insert cannot duplicate the row either.
//
// This suite stubs PostgREST with a local HTTP mock that faithfully
// implements those semantics — including a mode that APPLIES a write and
// then destroys the socket, so the client sees a network error for a write
// that actually committed (exactly the R03 scenario).
//
// IMPORTANT: no real key is used anywhere here — the "service key" is the
// fake value "service-test-key", and the mock runs on localhost only.
const http = require("http");
const { randomUUID } = require("crypto");

const SERVICE_KEY = "service-test-key";

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  PASS " + name); }
  else { failed++; console.log("  FAIL " + name + (extra ? " — " + extra : "")); }
}

// ---- Mock PostgREST implementing STEP 4 semantics ----
const reqs = [];              // every request: {method, path, headers, body}
const stats = new Map();      // userId -> {played, wins, losses, ties}
const ledger = new Set();     // "match_key|user_id" already applied
const matchRows = [];         // stored matches rows
const matchIndex = new Map(); // "match_key|user_id" -> row
let dropNextRpc = false;      // apply the RPC, then kill the socket (R03)
let dropNextMatch = false;    // store the row, then kill the socket (R04)
let rpcHttpError = 0;         // when >0, the RPC answers this status, no apply

function applyRanked(uid, result, key) {
  if (key) {
    const lk = key + "|" + uid;
    if (ledger.has(lk)) return; // idempotent: already applied for this match
    ledger.add(lk);
  }
  const row = stats.get(uid) || { played: 0, wins: 0, losses: 0, ties: 0 };
  row.played += 1;
  if (result === "win") row.wins += 1;
  else if (result === "loss") row.losses += 1;
  else if (result === "tie") row.ties += 1;
  stats.set(uid, row);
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

    if (url.pathname === "/rest/v1/rpc/apply_ranked_result" && req.method === "POST") {
      if (rpcHttpError) return json(rpcHttpError, { code: "XX000", message: "mock rpc error" });
      applyRanked(body && body.p_user_id, body && body.p_result, body && body.p_match_key);
      if (dropNextRpc) { dropNextRpc = false; req.socket.destroy(); return; } // committed, response lost
      return json(200, null);
    }
    if (url.pathname === "/rest/v1/matches" && req.method === "POST") {
      const key = body && body.match_key;
      const ik = key ? key + "|" + body.user_id : null;
      const ignoreDup = String(req.headers.prefer || "").includes("resolution=ignore-duplicates");
      if (!(ik && ignoreDup && matchIndex.has(ik))) {
        matchRows.push(body);
        if (ik) matchIndex.set(ik, body);
      }
      if (dropNextMatch) { dropNextMatch = false; req.socket.destroy(); return; } // stored, response lost
      return json(201, "");
    }
    if (url.pathname === "/rest/v1/ranked_stats") {
      if (req.method === "GET") {
        const m = (url.searchParams.get("user_id") || "").match(/^eq\.(.+)$/);
        const row = m ? stats.get(decodeURIComponent(m[1])) : null;
        return json(200, row ? [Object.assign({ user_id: decodeURIComponent(m[1]) }, row)] : []);
      }
      if (req.method === "POST") {
        if (body && body.user_id) stats.set(body.user_id, { played: body.played | 0, wins: body.wins | 0, losses: body.losses | 0, ties: body.ties | 0 });
        return json(201, [body]);
      }
    }
    return json(404, { message: "not found" });
  });
});

function rpcCalls(key) {
  return reqs.filter((r) => r.path.includes("/rest/v1/rpc/apply_ranked_result") && (key === undefined || (r.body && r.body.p_match_key === key)));
}
function matchPosts(key) {
  return reqs.filter((r) => r.path.includes("/rest/v1/matches") && r.method === "POST" && (key === undefined || (r.body && r.body.match_key === key)));
}
function tableCalls() { return reqs.filter((r) => r.path.includes("/rest/v1/ranked_stats")); }

function roomOf(users) {
  return { seats: users.map((u, i) => ({ name: "P" + i, userId: u, authToken: "tok-" + u, avatar: null })) };
}

(async () => {
  await new Promise((res) => mock.listen(0, "127.0.0.1", res));
  process.env.SUPABASE_SERVICE_KEY = SERVICE_KEY;
  process.env.KHASRANA_SB_URL = "http://127.0.0.1:" + mock.address().port;
  const srv = require("./server.js");
  const { recordMatchForSeat, publicState } = srv;

  check("exports: SERVER_VERSION is 19", srv.SERVER_VERSION === 19, "got " + srv.SERVER_VERSION);

  // --- (a) Two parallel results, DIFFERENT match keys → played = 2 ---
  {
    const room = roomOf(["user-par", "user-other"]);
    const k1 = randomUUID(), k2 = randomUUID();
    await Promise.all([
      recordMatchForSeat(room, 0, [10, 40], 0, k1),
      recordMatchForSeat(room, 0, [20, 30], 0, k2),
    ]);
    const s = stats.get("user-par");
    check("(a) parallel different keys: played = 2", s && s.played === 2 && s.wins === 2, JSON.stringify(s));
    const keys = rpcCalls().map((r) => r.body.p_match_key);
    check("(a) both RPC calls carried their distinct match keys", keys.includes(k1) && keys.includes(k2), keys.join(","));
  }

  // --- (b) RPC response lost AFTER commit → retry with same key → played = 1 (R03) ---
  {
    const room = roomOf(["user-drop", "user-other"]);
    const k = randomUUID();
    dropNextRpc = true;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    const s = stats.get("user-drop");
    check("(b) lost RPC response: played = 1, not 2", s && s.played === 1 && s.wins === 1, JSON.stringify(s));
    check("(b) RPC retried with the SAME key", rpcCalls(k).length === 2, "calls=" + rpcCalls(k).length);
    check("(b) no legacy fallback after a lost response", tableCalls().length === 0, "table calls=" + tableCalls().length);
  }

  // --- (c) Matches insert response lost → retried with same key → exactly 1 row (R04) ---
  {
    const room = roomOf(["user-ins", "user-other"]);
    const k = randomUUID();
    dropNextMatch = true;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    const rows = matchRows.filter((r) => r.match_key === k);
    check("(c) lost insert response: exactly 1 match row", rows.length === 1, "rows=" + rows.length);
    check("(c) insert retried with the SAME key", matchPosts(k).length === 2, "posts=" + matchPosts(k).length);
    check("(c) insert sent Prefer: resolution=ignore-duplicates",
      matchPosts(k).every((r) => String(r.headers.prefer || "").includes("resolution=ignore-duplicates")));
    const s = stats.get("user-ins");
    check("(c) stats still applied once after the retried insert", s && s.played === 1, JSON.stringify(s));
  }

  // --- (d) 3-player tie at the minimum: [50,50,100] → tie / tie / loss (R07) ---
  {
    const room = roomOf(["user-t1", "user-t2", "user-t3"]);
    const k = randomUUID();
    for (let i = 0; i < 3; i++) await recordMatchForSeat(room, i, [50, 50, 100], -2, k);
    const rows = matchRows.filter((r) => r.match_key === k);
    check("(d) three match rows, one per seat", rows.length === 3, "rows=" + rows.length);
    const byUser = {};
    rows.forEach((r) => { byUser[r.user_id] = r; });
    check("(d) match rows: tie / tie / loss",
      byUser["user-t1"] && byUser["user-t1"].result === "tie" &&
      byUser["user-t2"] && byUser["user-t2"].result === "tie" &&
      byUser["user-t3"] && byUser["user-t3"].result === "loss",
      JSON.stringify(rows.map((r) => r.user_id + "=" + r.result)));
    check("(d) winner_name stays null on a tie", rows.every((r) => r.winner_name === null));
    const s1 = stats.get("user-t1"), s2 = stats.get("user-t2"), s3 = stats.get("user-t3");
    check("(d) ranked: tied seats get a tie each",
      s1 && s1.ties === 1 && s1.played === 1 && s2 && s2.ties === 1 && s2.played === 1, JSON.stringify([s1, s2]));
    check("(d) ranked: the seat above the minimum gets a loss",
      s3 && s3.losses === 1 && s3.ties === 0 && s3.played === 1, JSON.stringify(s3));
    const results = rpcCalls(k).map((r) => r.body.p_user_id + "=" + r.body.p_result).sort();
    check("(d) ranked calls carry the same per-seat results",
      JSON.stringify(results) === JSON.stringify(["user-t1=tie", "user-t2=tie", "user-t3=loss"]), results.join(","));
  }

  // --- (e) RPC HTTP 500: NO legacy fallback (it may have committed) ---
  {
    const room = roomOf(["user-500", "user-other"]);
    const k = randomUUID();
    const tableBefore = tableCalls().length, rpcBefore = rpcCalls().length;
    rpcHttpError = 500;
    await recordMatchForSeat(room, 0, [10, 40], 0, k);
    rpcHttpError = 0;
    check("(e) HTTP 500: ranked_stats table never touched (no fallback)", tableCalls().length === tableBefore);
    check("(e) HTTP 500: RPC not retried (retries are for network errors only)", rpcCalls().length === rpcBefore + 1, "rpc calls=" + (rpcCalls().length - rpcBefore));
    check("(e) HTTP 500: stats unchanged", !stats.has("user-500"), JSON.stringify(stats.get("user-500")));
  }

  // --- (f) matchKey exposure: present once finished, null mid-match ---
  {
    const seats = [
      { name: "A", connected: true, bot: false, avatar: null, userId: "user-t1" },
      { name: "B", connected: true, bot: false, avatar: null, userId: "user-t2" },
    ];
    const base = { code: "TEST", size: 2, theme: null, target: 100, turnTime: 20, turnDeadline: null, hostSeat: 0, seats, state: null, summary: null, lastEvent: null };
    const mid = publicState(Object.assign({}, base, { phase: "playing", matchKey: null }), 0);
    check("(f) mid-match state carries matchKey null", mid.matchKey === null, JSON.stringify(mid.matchKey));
    const fin = publicState(Object.assign({}, base, { phase: "matchOver", matchKey: "key-123" }), 0);
    check("(f) finished state carries the matchKey", fin.matchKey === "key-123", JSON.stringify(fin.matchKey));
  }

  mock.close();
  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
