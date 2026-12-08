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

  // Env must be set BEFORE requiring server.js (it reads them at startup).
  process.env.SUPABASE_SERVICE_KEY = "service-test-key";
  process.env.KHASRANA_SB_URL = stubBase;
  process.env.KHASRANA_OUTBOX_PATH = path.join(os.tmpdir(), "khasrana-dep-outbox-" + process.pid + ".jsonl");
  process.env.KHASRANA_DEADLETTER_PATH = path.join(os.tmpdir(), "khasrana-dep-deadletter-" + process.pid + ".jsonl");
  srv = require("./server.js");
  engine = require("./engine.js");
  check("server version is 155", srv.SERVER_VERSION === 155, "got " + srv.SERVER_VERSION);
  check("departure threshold is 0.75", srv.DEPARTURE_LOSS_THRESHOLD === 0.75);

  // --- 1. Departure at 40% + no return: nothing recorded for the departed
  //        seat; finishers record, and the winner is the best FINISHER
  //        even though the departed seat's bot ends with the lowest total.
  console.log("--- 1: departure at 40%, no return ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-1a" }, { name: "B", userId: "user-1b" }, { name: "C", userId: "user-1c" },
    ], { boardTotals: [40, 10, 25], turn: 1 });
    register(room);
    srv.markDisconnected(room, 0);
    check("1: progress stamped at first unmanned moment (40/100)", room.seats[0].departedProgress === 0.4, "got " + room.seats[0].departedProgress);
    srv.expireGrace(room, 0);
    check("1: grace expiry marks the seat departed + bot", room.seats[0].departed === true && room.seats[0].bot === true);
    srv.recordFinishedMatch(room, [30, 55, 80]); // A's bot seat ends LOWEST (30)
    await settle(room.matchKey, 2);
    const rows = rowsFor(room.matchKey);
    check("1: exactly two rows recorded (finishers only)", rows.length === 2, "got " + rows.length);
    check("1: no row and no ranked change for the departed seat", !rows.some((r) => r.user_id === "user-1a") && stats("user-1a").played === 0, JSON.stringify(stats("user-1a")));
    const bRow = rows.find((r) => r.user_id === "user-1b"), cRow = rows.find((r) => r.user_id === "user-1c");
    check("1: best finisher (B, 55) records the WIN — not the departed seat", !!bRow && bRow.result === "win", JSON.stringify(bRow));
    check("1: winner_name names the finisher winner on every row", !!bRow && !!cRow && bRow.winner_name === "B" && cRow.winner_name === "B");
    check("1: the other finisher records a loss", !!cRow && cRow.result === "loss");
    check("1: players list keeps all seats' names + final scores", !!bRow && bRow.players.length === 3 && bRow.players[0].name === "A" && bRow.players[0].score === 30 && bRow.players[2].score === 80, JSON.stringify(bRow && bRow.players));
    check("1: ranked increments for finishers only", stats("user-1b").wins === 1 && stats("user-1c").losses === 1);
    unregister(room);
  }

  // --- 2. Departure at 80% + no return: the departed seat records a LOSS
  //        even though its bot ends with the lowest total; the best
  //        finisher records the win.
  console.log("--- 2: departure at 80%, no return ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-2a" }, { name: "B", userId: "user-2b" },
    ], { boardTotals: [80, 30], turn: 0 });
    register(room);
    srv.markDisconnected(room, 1); // B leaves; the board's highest total (A's 80) sets the progress
    check("2: progress measured from the highest board total (80/100)", room.seats[1].departedProgress === 0.8, "got " + room.seats[1].departedProgress);
    srv.expireGrace(room, 1);
    srv.recordFinishedMatch(room, [60, 20]); // B's bot seat ends LOWEST (20)
    await settle(room.matchKey, 2);
    const rows = rowsFor(room.matchKey);
    const aRow = rows.find((r) => r.user_id === "user-2a"), bRow = rows.find((r) => r.user_id === "user-2b");
    check("2: departed seat IS recorded — as a LOSS despite the lowest total", !!bRow && bRow.result === "loss", JSON.stringify(bRow));
    check("2: departed seat's ranked line moves (played 1, losses 1, wins 0)", stats("user-2b").played === 1 && stats("user-2b").losses === 1 && stats("user-2b").wins === 0, JSON.stringify(stats("user-2b")));
    check("2: the finisher records the WIN with winner_name = himself", !!aRow && aRow.result === "win" && aRow.winner_name === "A" && bRow.winner_name === "A");
    unregister(room);
  }

  // --- 3. Disconnect + rejoin within grace at 85%: the stamp is wiped
  //        and the seat records normally — it can win.
  console.log("--- 3: disconnect at 85%, rejoin in time ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-3a" }, { name: "B", userId: "user-3b" },
    ], { boardTotals: [85, 40], turn: 1 });
    srv.markDisconnected(room, 0);
    check("3: progress stamped 0.85 while away", room.seats[0].departedProgress === 0.85, "got " + room.seats[0].departedProgress);
    // The rejoin handler's state contract: socket restored, connected,
    // clearGrace wipes the grace state AND the departure stamp.
    room.seats[0].ws = { readyState: 1, send() { } };
    room.seats[0].connected = true;
    srv.clearGrace(room.seats[0]);
    check("3: rejoin clears the departure stamp", room.seats[0].departedProgress === null && !room.seats[0].departed);
    srv.recordFinishedMatch(room, [10, 50]);
    await settle(room.matchKey, 2);
    const aRow = rowsFor(room.matchKey).find((r) => r.user_id === "user-3a");
    check("3: the rejoined seat records a normal WIN", !!aRow && aRow.result === "win" && aRow.winner_name === "A", JSON.stringify(aRow));
    check("3: ranked line is a plain win", stats("user-3a").played === 1 && stats("user-3a").wins === 1);
  }

  // --- 4. Disconnect at 90%, match ends DURING the grace: the seat is
  //        still a finisher and records normally.
  console.log("--- 4: disconnect at 90%, match ends inside the grace ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-4a" }, { name: "B", userId: "user-4b" },
    ], { boardTotals: [90, 10], turn: 0 });
    srv.markDisconnected(room, 1);
    check("4: stamp is 0.9 but the seat is NOT departed (grace running)", room.seats[1].departedProgress === 0.9 && !room.seats[1].departed);
    srv.recordFinishedMatch(room, [70, 30]); // B ends lowest while still in grace
    await settle(room.matchKey, 2);
    const bRow = rowsFor(room.matchKey).find((r) => r.user_id === "user-4b");
    check("4: in-grace seat records a normal WIN", !!bRow && bRow.result === "win" && bRow.winner_name === "B", JSON.stringify(bRow));
    room.seats.forEach((s) => srv.clearGrace(s));
  }

  // --- 5. Explicit leave at 80%: the leave handler's mid-match path is
  //        the same markDisconnected entry point a dropped socket uses,
  //        so the ruling is identical — a recorded loss.
  console.log("--- 5: explicit leave at 80% ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-5a" }, { name: "B", userId: "user-5b" },
    ], { boardTotals: [20, 80], turn: 1 });
    register(room);
    srv.markDisconnected(room, 0); // exactly what handleLeave calls mid-match
    check("5: leave stamps progress 0.8", room.seats[0].departedProgress === 0.8, "got " + room.seats[0].departedProgress);
    srv.expireGrace(room, 0);
    srv.recordFinishedMatch(room, [15, 90]);
    await settle(room.matchKey, 2);
    const aRow = rowsFor(room.matchKey).find((r) => r.user_id === "user-5a");
    const bRow = rowsFor(room.matchKey).find((r) => r.user_id === "user-5b");
    check("5: the leaver records a LOSS", !!aRow && aRow.result === "loss" && stats("user-5a").losses === 1, JSON.stringify(aRow));
    check("5: the finisher records the WIN", !!bRow && bRow.result === "win" && bRow.winner_name === "B");
    unregister(room);
  }

  // --- 6. Departure, then the room dies before the match ends:
  //        the departure machinery itself writes nothing, ever.
  console.log("--- 6: departure, room dies before match end ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-6a" }, { name: "B", userId: "user-6b" },
    ], { boardTotals: [85, 10], turn: 1 });
    register(room);
    const reqMark = requests.length, rowMark = matchRows.length;
    srv.markDisconnected(room, 0);
    srv.expireGrace(room, 0);
    unregister(room); // room destroyed; recordFinishedMatch is never called
    await wait(400);
    const recCalls = requests.slice(reqMark).filter((r) => r.path.includes("record_match") && r.method === "POST" && !(r.body && r.body.p_match_key === "__probe__"));
    check("6: no record_match call from disconnect/expiry alone", recCalls.length === 0, "got " + recCalls.length);
    check("6: no match rows, no ranked change", matchRows.length === rowMark && stats("user-6a").played === 0 && stats("user-6b").played === 0);
  }

  // --- 7. Regression: a seat that was a bot from the start is never
  //        recorded — and neither is a previous match's converted seat
  //        carried into a rematch (startMatch marks it departed at 0).
  console.log("--- 7: start-bot + rematch-converted seats ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-7a" },
      { name: "كمبيوتر 1", seat: { bot: true, userId: null, token: null } },
      { name: "C", userId: "user-7c", seat: { bot: true, departed: true, departedProgress: 0 } },
    ], { boardTotals: [0, 0, 0], turn: 0 });
    srv.recordFinishedMatch(room, [50, 10, 20]);
    await settle(room.matchKey, 1);
    const rows = rowsFor(room.matchKey);
    check("7: exactly one row (the human finisher)", rows.length === 1 && rows[0].user_id === "user-7a", "got " + rows.length);
    check("7: start-bot never recorded", stats("user-7c").played === 0 && !rows.some((r) => r.user_id === "user-7c"));
    check("7: human's result follows the standing bot-winner behaviour (bot lowest → loss, winner_name = the bot)", rows[0].result === "loss" && rows[0].winner_name === "كمبيوتر 1", JSON.stringify(rows[0]));
  }

  // --- 8. startMatch resets departure state per match: a converted
  //        seat from a previous match enters as departed-at-0, a
  //        connected human enters clean, an away human is stamped 0.
  console.log("--- 8: startMatch per-match reset ---");
  {
    const room = makeRoom([
      { name: "Host", userId: "user-8h" },
      { name: "Ghost", userId: "user-8g", seat: { bot: true, departed: true, departedProgress: 0.9, connected: true } },
      { name: "Away", userId: "user-8a", seat: { connected: false, departedProgress: 0.5 } },
    ], { phase: "lobby", boardTotals: [0, 0, 0], turn: 0 });
    srv.startMatch(room);
    check("8: converted seat enters the new match departed at 0", room.seats[1].departed === true && room.seats[1].departedProgress === 0, "got departed=" + room.seats[1].departed + " progress=" + room.seats[1].departedProgress);
    check("8: connected human enters clean", room.seats[0].departed === false && room.seats[0].departedProgress === null);
    check("8: away human is stamped 0 (unmanned from minute zero), not yet departed", room.seats[2].departedProgress === 0 && room.seats[2].departed === false);
    room.seats.forEach((s) => srv.clearGrace(s));
    if (room.botTimer) { clearTimeout(room.botTimer); room.botTimer = null; }
    if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
  }

  // --- 9. Finisher tie with a departed seat present: the tie is judged
  //        at the finishers' minimum and winner_name stays null.
  console.log("--- 9: finisher tie + departed seat ---");
  {
    const room = makeRoom([
      { name: "A", userId: "user-9a" }, { name: "B", userId: "user-9b" }, { name: "C", userId: "user-9c" },
    ], { boardTotals: [50, 20, 20], turn: 1 });
    register(room);
    srv.markDisconnected(room, 0); // progress 0.5 → sub-threshold
    srv.expireGrace(room, 0);
    srv.recordFinishedMatch(room, [90, 40, 40]); // finishers tie at 40; departed seat is highest anyway
    await settle(room.matchKey, 2);
    const rows = rowsFor(room.matchKey);
    const bRow = rows.find((r) => r.user_id === "user-9b"), cRow = rows.find((r) => r.user_id === "user-9c");
    check("9: departed seat skipped", !rows.some((r) => r.user_id === "user-9a") && stats("user-9a").played === 0);
    check("9: both finishers record a TIE with null winner_name", !!bRow && !!cRow && bRow.result === "tie" && cRow.result === "tie" && bRow.winner_name === null && cRow.winner_name === null, JSON.stringify(rows));
    unregister(room);
  }

  stub.close();
  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
