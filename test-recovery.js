"use strict";
// Test: online seat recovery (external QA defect, 2026-12-02 — a guest who
// refreshed or closed their tab lost the match; re-entry was refused).
//
// Covered:
//  1. Guest disconnects during the OPPONENT's turn -> token rejoin restores
//     the same seat, a hand consistent with the host's authoritative view,
//     and identical scores in both views. The match continues afterwards.
//  2. Guest disconnects during their OWN turn in a no-turn-limit room
//     (turnTime 0): the seat is auto-played while away (no stall), then a
//     token rejoin restores the seat mid-match.
//  3. Repeated disconnect/reconnect cycles for the same seat.
//  4. Four seats (2 guests + 2 bots): guest hard-closes and reopens.
//  5. HOST disconnects mid-match: the room lives on for the guest and the
//     host's token rejoin restores seat 0.
//  6. A plain join (no token) to a started match is still refused, and a
//     rejoin with a wrong token is refused.
//  7. Grace expiry (only when TEST_GRACE_WAIT_MS is set — start the server
//     with a short KHASRANA_GRACE_MS, e.g. 2500, and set
//     TEST_GRACE_WAIT_MS a bit above it): the away seat converts to a bot,
//     its old token stops working, and the match keeps moving.
//
// Run: node test-recovery.js            (against ws://localhost:8080)
//      KHASRANA_GRACE_MS=2500 node server.js  +  TEST_GRACE_WAIT_MS=5000 node test-recovery.js
const WebSocket = require("ws");
const URL = process.env.TEST_URL || "ws://localhost:8080";
const GRACE_WAIT = parseInt(process.env.TEST_GRACE_WAIT_MS || "0", 10);
let failures = 0;
const ok = (c, l) => { console.log((c ? "PASS" : "FAIL") + "  " + l); if (!c) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL);
    const c = { name, ws, seat: -1, token: null, code: null, state: null, lobby: null, errors: [], drive: false, tried: new Set(), sig: "" };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.token = m.token; c.code = m.code; }
      if (m.t === "error") { c.errors.push(m); c.tried && c.state && setTimeout(() => drive(c), 10); }
      if (m.t === "lobby") c.lobby = m;
      if (m.t === "state") { c.state = m; drive(c); }
    });
    ws.on("open", () => resolve(c));
  });
}
const send = (c, o) => { try { c.ws.send(JSON.stringify(o)); } catch { } };

// Play a legal card whenever it is our turn (forced card first), like a
// cooperative human. Retries the next card if one is rejected.
function drive(c) {
  if (!c.drive) return;
  const s = c.state;
  if (!s || s.phase !== "playing" || s.turn !== s.yourSeat) return;
  const hand = s.yourHand || [];
  if (!hand.length) return;
  const sig = s.round + ":" + hand.map((x) => x.id).join(",");
  if (c.sig !== sig) { c.sig = sig; c.tried = new Set(); }
  let cardId;
  if (s.forced && s.forced.length) cardId = s.forced[0];
  else {
    const ordered = hand.filter((x) => !(x.rank === "J" || (x.rank === "7" && x.suit === 2)))
      .concat(hand.filter((x) => x.rank === "J" || (x.rank === "7" && x.suit === 2)));
    const next = ordered.find((x) => !c.tried.has(x.id));
    if (!next) return;
    cardId = next.id;
  }
  c.tried.add(cardId);
  setTimeout(() => send(c, { t: "play", cardId }), 30);
}

async function until(fn, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (fn()) return true; await wait(150); }
  console.log("  (timed out waiting: " + label + ")");
  return false;
}

// Cross-view consistency: the rejoined client's state must agree with the
// other client's authoritative view on seat, hand size, floor and scores.
function consistent(rejoined, other, seat, label) {
  const a = rejoined.state, b = other.state;
  ok(!!a && a.yourSeat === seat, label + ": rejoined at seat " + seat);
  ok(!!a && !!b && a.players[seat].handCount === a.yourHand.length, label + ": own hand size matches own player row");
  ok(!!a && !!b && b.players[seat].handCount === a.yourHand.length, label + ": hand size matches the other view (" + (b && b.players[seat].handCount) + " vs " + (a && a.yourHand.length) + ")");
  ok(!!a && !!b && JSON.stringify(a.floor.map((c) => c.id)) === JSON.stringify(b.floor.map((c) => c.id)), label + ": floor identical in both views");
  ok(!!a && !!b && a.players.every((p, i) => p.total === b.players[i].total && p.basraPts === b.players[i].basraPts), label + ": scores identical in both views");
  ok(!!a && a.players.every((p) => !("hand" in p)), label + ": no other player's hand leaks into the state");
}

async function makeRoom(size, turnTime) {
  const A = await client("host");
  const B = await client("guest");
  send(A, { t: "create", name: "host", size, turnTime });
  await wait(250);
  send(B, { t: "join", code: A.code, name: "guest" });
  await wait(250);
  return { A, B, code: A.code };
}

async function test1_rejoinDuringOpponentTurn() {
  console.log("--- 1: disconnect during opponent's turn, rejoin restores ---");
  const { A, B } = await makeRoom(2, 30);
  A.drive = B.drive = true;
  send(A, { t: "start" });
  await until(() => A.state && A.state.phase === "playing", 5000, "match start");
  // wait until it is A's turn (so B is away during the opponent's turn)
  await until(() => A.state.turn === 0, 15000, "A's turn");
  A.drive = false; // hold the turn open while B is away
  const token = B.token, code = B.code;
  B.drive = false; B.ws.close();
  await wait(500);
  ok(A.state.seats[1].connected === false, "1: host sees the guest disconnected");
  const B2 = await client("guest");
  send(B2, { t: "rejoin", code, token });
  await wait(600);
  consistent(B2, A, 1, "1");
  // match continues: with both driving again, the game state must evolve
  const snap1 = JSON.stringify([A.state.round, A.state.deckCount, A.state.players.map((p) => p.capCount), A.state.players.map((p) => p.handCount)]);
  A.drive = B2.drive = true;
  drive(A); drive(B2); // nudge: the drivers fire on new states, and the table is waiting on A right now
  const progressed = await until(() => {
    const s = A.state; if (!s || !s.players) return false;
    return JSON.stringify([s.round, s.deckCount, s.players.map((p) => p.capCount), s.players.map((p) => p.handCount)]) !== snap1;
  }, 10000, "play continues after rejoin");
  ok(progressed, "1: play continued after rejoin");
  A.ws.close(); B2.ws.close(); await wait(200);
}

async function test2_rejoinDuringOwnTurnNoLimit() {
  console.log("--- 2: disconnect during OWN turn, turnTime=0 — auto-played, then restored ---");
  const { A, B } = await makeRoom(2, 0);
  A.drive = true; B.drive = false; // B never plays its own turns in this test
  send(A, { t: "start" });
  await until(() => A.state && A.state.phase === "playing", 5000, "match start");
  await until(() => A.state.turn === 1 && A.state.players[1].handCount > 0, 20000, "B's turn, holding cards");
  const token = B.token, code = B.code;
  const handBefore = A.state.players[1].handCount;
  B.ws.terminate(); // gone, mid-turn, no turn clock in this room
  // While B has no socket at all, B's seat must still shed a card: only the
  // server's auto-play can do that. (Or the round/match moves on entirely.)
  const moved = await until(() => {
    const s = A.state; if (!s || !s.players) return false;
    return s.players[1].handCount < handBefore || s.phase !== "playing";
  }, 10000, "auto-play of the away seat");
  ok(moved, "2: away seat was auto-played — match did not stall with turnTime=0");
  const B2 = await client("guest");
  send(B2, { t: "rejoin", code, token });
  await wait(600);
  consistent(B2, A, 1, "2");
  A.ws.close(); B2.ws.close(); await wait(200);
}

async function test3_repeatedCycles() {
  console.log("--- 3: repeated disconnect/reconnect cycles ---");
  const { A, B } = await makeRoom(2, 30);
  A.drive = B.drive = true;
  send(A, { t: "start" });
  await until(() => A.state && A.state.phase === "playing", 5000, "match start");
  let cur = B;
  for (let i = 1; i <= 3; i++) {
    const token = cur.token, code = cur.code;
    cur.drive = false; cur.ws.close();
    await wait(350);
    const nxt = await client("guest");
    send(nxt, { t: "rejoin", code, token });
    await wait(450);
    ok(nxt.seat === 1 && nxt.state && nxt.state.yourSeat === 1, "3: cycle " + i + " restored seat 1");
    nxt.drive = true;
    cur = nxt;
  }
  consistent(cur, A, 1, "3");
  A.ws.close(); cur.ws.close(); await wait(200);
}

async function test4_fourSeatReopen() {
  console.log("--- 4: four seats (2 guests + 2 bots), guest closes and reopens ---");
  const { A, B } = await makeRoom(4, 30);
  A.drive = B.drive = true;
  send(A, { t: "start", bots: true });
  await until(() => A.state && A.state.phase === "playing" && A.state.players.length === 4, 6000, "4-seat match start");
  const token = B.token, code = B.code, seat = B.seat;
  B.drive = false; B.ws.terminate();
  await wait(600);
  const B2 = await client("guest");
  send(B2, { t: "rejoin", code, token });
  await wait(600);
  consistent(B2, A, seat, "4");
  A.ws.close(); B2.ws.close(); await wait(200);
}

async function test5_hostDisconnect() {
  console.log("--- 5: host disconnects mid-match — room lives, host restored ---");
  const { A, B } = await makeRoom(2, 30);
  A.drive = B.drive = true;
  send(A, { t: "start" });
  await until(() => A.state && A.state.phase === "playing", 5000, "match start");
  const token = A.token, code = A.code;
  A.drive = false; A.ws.close();
  await wait(500);
  ok(B.state && B.state.seats[0].connected === false, "5: guest sees host disconnected, room still alive");
  // the match keeps moving for the guest (host seat auto-plays on its turns)
  const snap = JSON.stringify(B.state.floor.map((c) => c.id)) + "|" + B.state.turn + "|" + B.state.players.map((p) => p.capCount).join(",");
  const moved = await until(() => {
    const s = B.state; if (!s) return false;
    return (JSON.stringify(s.floor.map((c) => c.id)) + "|" + s.turn + "|" + s.players.map((p) => p.capCount).join(",")) !== snap;
  }, 10000, "match moves while host away");
  ok(moved, "5: match kept moving while the host was away");
  const A2 = await client("host");
  send(A2, { t: "rejoin", code, token });
  await wait(600);
  consistent(A2, B, 0, "5");
  A2.ws.close(); B.ws.close(); await wait(200);
}

async function test6_refusals() {
  console.log("--- 6: no-token join and wrong-token rejoin are refused ---");
  const { A, B } = await makeRoom(2, 30);
  A.drive = B.drive = true;
  send(A, { t: "start" });
  await until(() => A.state && A.state.phase === "playing", 5000, "match start");
  const C = await client("stranger");
  send(C, { t: "join", code: A.code, name: "stranger" });
  await wait(350);
  ok(C.seat === -1 && C.errors.some((e) => e.code === "started"), "6: plain join to a started match refused (started)");
  const D = await client("stranger2");
  send(D, { t: "rejoin", code: A.code, token: "deadbeefdeadbeefdeadbeefdeadbeef12" });
  await wait(350);
  ok(D.seat === -1 && D.errors.some((e) => e.code === "no-seat"), "6: rejoin with a wrong token refused (no-seat)");
  A.ws.close(); B.ws.close(); C.ws.close(); D.ws.close(); await wait(200);
}

async function test7_graceExpiry() {
  if (!GRACE_WAIT) { console.log("--- 7: grace expiry SKIPPED (set TEST_GRACE_WAIT_MS and start the server with a short KHASRANA_GRACE_MS) ---"); return; }
  console.log("--- 7: grace expiry converts the seat to a bot ---");
  const { A, B } = await makeRoom(2, 0);
  A.drive = B.drive = true;
  send(A, { t: "start" });
  await until(() => A.state && A.state.phase === "playing", 5000, "match start");
  const token = B.token, code = B.code;
  B.drive = false; B.ws.terminate();
  await wait(GRACE_WAIT + 1500);
  ok(A.state && A.state.players[1].bot === true, "7: away seat converted to a bot after the grace period");
  const B2 = await client("guest");
  send(B2, { t: "rejoin", code, token });
  await wait(400);
  ok(B2.seat === -1 && B2.errors.some((e) => e.code === "no-seat"), "7: the old token no longer rejoins after conversion (no-seat)");
  // and the match is still alive and moving with the bot in B's seat
  const snap = A.state.turn + "|" + A.state.players.map((p) => p.capCount).join(",");
  const moved = await until(() => {
    const s = A.state; if (!s) return false;
    return (s.turn + "|" + s.players.map((p) => p.capCount).join(",")) !== snap || s.phase !== "playing";
  }, 10000, "match moves with converted bot");
  ok(moved, "7: match kept moving after conversion");
  A.ws.close(); B2.ws.close(); await wait(200);
}

(async () => {
  await test1_rejoinDuringOpponentTurn();
  await test2_rejoinDuringOwnTurnNoLimit();
  await test3_repeatedCycles();
  await test4_fourSeatReopen();
  await test5_hostDisconnect();
  await test6_refusals();
  await test7_graceExpiry();
  console.log(failures === 0 ? "\nALL RECOVERY TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
})();
setTimeout(() => { console.log("TIMEOUT — recovery test did not finish"); process.exit(2); }, 240000);
