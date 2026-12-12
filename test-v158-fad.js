"use strict";
// V158 F-AD — all-humans-departed matches must finish naturally.
// Finding (pre-existing, measured in the R2 pack): the server advances rounds
// only on a client `nextRound`. When every human has left and the round does
// not end the match, bots finish the round and the room parks at roundOver
// until the idle sweep destroys it — no record is written, so a >=75%
// departure's forced loss is lost with it.
// This suite proves the fix: once every seat is PERMANENTLY bot-controlled
// (every reclaim grace fully expired — never before) and no human is
// connected, the server takes the same round transition a client would,
// through the existing applyPlay -> matchOver -> recordFinishedMatch path.
// NO client nextRound is ever sent in the all-depart scenarios, and NO total
// is ever lifted to the target to force an ending: departure stamps are
// staged on the board (the acceptance harness's one fixture liberty, as in
// test-v158-departure.js) and the match then plays out on real engine
// scoring over as many rounds as it takes.
// On the pre-fix server this suite FAILS (rooms park at roundOver).
// Env: FAD_ONLY=core runs only the two core scenarios (fast fail-proof).
const http = require("http"), os = require("os"), path = require("path");
const { execFileSync } = require("child_process");
const PORT = 18299, GRACE = 700, ADV = 120;
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) { pass++; console.log("  PASS " + l); } else { fail++; console.log("  FAIL " + l + (x ? " — " + x : "")); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await wait(15); } return false; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const EXP = Math.floor(Date.now() / 1000) + 3600;
const tk = (n) => b64({ alg: "HS256" }) + "." + b64({ sub: "uid-" + n, exp: EXP }) + ".sig" + "x".repeat(16);
const uidOf = (t) => { try { return JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).sub; } catch { return null; } };
// ---- stub Supabase: auth + record_match RPC (same shape as the departure suite) ----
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
let WebSocket, S;
const st = (u) => stats.get(u) || { played: 0, wins: 0, losses: 0, ties: 0 };
function client() {
  return new Promise((resolve) => {
    const ws = new WebSocket("ws://127.0.0.1:" + PORT); const c = { ws, seat: -1, token: null, code: null, state: null, lobby: null, errors: [], joined: 0 };
    ws.on("message", (raw) => { let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.t === "joined") { c.seat = m.seat; c.token = m.token; c.code = m.code; c.joined++; }
      if (m.t === "error") c.errors.push(m); if (m.t === "state") c.state = m; if (m.t === "lobby") c.lobby = m; });
    ws.on("error", () => { }); ws.on("open", () => resolve(c));
  });
}
const send = (c, o) => c.ws.send(JSON.stringify(o));
let scn = 0;
async function startRoom2(n, size, bots) {
  const cs = []; const base = ++scn * 100;
  const A = await client(); send(A, { t: "create", name: "H" + base, size, authToken: tk(base + 1), turnTime: 0 }); await until(() => A.code); cs.push(A);
  for (let i = 1; i < n; i++) { const B = await client(); send(B, { t: "join", code: A.code, name: "H" + (base + i + 1), authToken: tk(base + i + 1) }); await until(() => B.code); cs.push(B); }
  await until(() => A.lobby && A.lobby.seats && A.lobby.seats.filter((s) => s.uid || s.name).length >= n);
  await until(() => S._internals.rooms.get(A.code).seats.filter((s) => s.name).every((s) => s.userId));
  send(A, { t: "start", bots: !!bots }); await until(() => S._internals.rooms.get(A.code).phase === "playing");
  const room = S._internals.rooms.get(A.code);
  return { cs, room, uid: (i) => "uid-" + (base + i + 1) };
}
// Drive turns with legal fallback cards (the pack harness method). NEVER
// sends nextRound: at roundOver it only waits for the server to advance.
// Returns {done, rounds, transitions} — transitions counts roundOver->playing.
async function driveOut(room, timeoutMs = parseInt(process.env.FAD_DRIVE_MS || "90000", 10)) {
  let rounds = 1, transitions = 0, guard = 0; const t0 = Date.now();
  while (room.phase !== "matchOver" && Date.now() - t0 < timeoutMs && guard++ < 60000) {
    if (room.phase === "roundOver") {
      const r = room.state.round;
      const flipped = await until(() => room.phase !== "roundOver" || room.state.round !== r, ADV * 40);
      if (!flipped) return { done: false, rounds, transitions };
      if (room.phase === "playing") { transitions++; rounds++; }
      continue;
    }
    if (room.phase !== "playing" || !room.state) { await wait(5); continue; }
    const id = S.fallbackCardId(room.state, room.state.turn);
    if (id == null) { await wait(5); continue; }
    const r = S.applyPlay(room, room.state.turn, id, null); if (!r.ok) await wait(2);
    if (guard % 40 === 0) await wait(1);
  }
  return { done: room.phase === "matchOver", rounds, transitions };
}
const rowsFor = (k) => rows.filter((r) => r.match_key === k);
async function settle(k, n) { const t = Date.now(); while (Date.now() - t < 3000) { if (rowsFor(k).length >= n) { await wait(150); return; } await wait(30); } await wait(150); }
const pctOf = (target, pct) => Math.round(target * pct / 100);

async function allDepart(o) {
  const label = o.label;
  const R = await startRoom2(o.n, o.size || o.n, o.bots); const room = R.room, cs = R.cs, key = room.matchKey;
  room.target = o.target; room.state.target = o.target;
  if (o.pct != null) { // stamp basis only: the leader sits at pct% — never at/above the target
    room.state.players.forEach((p, i) => { p.total = Math.max(0, pctOf(o.target, o.pct) - (i === 0 ? 0 : 5 * i)); });
  }
  const stamps = [];
  for (let i = 0; i < cs.length; i++) { if (o.modes && o.modes[i] === "leave") send(cs[i], { t: "leave" }); else cs[i].ws.terminate(); }
  await until(() => room.seats.every((s, i) => i >= cs.length || !s.connected));
  await until(() => room.seats.every((s, i) => i >= cs.length || s.departed === true), GRACE + 4000);
  ok(room.seats.every((s, i) => i >= cs.length || (s.departed === true && s.bot === true)), label + ": every human seat converted after its FULL grace");
  cs.forEach((c, i) => stamps.push(room.seats[i].departedProgress));
  const res = await driveOut(room, o.timeoutMs);
  ok(res.done, label + ": all-bot match reached matchOver with NO client nextRound", "phase=" + room.phase);
  if (o.minRounds) ok(res.rounds >= o.minRounds, label + ": match needed " + res.rounds + " rounds (>= " + o.minRounds + ") — natural multi-round completion", "rounds=" + res.rounds);
  const humanUids = cs.map((_, i) => R.uid(i));
  const expectRows = stamps.filter((p) => p != null && p >= 0.75).length;
  await settle(key, expectRows);
  const recd = rowsFor(key);
  ok(recd.length === expectRows && recd.every((r) => r.result === "loss"), label + ": rows = " + expectRows + " (one forced loss per >=75% departed seat, none below)", JSON.stringify(recd.map((r) => [r.user_id, r.result])));
  ok(humanUids.every((u) => recd.filter((r) => r.user_id === u).length === (stamps[humanUids.indexOf(u)] >= 0.75 ? 1 : 0)), label + ": per-seat record-once against its own stamp");
  ok(humanUids.every((u) => st(u).played === recd.filter((r) => r.user_id === u).length && st(u).wins === 0), label + ": ranked increments match the rows exactly (no extra increments, no fabricated win)");
  ok(calls.filter((c) => c.p_match_key === key).length === recd.length, label + ": RPC calls == rows (no duplicate sends)");
  ok(room.rematch == null && room.phase === "matchOver", label + ": no automatic rematch");
  ok(room.autoAdvanceTimer == null, label + ": no auto-advance timer left armed at matchOver");
  return { R, room, key };
}

(async () => {
  // the production grace default is untouched: 180 s exactly
  const out = execFileSync(process.execPath, ["-e", "const S=require('./server.js'); require('fs').writeSync(1, String(S.GRACE_MS)); process.exit(0);"], { cwd: __dirname, env: { PATH: process.env.PATH } }).toString();
  ok(out.trim().endsWith("180000"), "GRACE default is exactly 180000 ms (180 s)", JSON.stringify(out));

  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { SUPABASE_SERVICE_KEY: "service-test-key", KHASRANA_SB_URL: "http://127.0.0.1:" + stub.address().port, KHASRANA_GRACE_MS: String(GRACE), KHASRANA_AUTO_ADVANCE_MS: String(ADV),
    KHASRANA_RECORDS_BACKOFF_MS: "150", KHASRANA_RECORDS_FLUSH_MS: "150",
    KHASRANA_OUTBOX_PATH: path.join(os.tmpdir(), "fad-ob-" + process.pid), KHASRANA_DEADLETTER_PATH: path.join(os.tmpdir(), "fad-dl-" + process.pid) });
  WebSocket = require("ws"); S = require("./server.js");
  await new Promise((r) => S.httpServer.listen(PORT, "127.0.0.1", r));

  const core = process.env.FAD_ONLY === "core";
  console.log("--- F-AD core: multi-round natural completion, nobody at the table");
  // from a clean board at target 200 — no staged totals at all; stamps are 0%
  await allDepart({ label: "CORE T200 clean board 2P", n: 2, target: 200, pct: null, minRounds: 2, modes: ["close", "leave"] });
  // the exact F-AD repro: stamps >= 75% used to lose their forced loss forever
  const main1 = await allDepart({ label: "CORE T100 75% 2P", n: 2, target: 100, pct: 75, modes: ["close", "close"] });

  if (!core) {
    console.log("--- F-AD matrix: targets x boundaries (all-depart, no nextRound)");
    for (const [target, pct] of [[50, 90], [100, 74], [100, 76], [100, 90], [150, 75], [150, 90], [200, 74], [200, 90]])
      await allDepart({ label: "M T" + target + " " + pct + "% 2P", n: 2, target, pct, modes: ["leave", "close"] });
    console.log("--- F-AD player counts");
    await allDepart({ label: "P3 T100 76% 3 humans", n: 3, target: 100, pct: 76, modes: ["close", "leave", "close"] });
    await allDepart({ label: "P4 T100 75% 2 humans + 2 bots", n: 2, size: 4, bots: true, target: 100, pct: 75, modes: ["close", "leave"] });
    await allDepart({ label: "P4 T100 74% 4 humans", n: 4, target: 100, pct: 74, modes: ["close", "close", "leave", "close"] });

    console.log("--- F-AD record-once / timer hygiene on the CORE T100 75% room");
    { const { room, key } = main1; const before = rowsFor(key).length, beforeStats = JSON.stringify([...stats.entries()]);
      S.recordFinishedMatch(room, room.summary.totals); await wait(300);
      ok(rowsFor(key).length === before && JSON.stringify([...stats.entries()]) === beforeStats, "HYG: replayed recordFinishedMatch adds nothing");
      await wait(ADV * 6);
      ok(room.phase === "matchOver" && rowsFor(key).length === before, "HYG: nothing fires after matchOver (no stray timer, no second record)");
      S.destroyRoom(room);
      ok(S._internals.rooms.get(room.code) !== room, "HYG: room removed from the live map on destroy");
      await wait(ADV * 4); ok(S._internals.rooms.get(room.code) !== room, "HYG: no timer resurrects a destroyed room"); }

    console.log("--- F-AD reclaim inside grace: no auto-advance while a seat is reserved or a human is present");
    { const R = await startRoom2(2, 2, false); const room = R.room, key = room.matchKey;
      room.target = 100; room.state.target = 100;
      R.cs[0].ws.terminate(); R.cs[1].ws.terminate();
      await until(() => !room.seats[0].connected && !room.seats[1].connected);
      // drive the round out while both seats are merely DISCONNECTED (grace running)
      let g = 0; while (room.phase === "playing" && g++ < 8000) { const id = S.fallbackCardId(room.state, room.state.turn); if (id == null) break; S.applyPlay(room, room.state.turn, id, null); }
      ok(room.phase === "roundOver" || room.phase === "matchOver", "RC: round ended while both seats were inside grace");
      if (room.phase === "roundOver") {
        await wait(ADV * 2); // past the auto-advance delay: an armed timer would have fired — none may exist during grace
        // seat 0 rejoins inside ITS grace (its timer may still be running if we are fast enough); if its grace already
        // expired in this fast drive, fall back to asserting on the still-reserved seat only.
        const A2 = await client(); send(A2, { t: "rejoin", code: room.code, token: R.cs[0].token }); await until(() => A2.joined === 1, 3000);
        const aBack = room.seats[0].connected && !room.seats[0].bot;
        if (aBack) {
          ok(room.seats[0].departedProgress == null, "RC: rejoin inside grace cleared the departure stamp");
          await until(() => room.seats[1].departed === true, GRACE + 4000);
          await wait(ADV * 6);
          ok(room.phase === "roundOver", "RC: with a human reconnected the room does NOT auto-advance — the human asks", "phase=" + room.phase);
          send(A2, { t: "nextRound", round: room.state.round }); await until(() => room.phase === "playing", 2000);
          ok(room.phase === "playing", "RC: the human's own nextRound advances the round as before");
          // finish naturally with the human driving nextRound each round
          let rounds = 0, guard = 0;
          while (room.phase !== "matchOver" && guard++ < 20000) {
            if (room.phase === "roundOver") { if (++rounds > 60) break; send(A2, { t: "nextRound", round: room.state.round }); await until(() => room.phase !== "roundOver", 1500); continue; }
            const id = S.fallbackCardId(room.state, room.state.turn); if (id == null) { await wait(3); continue; }
            const r = S.applyPlay(room, room.state.turn, id, null); if (!r.ok) await wait(2);
          }
          ok(room.phase === "matchOver", "RC: match finished with the returned human driving");
          await settle(key, 2);
          const aRows = rowsFor(key).filter((r) => r.user_id === R.uid(0));
          const bStamp = room.seats[1].departedProgress, bRows = rowsFor(key).filter((r) => r.user_id === R.uid(1));
          ok(aRows.length === 1 && st(R.uid(0)).played === 1, "RC: returned human recorded exactly once as a finisher");
          ok(bRows.length === (bStamp >= 0.75 ? 1 : 0), "RC: departed seat follows its own stamp (" + bStamp + ")", "bRows=" + bRows.length);
        } else {
          ok(false, "RC: seat 0 rejoin inside grace", "grace expired before the rejoin landed — drive was too slow");
        }
      }
      S.destroyRoom(room); }
  }

  console.log("\ntest-v158-fad: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("CRASH " + (e && e.stack || e)); process.exit(2); });
