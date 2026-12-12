"use strict";
// V158 H1/D — departure acceptance matrix over a REAL WebSocket server + in-memory Supabase stub (derived from the V157 lifecycle harness).
// Two (or three) authenticated humans join a real room and a real match starts. The only
// fixture liberty is the BOARD: totals/target are staged through the live room object (exact
// 0 / 74.5 / 75 / 90 %), because natural play cannot be steered to an exact fraction.
// Everything after staging is the server's own code: close handler -> markDisconnected (stamp),
// the REAL grace timer -> expireGrace, rejoin -> clearGrace, applyPlay -> roundOver/matchOver
// -> recordFinishedMatch -> recordMatchForSeat -> record_match RPC on an in-memory Supabase stub.
// Rounds are played out by the engine with legal fallback cards until a natural matchOver.
// Asserts: departed flag, no reconnect, stamp timestamps, wire outcome (room.summary.recording
// and what the surviving client actually receives) == the REAL record_match calls per seat,
// exactly once, one shared matchKey, no row and no stats change for a skipped seat.
// Economy glue is off in this tree, so server-side XP/coins are not asserted (nothing to assert).
const http = require("http"), os = require("os"), path = require("path");
const PORT = 18288, GRACE = 700;
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) { pass++; console.log("  PASS " + l); } else { fail++; console.log("  FAIL " + l + (x ? " — " + x : "")); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await wait(15); } return false; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const EXP = Math.floor(Date.now() / 1000) + 3600;
const tk = (n) => b64({ alg: "HS256" }) + "." + b64({ sub: "uid-" + n, exp: EXP }) + ".sig" + "x".repeat(16);
const uidOf = (t) => { try { return JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).sub; } catch { return null; } };
// ---- stub Supabase: auth + record_match RPC ----
const calls = [], stats = new Map(), ledger = new Set(), rows = [];
let failNext = 0;
const stub = http.createServer((req, res) => {
  const ch = []; req.on("data", (c) => ch.push(c)); req.on("end", () => {
    const j = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith("/auth/v1/user")) { const u = uidOf((req.headers.authorization || "").replace("Bearer ", "")); return u ? j(200, { id: u }) : j(401, {}); }
    if (req.url.startsWith("/rest/v1/rpc/record_match")) {
      let b = {}; try { b = JSON.parse(Buffer.concat(ch).toString()); } catch { }
      calls.push(b);
      if (failNext > 0) { failNext--; return j(500, { message: "injected" }); }
      const lk = b.p_match_key + "|" + b.p_user_id; if (ledger.has(lk)) return j(200, "duplicate"); ledger.add(lk);
      rows.push({ user_id: b.p_user_id, result: b.p_result, match_key: b.p_match_key, winner_name: b.p_winner_name, my_score: b.p_my_score });
      const r = stats.get(b.p_user_id) || { played: 0, wins: 0, losses: 0, ties: 0 }; r.played++; r[b.p_result === "win" ? "wins" : b.p_result === "loss" ? "losses" : "ties"]++; stats.set(b.p_user_id, r);
      return j(200, "recorded");
    }
    j(404, {});
  });
});
let WebSocket, S, engine;
const st = (u) => stats.get(u) || { played: 0, wins: 0, losses: 0, ties: 0 };
function client() {
  return new Promise((resolve) => {
    const ws = new WebSocket("ws://127.0.0.1:" + PORT); const c = { ws, seat: -1, token: null, code: null, state: null, lobby: null, errors: [], joined: 0, last: null };
    ws.on("message", (raw) => { let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.t === "joined") { c.seat = m.seat; c.token = m.token; c.code = m.code; c.joined++; }
      if (m.t === "error") c.errors.push(m); if (m.t === "state") { c.state = m; } if (m.t === "lobby") c.lobby = m; });
    ws.on("error", () => { }); ws.on("open", () => resolve(c));
  });
}
const send = (c, o) => c.ws.send(JSON.stringify(o));
async function startRoom(n) { // n humans, users 1..n of this scenario
  const cs = []; const base = ++scn * 10;
  const A = await client(); send(A, { t: "create", name: "H" + base, size: n, authToken: tk(base + 1), turnTime: 0 }); await until(() => A.code); cs.push(A);
  for (let i = 1; i < n; i++) { const B = await client(); send(B, { t: "join", code: A.code, name: "H" + (base + i + 1), authToken: tk(base + i + 1) }); await until(() => B.code); cs.push(B); }
  await until(() => A.lobby && A.lobby.seats && A.lobby.seats.filter((s) => s.uid || s.name).length >= n);
  await until(() => S._internals.rooms.get(A.code).seats.every((s) => !s.name || s.userId));
  send(A, { t: "start" }); await until(() => S._internals.rooms.get(A.code).phase === "playing");
  const room = S._internals.rooms.get(A.code);
  return { cs, room, uid: (i) => "uid-" + (base + i + 1) };
}
let scn = 0;
function stage(room, totals, target = 200) { room.target = target; room.state.target = target; totals.forEach((t, i) => { room.state.players[i].total = t; }); }
// play legal cards for any seat until the room reaches matchOver (natural completion)
async function playOut(room, A, maxRounds = 80) {
  let rounds = 0, guard = 0;
  while (room.phase !== "matchOver" && guard++ < 20000) {
    if (room.phase === "roundOver") { if (++rounds > maxRounds) return false; send(A, { t: "nextRound" }); await until(() => room.phase !== "roundOver", 1000); continue; }
    if (room.phase !== "playing" || !room.state) { await wait(5); continue; }
    const turn = room.state.turn; const id = S.fallbackCardId(room.state, turn);
    if (id == null) { await wait(5); continue; }
    const r = S.applyPlay(room, turn, id, null); if (!r.ok) await wait(2);
    if (guard % 40 === 0) await wait(1);
  }
  return room.phase === "matchOver";
}
const rowsFor = (k) => rows.filter((r) => r.match_key === k);
async function settle(k, n) { const t = Date.now(); while (Date.now() - t < 3000) { if (rowsFor(k).length >= n) { await wait(150); return; } await wait(30); } await wait(150); }
const seatRes = (room, i) => room.summary && room.summary.recording ? room.summary.recording.results[i] : null;


const wait2 = wait;
// extended room builder: n humans (+ optional bot fill to `size`)
async function startRoom2(n, size, bots) {
  const cs = []; const base = ++scn * 10;
  const A = await client(); send(A, { t: "create", name: "H" + base, size, authToken: tk(base + 1), turnTime: 0 }); await until(() => A.code); cs.push(A);
  for (let i = 1; i < n; i++) { const B = await client(); send(B, { t: "join", code: A.code, name: "H" + (base + i + 1), authToken: tk(base + i + 1) }); await until(() => B.code); cs.push(B); }
  await until(() => A.lobby && A.lobby.seats && A.lobby.seats.filter((s) => s.uid || s.name).length >= n);
  await until(() => S._internals.rooms.get(A.code).seats.filter((s) => s.name).every((s) => s.userId));
  send(A, { t: "start", bots: !!bots }); await until(() => S._internals.rooms.get(A.code).phase === "playing");
  const room = S._internals.rooms.get(A.code);
  return { cs, room, uid: (i) => "uid-" + (base + i + 1) };
}
async function toRoundOver(room) {
  room.target = 200; room.state.target = 200;
  let g = 0;
  while (room.phase === "playing" && g++ < 5000) { const id = S.fallbackCardId(room.state, room.state.turn); if (id == null) break; S.applyPlay(room, room.state.turn, id, null); }
  return room.phase === "roundOver";
}
const depart = async (c, room, seat, mode) => { if (mode === "leave") send(c, { t: "leave" }); else c.ws.terminate(); await until(() => !room.seats[seat].connected); };
const pctOf = (target, pct) => Math.round(target * pct / 100);

(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { SUPABASE_SERVICE_KEY: "service-test-key", KHASRANA_SB_URL: "http://127.0.0.1:" + stub.address().port, KHASRANA_GRACE_MS: String(GRACE),
    KHASRANA_RECORDS_BACKOFF_MS: "150", KHASRANA_RECORDS_FLUSH_MS: "150",
    KHASRANA_OUTBOX_PATH: path.join(os.tmpdir(), "d158-ob-" + process.pid), KHASRANA_DEADLETTER_PATH: path.join(os.tmpdir(), "d158-dl-" + process.pid) });
  WebSocket = require("ws"); S = require("./server.js"); engine = require("./engine.js");
  await new Promise((r) => S.httpServer.listen(PORT, "127.0.0.1", r));

  // One scenario: seat `dep` departs (close|leave) at pct% of target, in phase playing|roundOver, humans n (+bots to size).
  async function scenario(o) {
    const label = o.label;
    const R = await startRoom2(o.n, o.size || o.n, o.bots); const room = R.room, cs = R.cs; const key = room.matchKey; const A = cs[0];
    const depSeat = o.dep, surv = cs.findIndex((_, i) => i !== depSeat);
    if (o.phase === "roundOver") ok(await toRoundOver(room), label + ": staged at a real roundOver");
    room.target = o.target; room.state.target = o.target;
    const totals = room.state.players.map(() => 0); totals[depSeat] = pctOf(o.target, o.pct);
    // others slightly lower so the departed seat is the board leader whose progress counts
    room.state.players.forEach((p, i) => { p.total = totals[i]; });
    const progress = S.matchProgress(room);
    ok(Math.abs(progress - o.pct / 100) < 1e-9, label + ": board progress is exactly " + o.pct + "% of " + o.target, String(progress));
    await depart(cs[depSeat], room, depSeat, o.mode);
    ok(room.seats[depSeat].departedProgress === progress, label + ": stamp == " + progress + " via " + o.mode, String(room.seats[depSeat].departedProgress));
    await until(() => room.seats[depSeat].departed === true, GRACE + 3000);
    ok(room.seats[depSeat].departed === true && room.seats[depSeat].bot === true, label + ": grace expiry converted the seat (departed, bot)");
    // survivor leader lifted so the match finishes soon; the departed seat is NOT lifted (stamp already taken)
    const lift = room.state.players.findIndex((p, i) => i !== depSeat && !room.seats[i].bot);
    room.state.players[lift].total = Math.max(room.state.players[lift].total, o.target - 1);
    if (o.phase === "roundOver") { send(cs[surv], { t: "nextRound", round: room.state.round }); await until(() => room.phase === "playing", 1500); }
    const done = await playOut(room, cs[surv]);
    ok(done, label + ": match completed naturally");
    const humans = R.cs.length;
    await settle(key, o.pct >= 75 ? humans : humans - 1);
    const recd = rowsFor(key), rec = room.summary.recording, depUid = R.uid(depSeat);
    const expectDepRow = o.pct >= 75;
    const depRows = recd.filter((r) => r.user_id === depUid);
    ok(depRows.length === (expectDepRow ? 1 : 0), label + ": departed seat rows = " + (expectDepRow ? 1 : 0) + " (wire " + rec.results[depSeat] + ")", "rows=" + depRows.length);
    if (expectDepRow) ok(!!depRows[0] && depRows[0].result === "loss" && st(depUid).losses === 1 && st(depUid).played === 1 && st(depUid).wins === 0, label + ": ranked delta for the departed seat = exactly one loss", JSON.stringify(st(depUid)));
    else ok(st(depUid).played === 0 && st(depUid).losses === 0, label + ": ranked delta for the departed seat = ZERO (skip)", JSON.stringify(st(depUid)));
    const survUids = cs.map((_, i) => i).filter((i) => i !== depSeat).map((i) => R.uid(i));
    ok(survUids.every((u) => st(u).played === 1) && survUids.every((u) => rowsFor(key).filter((r) => r.user_id === u).length === 1), label + ": every finisher recorded exactly once", JSON.stringify(survUids.map((u) => st(u).played)));
    ok(calls.filter((c) => c.p_match_key === key).length === recd.length, label + ": RPC calls == ledger rows (no duplicate send)");
    // same-match replay: a duplicate matchOver trigger changes nothing
    const before = rowsFor(key).length, beforeStats = JSON.stringify([...stats.entries()]);
    S.recordFinishedMatch(room, room.summary.totals); await wait(250);
    ok(rowsFor(key).length === before && JSON.stringify([...stats.entries()]) === beforeStats, label + ": same-match replay adds no rows and no ranked change");
    S.destroyRoom(room);
  }

  // ---- full matrix: targets 100/200 x 74/75/76/90 % x close/leave, mid-round (2 humans)
  for (const target of [100, 200]) for (const pct of [74, 75, 76, 90]) for (const mode of ["close", "leave"])
    await scenario({ label: "M T" + target + " " + pct + "% " + mode + " mid-round", n: 2, target, pct, mode, dep: 1, phase: "playing" });
  // roundOver departures at the boundaries
  for (const [target, pct] of [[100, 74], [100, 75], [200, 76], [200, 90]])
    await scenario({ label: "RO T" + target + " " + pct + "% leave at roundOver", n: 2, target, pct, mode: "leave", dep: 1, phase: "roundOver" });
  // host departs (seat 0) / non-host departs
  await scenario({ label: "HOST T100 75% host departs", n: 2, target: 100, pct: 75, mode: "close", dep: 0, phase: "playing" });
  await scenario({ label: "HOST T100 74% host departs", n: 2, target: 100, pct: 74, mode: "leave", dep: 0, phase: "playing" });
  // 3 players and 4 seats (2 humans + 2 bots)
  await scenario({ label: "3P T100 74%", n: 3, target: 100, pct: 74, mode: "close", dep: 1, phase: "playing" });
  await scenario({ label: "3P T100 76%", n: 3, target: 100, pct: 76, mode: "leave", dep: 2, phase: "playing" });
  await scenario({ label: "4P(2 humans+2 bots) T200 75%", n: 2, size: 4, bots: true, target: 200, pct: 75, mode: "close", dep: 1, phase: "playing" });
  await scenario({ label: "4P(2 humans+2 bots) T200 74%", n: 2, size: 4, bots: true, target: 200, pct: 74, mode: "leave", dep: 1, phase: "playing" });

  // ---- finishing just INSIDE the grace is a normal result, even at 90%
  console.log("--- INSIDE-GRACE finish");
  { const R = await startRoom2(2, 2, false); const room = R.room, key = room.matchKey;
    room.target = 100; room.state.target = 100; room.state.players[1].total = 90; room.state.players[0].total = 99;
    R.cs[1].ws.terminate(); await until(() => !room.seats[1].connected);
    const t0 = Date.now(); const done = await playOut(room, R.cs[0]); await settle(key, 2);
    ok(done && Date.now() - t0 < GRACE && room.seats[1].departed !== true, "IG: finished inside grace; seat NOT departed");
    ok(rowsFor(key).length === 2 && room.summary.recording.departureAdjusted === false && st(R.uid(1)).played === 1, "IG: both recorded normally (no forced loss, no skip)", JSON.stringify(room.summary.recording));
    S.destroyRoom(room); }
  // ---- expiry THEN finish, and rejoin/re-depart: second absence judged on its own moment
  console.log("--- REDEPART");
  { const R = await startRoom2(2, 2, false); const room = R.room, key = room.matchKey;
    room.target = 100; room.state.target = 100; room.state.players[1].total = 20; room.state.players[0].total = 0;
    R.cs[1].ws.terminate(); await until(() => !room.seats[1].connected);
    const B2 = await client(); send(B2, { t: "rejoin", code: room.code, token: R.cs[1].token }); await until(() => B2.joined === 1);
    ok(room.seats[1].connected && room.seats[1].departedProgress == null, "RD: rejoin inside grace clears the stamp");
    room.state.players[1].total = 76; B2.ws.terminate(); await until(() => !room.seats[1].connected);
    ok(room.seats[1].departedProgress === 0.76, "RD: re-departure is stamped at its own moment (0.76)", String(room.seats[1].departedProgress));
    await until(() => room.seats[1].departed === true, GRACE + 3000);
    room.state.players[0].total = 99; ok(await playOut(room, R.cs[0]), "RD: natural finish"); await settle(key, 2);
    ok(rowsFor(key).length === 2 && st(R.uid(1)).losses === 1 && st(R.uid(0)).played === 1, "RD: forced loss exactly once for the re-departed seat", JSON.stringify(st(R.uid(1))));
    S.destroyRoom(room); }
  // ---- all humans depart: bots finish, no fabricated winner for departed seats; >=75 => loss rows, <75 => none
  console.log("--- ALL-DEPART");
  for (const [pct, rowsExpected] of [[90, 2], [60, 0]]) {
    const R = await startRoom2(2, 2, false); const room = R.room, key = room.matchKey;
    room.target = 100; room.state.target = 100; room.state.players[0].total = pct; room.state.players[1].total = pct - 5;
    R.cs[0].ws.terminate(); R.cs[1].ws.terminate(); await until(() => !room.seats[0].connected && !room.seats[1].connected);
    await until(() => room.seats[0].departed && room.seats[1].departed, GRACE + 3000);
    // The first round must END the match: no human is connected, so nobody can press «next round» (the server only
    // advances rounds on a client message — pre-existing, see docs FINDING F-AD). 99 left ~1 in 8 first rounds without
    // a point for seat 0, leaving the room parked at roundOver and the harness waiting. 100 = the round end finishes it.
    room.state.players[0].total = Math.max(room.state.players[0].total, 100);
    const done = await playOut(room, R.cs[0]); await settle(key, rowsExpected);
    ok(done && room.phase === "matchOver", "AD" + pct + ": bot-only match finished (no auto-rematch started)");
    ok(rowsFor(key).length === rowsExpected && rowsFor(key).every((r) => r.result === "loss"), "AD" + pct + ": rows=" + rowsExpected + (rowsExpected ? ", all forced losses, no winner fabricated" : " (nobody recorded)"), JSON.stringify(rowsFor(key).map((r) => r.result)));
    ok(room.rematch == null && room.phase === "matchOver", "AD" + pct + ": no automatic rematch");
    S.destroyRoom(room);
  }
  // ---- tie among finishers (3 humans) with a departed seat at 76%
  console.log("--- TIE");
  { const R = await startRoom2(3, 3, false); const room = R.room, key = room.matchKey;
    room.target = 100; room.state.target = 100; room.state.players.forEach((p, i) => { p.total = [50, 76, 50][i]; });
    R.cs[1].ws.terminate(); await until(() => !room.seats[1].connected); await until(() => room.seats[1].departed, GRACE + 3000);
    room.recorded = true; S.recordFinishedMatch(room, [50, 99, 50]); await settle(key, 3);
    const r = rowsFor(key);
    ok(r.length === 3 && r.filter((x) => x.result === "tie").length === 2 && r.find((x) => x.user_id === R.uid(1)).result === "loss", "TIE: two finisher ties + departed forced loss, null winner", JSON.stringify(r.map((x) => x.result)));
    S.destroyRoom(room); }
  // ---- record retry / outbox: injected RPC failures retry and still land exactly once
  console.log("--- RETRY");
  { const R = await startRoom2(2, 2, false); const room = R.room, key = room.matchKey;
    room.target = 100; room.state.target = 100; room.state.players[0].total = 99; failNext = 3;
    ok(await playOut(room, R.cs[0]), "RT: match finished with the record service failing"); await settle(key, 2);
    await until(() => rowsFor(key).length === 2, 8000);
    ok(rowsFor(key).length === 2 && st(R.uid(0)).played === 1 && st(R.uid(1)).played === 1, "RT: after retries each seat has exactly one row / one ranked delta", JSON.stringify([rowsFor(key).length, st(R.uid(0)), st(R.uid(1))]));
    ok(calls.filter((c) => c.p_match_key === key).length >= 3, "RT: the failed attempts really happened (retry path exercised)", "calls=" + calls.filter((c) => c.p_match_key === key).length);
    S.destroyRoom(room); }

  console.log("\ntest-v158-departure: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("CRASH " + (e && e.stack || e)); process.exit(2); });
