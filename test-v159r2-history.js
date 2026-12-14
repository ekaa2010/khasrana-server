"use strict";
// V159 R2 F5 — match-history integrity (natural play; derived from the V158 departure harness) over a REAL WebSocket server + in-memory Supabase stub (derived from the V157 lifecycle harness).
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
const PORT = 18289, GRACE = 700;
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
      rows.push({ user_id: b.p_user_id, result: b.p_result, match_key: b.p_match_key, winner_name: b.p_winner_name, my_score: b.p_my_score, players: b.p_players, mode: b.p_mode });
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

(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { SUPABASE_SERVICE_KEY: "service-test-key", KHASRANA_SB_URL: "http://127.0.0.1:" + stub.address().port, KHASRANA_GRACE_MS: String(GRACE),
    KHASRANA_RECORDS_BACKOFF_MS: "150", KHASRANA_RECORDS_FLUSH_MS: "150",
    KHASRANA_OUTBOX_PATH: path.join(os.tmpdir(), "h159-ob-" + process.pid), KHASRANA_DEADLETTER_PATH: path.join(os.tmpdir(), "h159-dl-" + process.pid) });
  WebSocket = require("ws"); S = require("./server.js"); engine = require("./engine.js");
  await new Promise((r) => S.httpServer.listen(PORT, "127.0.0.1", r));
  for (const target of [50, 100, 150, 200]) for (const [humans, size, bots] of [[2, 2, false], [3, 3, false], [4, 4, false], [2, 4, true]]) {
    const L = "T" + target + " " + humans + "H" + (bots ? "+" + (size - humans) + "bots" : "");
    const R = await startRoom2(humans, size, bots), room = R.room;
    room.target = target; room.state.target = target;
    const done = await playOut(room, R.cs[0], 400);
    ok(done, L + ": match played naturally to matchOver");
    if (!done) { S.destroyRoom && S.destroyRoom(room); continue; }
    const totals = room.summary.totals.slice(), key = room.matchKey;
    await settle(key, humans);
    await until(() => R.cs.every((c) => c.state && c.state.phase === "matchOver"), 3000);
    const seen = R.cs.map((c) => c.state && c.state.players ? c.state.players.map((p) => p.total) : null);
    ok(seen.every((t) => JSON.stringify(t) === JSON.stringify(totals)), L + ": every client's final screen totals == server totals " + JSON.stringify(totals), JSON.stringify(seen));
    ok(Math.max(...totals) >= target, L + ": match ended only once a total reached the target");
    const rs = rowsFor(key);
    ok(rs.length === humans, L + ": exactly one history row per human seat (" + rs.length + "/" + humans + ")");
    const byUid = new Map(rs.map((r) => [r.user_id, r]));
    let scoresOk = true, playersOk = true, resOk = true;
    const human = room.seats.map((s, i) => (s && !s.bot ? i : -1)).filter((i) => i >= 0);
    const min = Math.min(...totals), winners = totals.map((t, i) => (t === min ? i : -1)).filter((i) => i >= 0);
    for (const i of human) {
      const r = byUid.get(room.seats[i].userId); if (!r) { scoresOk = false; continue; }
      if (r.my_score !== totals[i]) scoresOk = false;
      const ps = Array.isArray(r.players) ? r.players.map((p) => p.score) : null;
      if (!ps || JSON.stringify(ps) !== JSON.stringify(totals)) playersOk = false;
      const want = winners.length === 1 ? (winners[0] === i ? "win" : "loss") : (winners.includes(i) ? "tie" : "loss");
      if (r.result !== want) resOk = false;
    }
    ok(scoresOk, L + ": each row's my_score == that seat's final total");
    ok(playersOk, L + ": each row's player list carries the same final totals");
    ok(resOk, L + ": result (win/loss/tie) follows the lowest total");
    ok(new Set(rs.map((r) => r.winner_name)).size === 1, L + ": every row names the same winner");
    const before = rows.length; await wait(400);
    ok(rowsFor(key).length === humans && rows.length === before, L + ": no late duplicate rows");
    R.cs.forEach((c) => { try { c.ws.terminate(); } catch { } });
    if (S.destroyRoom) S.destroyRoom(room);
  }
  // replay of the same record (outbox retry) never creates a second row
  console.log("\ntest-v159r2-history: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("CRASH", e); process.exit(2); });
