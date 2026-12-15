"use strict";
// Departure recording rule (server v27, rashed's ruling 2026-12-04).
//
// A player who leaves an online match — explicit leave OR a dropped
// connection, the cause makes no difference — and does not return
// before the recovery grace expires is judged by the match progress
// (highest seat total / target, from the last completed scoring) at
// the moment his seat FIRST became unmanned:
//   progress < 75%  → the match is not recorded for him at all;
//   progress >= 75% → the match is recorded for him as a LOSS.
// The recorded winner is chosen among the finisher seats only; a
// departed seat can no longer be the recorded winner.
//
// This suite stubs Supabase exactly like test-trusted-records.js and
// drives the server's real seat-lifecycle + recording functions
// (markDisconnected / expireGrace / clearGrace / startMatch /
// recordFinishedMatch) against fake rooms. The socket plumbing around
// them (close handler → markDisconnected, leave handler →
// markDisconnected, rejoin handler → clearGrace) is covered over the
// wire by test-recovery.js; what is proven here is the state contract
// those handlers rely on and the records that land (or don't).
//
// IMPORTANT: no real key anywhere — the "service key" is the fake
// value "service-test-key", and the stub runs on localhost only.
const http = require("http");
const os = require("os");
const path = require("path");

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  PASS " + name); }
  else { failed++; console.log("  FAIL " + name + (extra ? " — " + extra : "")); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Stub Supabase (record_match RPC against in-memory stores) ----
const requests = [];
const statsStore = new Map(); // userId -> {user_id, played, wins, losses, ties, updated_at}
const matchRows = [];
const ledger = new Set();     // "match_key|user_id" already applied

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
      if (req.method === "GET") return json(404, { code: "PGRST202", message: "Could not find the function" });
      const uid = body && body.p_user_id;
      const result = body && body.p_result;
      if (!uid) return json(400, { message: "p_user_id required" });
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
    return json(404, { message: "not found" });
  });
});

function rowsFor(matchKey) { return matchRows.filter((r) => r.match_key === matchKey); }
function stats(uid) { return statsStore.get(uid) || { played: 0, wins: 0, losses: 0, ties: 0 }; }
// recordFinishedMatch fires the per-seat writes without awaiting them;
// poll until the expected rows for this match have landed (or time out).
async function settle(matchKey, expected) {
  const t0 = Date.now();
  while (Date.now() - t0 < 3000) {
    if (rowsFor(matchKey).length >= expected) { await wait(120); return; }
    await wait(50);
  }
  await wait(120);
}

let roomSeq = 0;
let engine; // loaded in main, after env is set (server requires it too)
let srv;

function makeRoom(seatDefs, opts) {
  opts = opts || {};
  const target = opts.target || 100;
  const state = engine.newMatch(seatDefs.map((d) => d.name), target);
  (opts.boardTotals || []).forEach((t, i) => { state.players[i].total = t; });
  if (typeof opts.turn === "number") state.turn = opts.turn;
  const room = {
    code: "DEP" + (++roomSeq), size: seatDefs.length, hostSeat: 0,
    phase: opts.phase || "playing", listed: true, botDifficulty: "medium", botTimer: null, theme: null,
    target, turnTime: 0, turnTimer: null, turnDeadline: null, turnEpoch: 0,
    seats: seatDefs.map((d) => Object.assign({
      name: d.name, token: "tok-" + d.name, memberId: "m-" + d.name, ws: null,
      connected: true, bot: false, dcAt: null, graceTimer: null, avatar: null,
      userId: d.userId || null, authToken: d.authToken || null,
    }, d.seat || {})),
    state, summary: null, matchKey: "mk-dep-" + roomSeq, recorded: true,
    rematch: null, rematchTimer: null, lastEvent: null, createdAt: Date.now(), lastActivity: Date.now(),
  };
  return room;
}
function register(room) { srv._internals.rooms.set(room.code, room); }
function unregister(room) { srv._internals.rooms.delete(room.code); room.seats.forEach((s) => srv.clearGrace(s)); }

(async () => {
  await new Promise((res) => stub.listen(0, "127.0.0.1", res));
  const stubBase = "http://127.0.0.1:" + stub.address().port;
  process.env.SUPABASE_SERVICE_KEY = "service-test-key";
  process.env.KHASRANA_SB_URL = stubBase;
  process.env.KHASRANA_OUTBOX_PATH = path.join(os.tmpdir(), "khasrana-depb-outbox-" + process.pid + ".jsonl");
  process.env.KHASRANA_DEADLETTER_PATH = path.join(os.tmpdir(), "khasrana-depb-deadletter-" + process.pid + ".jsonl");
  srv = require("./server.js");
  engine = require("./engine.js");

  // --- Boundary A: departure at EXACTLY 75% -> recorded LOSS
  console.log("--- boundary A: exactly 75% ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-b75a" }, { name: "B", userId: "user-b75b" }, { name: "C", userId: "user-b75c" },
    ], { boardTotals: [75, 40, 20], turn: 1 });
    register(room);
    srv.markDisconnected(room, 0);
    check("A: progress stamped exactly 0.75", room.seats[0].departedProgress === 0.75, "got " + room.seats[0].departedProgress);
    srv.expireGrace(room, 0);
    srv.recordFinishedMatch(room, [80, 60, 30]);
    await settle(room.matchKey, 3);
    const rows = rowsFor(room.matchKey);
    const aRow = rows.find((r) => r.user_id === "user-b75a");
    check("A: three rows recorded (departed seat included at exactly 75%)", rows.length === 3, "got " + rows.length);
    check("A: departed seat records a LOSS", !!aRow && aRow.result === "loss", JSON.stringify(aRow));
    check("A: ranked loss lands for the departed seat", stats("user-b75a").losses === 1 && stats("user-b75a").played === 1);
    unregister(room);
  }

  // --- Boundary B: departure at 74% -> nothing recorded
  console.log("--- boundary B: 74% ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-b74a" }, { name: "B", userId: "user-b74b" }, { name: "C", userId: "user-b74c" },
    ], { boardTotals: [74, 40, 20], turn: 1 });
    register(room);
    srv.markDisconnected(room, 0);
    check("B: progress stamped 0.74", room.seats[0].departedProgress === 0.74, "got " + room.seats[0].departedProgress);
    srv.expireGrace(room, 0);
    srv.recordFinishedMatch(room, [80, 60, 30]);
    await settle(room.matchKey, 2);
    const rows = rowsFor(room.matchKey);
    check("B: only the two finishers recorded", rows.length === 2, "got " + rows.length);
    check("B: no row / no ranked change for the departed seat", !rows.some((r) => r.user_id === "user-b74a") && stats("user-b74a").played === 0);
    unregister(room);
  }

  // --- Boundary C: departure at 76% -> recorded LOSS (added for the V159 final gate, 2026-12-15)
  console.log("--- boundary C: 76% ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-b76a" }, { name: "B", userId: "user-b76b" }, { name: "C", userId: "user-b76c" },
    ], { boardTotals: [76, 40, 20], turn: 1 });
    register(room);
    srv.markDisconnected(room, 0);
    check("C: progress stamped 0.76", room.seats[0].departedProgress === 0.76, "got " + room.seats[0].departedProgress);
    srv.expireGrace(room, 0);
    srv.recordFinishedMatch(room, [80, 60, 30]);
    await settle(room.matchKey, 3);
    const rows = rowsFor(room.matchKey);
    const aRow = rows.find((r) => r.user_id === "user-b76a");
    check("C: three rows recorded (departed seat included at 76%)", rows.length === 3, "got " + rows.length);
    check("C: departed seat's own row is a LOSS", !!aRow && aRow.result === "loss", JSON.stringify(aRow));
    check("C: ranked loss lands for the departed seat", stats("user-b76a").losses === 1 && stats("user-b76a").played === 1);
    unregister(room);
  }

  // --- Boundary D: departure at 90% -> recorded LOSS (added for the V159 final gate, 2026-12-15)
  console.log("--- boundary D: 90% ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-b90a" }, { name: "B", userId: "user-b90b" }, { name: "C", userId: "user-b90c" },
    ], { boardTotals: [90, 40, 20], turn: 1 });
    register(room);
    srv.markDisconnected(room, 0);
    check("D: progress stamped 0.90", room.seats[0].departedProgress === 0.90, "got " + room.seats[0].departedProgress);
    srv.expireGrace(room, 0);
    srv.recordFinishedMatch(room, [95, 60, 30]);
    await settle(room.matchKey, 3);
    const rows = rowsFor(room.matchKey);
    const aRow = rows.find((r) => r.user_id === "user-b90a");
    check("D: three rows recorded (departed seat included at 90%)", rows.length === 3, "got " + rows.length);
    check("D: departed seat's own row is a LOSS", !!aRow && aRow.result === "loss", JSON.stringify(aRow));
    check("D: ranked loss lands for the departed seat", stats("user-b90a").losses === 1 && stats("user-b90a").played === 1);
    unregister(room);
  }

  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
