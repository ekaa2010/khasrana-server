"use strict";
// V157 closure H1 — deterministic departure lifecycle over a REAL WebSocket server.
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
const PORT = 18188, GRACE = 1500;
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
const stub = http.createServer((req, res) => {
  const ch = []; req.on("data", (c) => ch.push(c)); req.on("end", () => {
    const j = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith("/auth/v1/user")) { const u = uidOf((req.headers.authorization || "").replace("Bearer ", "")); return u ? j(200, { id: u }) : j(401, {}); }
    if (req.url.startsWith("/rest/v1/rpc/record_match")) {
      let b = {}; try { b = JSON.parse(Buffer.concat(ch).toString()); } catch { }
      calls.push(b);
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

(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { SUPABASE_SERVICE_KEY: "service-test-key", KHASRANA_SB_URL: "http://127.0.0.1:" + stub.address().port, KHASRANA_GRACE_MS: String(GRACE),
    KHASRANA_OUTBOX_PATH: path.join(os.tmpdir(), "lc-ob-" + process.pid), KHASRANA_DEADLETTER_PATH: path.join(os.tmpdir(), "lc-dl-" + process.pid) });
  WebSocket = require("ws"); S = require("./server.js"); engine = require("./engine.js");
  await new Promise((r) => S.httpServer.listen(PORT, "127.0.0.1", r));
  ok(S.GRACE_MS === GRACE, "grace under test = " + GRACE + "ms (production default stays 180000)", "got " + S.GRACE_MS);
  const defaultGrace = require("child_process").execFileSync(process.execPath, ["-e", "delete process.env.KHASRANA_GRACE_MS;process.env.SUPABASE_SERVICE_KEY='x';console.log(require('./server.js').GRACE_MS);process.exit(0)"], { cwd: __dirname, encoding: "utf8", env: Object.assign({}, process.env, { KHASRANA_GRACE_MS: "", PORT: "0" }) }).trim().split("\n").pop();
  ok(defaultGrace === "180000", "default grace is 180s (unset env)", defaultGrace);

  // permanent departure of seat 1 (B) at a staged progress; returns evidence
  async function permanent(label, totals, expectDep, { leaderSeat = 0 } = {}) {
    console.log("--- " + label);
    const R = await startRoom(2); const [A, B] = R.cs; const room = R.room; const key = room.matchKey;
    stage(room, totals); const p = S.matchProgress(room);
    const t0 = Date.now(); B.ws.terminate();
    await until(() => !room.seats[1].connected);
    const stamp = room.seats[1].departedProgress, dcAt = room.seats[1].dcAt;
    ok(stamp === p, label + ": stamp equals board progress at first unmanned moment", stamp + " vs " + p);
    ok(typeof dcAt === "number" && dcAt >= t0, label + ": dcAt timestamp recorded", String(dcAt));
    await until(() => room.seats[1].departed === true, GRACE + 2500);
    ok(room.seats[1].departed === true && room.seats[1].bot === true && room.seats[1].token === null, label + ": grace expiry marks the seat departed, bot, token dead");
    ok(Date.now() - t0 >= GRACE - 50, label + ": expiry only after the grace (" + (Date.now() - t0) + "ms)");
    // no reconnect after departure: seat token rejoin AND code+account join both refused
    const Rj = await client(); send(Rj, { t: "rejoin", code: R.room.code, token: B.token }); await until(() => Rj.errors.length);
    const Cj = await client(); send(Cj, { t: "join", code: R.room.code, name: "x", authToken: tk(parseInt(R.uid(1).slice(4), 10)) }); await until(() => Cj.errors.length);
    ok(Rj.joined === 0 && Cj.joined === 0 && room.seats[1].connected === true && room.seats[1].departed === true, label + ": no reconnect — token rejoin and account join both refused", JSON.stringify([Rj.errors[0] && Rj.errors[0].code, Cj.errors[0] && Cj.errors[0].code]));
    // natural completion: the highest total (the departed or the survivor) is lifted near the target AFTER the stamp
    const hiSeat = room.state.players[0].total >= room.state.players[1].total ? 0 : 1;
    room.state.players[hiSeat].total = Math.max(room.state.players[hiSeat].total, room.state.target - 1);
    const done = await playOut(room, A);
    ok(done && room.phase === "matchOver", label + ": match completed NATURALLY (engine rounds, no timeout harness)");
    await settle(key, 1);
    const recd = rowsFor(key);
    const rec = room.summary.recording;
    const skipB = rec.results[1] === "skip";
    ok(skipB === !expectDep.recordB, label + ": wire outcome for B = " + rec.results[1] + " (expected " + (expectDep.recordB ? "loss" : "skip") + ")", JSON.stringify(rec));
    ok(rec.departureAdjusted === true, label + ": departureAdjusted flag set");
    ok(recd.length === (expectDep.recordB ? 2 : 1), label + ": record_match persisted exactly " + (expectDep.recordB ? 2 : 1) + " row(s)", "rows=" + recd.length + " calls=" + calls.filter((c) => c.p_match_key === key).length);
    ok(calls.filter((c) => c.p_match_key === key).length === recd.length, label + ": exactly once — RPC call count equals ledger rows (no duplicates)");
    ok(!!key && recd.every((r) => r.match_key === key), label + ": one shared matchKey on every row");
    const aRow = recd.find((r) => r.user_id === R.uid(0)), bRow = recd.find((r) => r.user_id === R.uid(1));
    ok(!!aRow && aRow.result === rec.results[0], label + ": survivor row == frozen wire result (" + (aRow && aRow.result) + ")");
    if (expectDep.recordB) ok(!!bRow && bRow.result === "loss" && rec.results[1] === "loss", label + ": departed seat recorded a FORCED LOSS");
    else ok(!bRow && st(R.uid(1)).played === 0, label + ": NO row and NO stats/ranked change for the skipped seat", JSON.stringify(st(R.uid(1))));
    ok(st(R.uid(0)).played === 1, label + ": survivor played +1 exactly");
    await until(() => A.state && A.state.phase === "matchOver" && A.state.roundSummary && A.state.roundSummary.recording, 1500);
    ok(!!(A.state && A.state.roundSummary && A.state.roundSummary.recording) && JSON.stringify(A.state.roundSummary.recording) === JSON.stringify(rec), label + ": the surviving CLIENT received the same frozen outcome over the wire", JSON.stringify(A.state && A.state.roundSummary && A.state.roundSummary.recording));
    S.destroyRoom(room); return { key, rec };
  }
  await permanent("D0 permanent departure at 0%", [0, 0], { recordB: false });
  await permanent("D74.5 permanent departure at 74.5%", [149, 100], { recordB: false });
  await permanent("D75 permanent departure at exactly 75%", [150, 100], { recordB: true });
  await permanent("D90 permanent departure at 90%", [180, 100], { recordB: true });
  await permanent("D74.5-leader departed seat is the leader at 74.5%", [100, 149], { recordB: false });
  await permanent("D75-leader departed seat is the leader at 75%", [100, 150], { recordB: true });

  // ---- finish BEFORE grace expires: not a departure -> recorded normally
  console.log("--- F-in: match ends while the seat is still inside its grace");
  { const R = await startRoom(2); const [A, B] = R.cs; const room = R.room; const key = room.matchKey;
    stage(room, [180, 100]); B.ws.terminate(); await until(() => !room.seats[1].connected);
    room.state.players[0].total = 199; const t0 = Date.now(); const done = await playOut(room, A);
    const dur = Date.now() - t0; ok(done, "F-in: match finished", "ms=" + dur);
    ok(dur < GRACE - 100 && room.seats[1].departed !== true, "F-in: finished inside grace, seat NOT departed (" + dur + "ms < " + GRACE + ")");
    await settle(key, 2); const recd = rowsFor(key);
    ok(recd.length === 2 && room.summary.recording.departureAdjusted === false, "F-in: both seats recorded, no departure adjustment", JSON.stringify(room.summary.recording));
    ok(recd.find((r) => r.user_id === R.uid(1)) && st(R.uid(1)).played === 1, "F-in: the disconnected-but-in-grace seat records normally (+1)");
    S.destroyRoom(room); }

  // ---- reconnect inside the grace clears the stamp; a LATER absence is judged on its own moment
  console.log("--- RJ: leave, return in time, leave again later");
  { const R = await startRoom(2); const [A, B] = R.cs; const room = R.room; const key = room.matchKey;
    stage(room, [0, 0]); B.ws.terminate(); await until(() => !room.seats[1].connected);
    ok(room.seats[1].departedProgress === 0, "RJ: first absence stamped at 0");
    const B2 = await client(); send(B2, { t: "rejoin", code: room.code, token: B.token }); await until(() => B2.joined === 1);
    ok(B2.joined === 1 && room.seats[1].connected && room.seats[1].departedProgress == null && room.seats[1].dcAt == null, "RJ: rejoin in time restores the seat and WIPES the stamp");
    stage(room, [180, 100]); B2.ws.terminate(); await until(() => !room.seats[1].connected);
    ok(room.seats[1].departedProgress === 0.9, "RJ: second absence is stamped at ITS OWN moment (0.9), not the first (0)", String(room.seats[1].departedProgress));
    await until(() => room.seats[1].departed === true, GRACE + 2500);
    room.state.players[0].total = 199; ok(await playOut(room, A), "RJ: natural finish");
    await settle(key, 2); const recd = rowsFor(key);
    ok(recd.length === 2 && room.summary.recording.results[1] === "loss", "RJ: second permanent absence at 90% => forced loss recorded (not skipped by a leaked first stamp)", JSON.stringify(room.summary.recording));
    S.destroyRoom(room); }

  // ---- tie at the finishers' minimum with a departed seat (3 humans): recording entry point with tied totals
  console.log("--- T: finisher tie + departed seat");
  { const R = await startRoom(3); const [A, B, C] = R.cs; const room = R.room; const key = room.matchKey;
    stage(room, [100, 150, 100]); B.ws.terminate(); await until(() => !room.seats[1].connected);
    await until(() => room.seats[1].departed === true, GRACE + 2500);
    room.recorded = true; S.recordFinishedMatch(room, [100, 190, 100]); await settle(key, 3); const recd = rowsFor(key);
    ok(recd.length === 3, "T: A tie row, C tie row, B forced-loss row (progress 0.75)", "rows=" + recd.length);
    ok(recd.filter((r) => r.result === "tie").length === 2 && recd.every((r) => r.winner_name == null), "T: tie recorded with null winner_name", JSON.stringify(recd.map((r) => r.result + ":" + r.winner_name)));
    S.recordFinishedMatch(room, [100, 190, 100]); await wait(300); ok(rowsFor(key).length === 3, "T: second call is idempotent at the ledger (no extra rows)");
    ok(rowsFor(key).length === 3, "T: ledger still holds exactly 3 rows after a duplicate trigger");
    S.destroyRoom(room); }

  console.log("\ntest-v157-lifecycle: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("CRASH " + (e && e.stack || e)); process.exit(2); });
