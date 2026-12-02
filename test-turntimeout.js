"use strict";
// Test: server-side turn enforcement (playtest freeze, 2026-12-02).
// A room with a very short turn clock (2s). One client NEVER plays:
// the server must auto-play for it (medium bot) every single time and
// the match must keep moving. Also covered: a REJECTED play must not
// disarm the clock, malformed frames must not kill the server, and the
// bot's auto-play choice must respect the forced-Basra lock.
const WebSocket = require("ws");
const engine = require("./engine");
const bot = require("./bot");
const URL = process.env.TEST_URL || "ws://localhost:8080";
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- unit check: chooseCard honours the forced-Basra lock ----
(function forcedLockUnit() {
  const D = engine.makeDeck();
  const byId = (id) => D[id];
  const mkState = (floor, hand) => ({
    over: false, komiTrap: false, floor, deck: [], seen: {}, lastCapturer: -1, round: 1, turn: 0,
    players: [
      { name: "x", hand, cap: [], basra: 0, basraPts: 0, total: 0 },
      { name: "y", hand: [], cap: [], basra: 0, basraPts: 0, total: 0 },
    ],
  });
  // Floor 3+4 is Basra-able by a 7; hand holds the plain 7 (id 6) among others.
  const s1 = mkState([byId(2), byId(16)], [byId(6), byId(12), byId(27)]);
  const forced1 = engine.forcedCards(s1.players[0].hand, s1.floor).map((c) => c.id);
  ok(forced1.includes(6), "unit: plain 7 is a forced card on a 3+4 floor");
  ok(bot.chooseCard(s1, 0, "medium") === 6, "unit: medium auto-play picks the forced card (plain 7)");
  // Same floor, hand holds the Komi (7 of diamonds, id 32) instead.
  const s2 = mkState([byId(2), byId(16)], [byId(32), byId(12), byId(27)]);
  ok(engine.forcedCards(s2.players[0].hand, s2.floor).map((c) => c.id).includes(32), "unit: Komi is a forced card on a Basra-able floor");
  ok(bot.chooseCard(s2, 0, "medium") === 32, "unit: medium auto-play picks the forced Komi");
})();

function client(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL);
    const c = { name, ws, seat: -1, code: null, lobby: null, state: null, errors: [] };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.code = m.code; }
      if (m.t === "lobby") c.lobby = m;
      if (m.t === "state") c.state = m;
      if (m.t === "error") c.errors.push(m);
    });
    ws.on("open", () => resolve(c));
  });
}

// Build just enough state for bot.chooseCard from a personalized payload.
function pseudoState(state, seat) {
  return {
    over: false, komiTrap: !!state.komiTrap, floor: state.floor,
    deck: new Array(state.deckCount), seen: {}, lastCapturer: -1,
    players: state.players.map((p, i) => ({
      name: p.name,
      hand: i === seat ? state.yourHand : new Array(p.handCount).fill({ id: -1 }),
      cap: new Array(p.capCount), basra: p.basra, basraPts: p.basraPts, total: p.total,
    })),
  };
}

async function main() {
  const A = await client("نشيط"); // host, plays its turns
  A.ws.send(JSON.stringify({ t: "create", name: "نشيط", size: 2, turnTime: 2 }));
  await wait(300);
  ok(A.lobby && A.lobby.turnTime === 2, "lobby carries the short turn time (2s)");

  const B = await client("ساكت"); // never sends a single play
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "ساكت" }));
  await wait(300);
  A.ws.send(JSON.stringify({ t: "start" }));
  await wait(500);
  ok(A.state && A.state.phase === "playing", "match started");
  ok(typeof A.state.turnEndsIn === "number" && A.state.turnEndsIn > 0 && A.state.turnEndsIn <= 2000, "state carries the 2s countdown (" + (A.state && A.state.turnEndsIn) + "ms)");

  // --- Phase 1: a REJECTED play must not disarm the clock ---
  ok(A.state.turn === A.seat, "host starts round 1");
  A.ws.send(JSON.stringify({ t: "play", cardId: 9999 }));
  await wait(400);
  ok(A.errors.some((e) => e.code === "no-card"), "illegal play was rejected (no-card)");
  let t0 = Date.now(), advanced = false;
  while (Date.now() - t0 < 8000) {
    await wait(200);
    if (A.state && A.state.turn === B.seat) { advanced = true; break; }
  }
  ok(advanced, "after the rejection + idle, the clock still auto-played for the host");

  // --- Phase 2: malformed frames must not kill the server or the match ---
  B.ws.send("null");
  B.ws.send("5");
  B.ws.send("not json{{{");
  await wait(500);
  const probe = await client("probe");
  const gotRooms = await new Promise((resolve) => {
    const to = setTimeout(() => resolve(false), 2000);
    probe.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "rooms") { clearTimeout(to); resolve(true); }
    });
    probe.ws.send(JSON.stringify({ t: "list" }));
  });
  ok(gotRooms, "server still answers after malformed frames");
  probe.ws.close();

  // --- Phase 3: the idle client is auto-played, the match keeps moving ---
  let autoPlaysForB = 0, advances = 0, lastTurn = A.state ? A.state.turn : -1, lastKey = "";
  const playedKeys = new Set();
  t0 = Date.now();
  while (Date.now() - t0 < 45000) {
    await wait(150);
    const s = A.state;
    if (!s) continue;
    if (s.phase === "roundOver") { A.ws.send(JSON.stringify({ t: "nextRound" })); await wait(300); continue; }
    if (s.phase !== "playing") break;
    if (s.turn !== lastTurn) {
      advances++;
      if (lastTurn === B.seat) autoPlaysForB++; // B never sends: leaving B's turn = server auto-play
      lastTurn = s.turn;
    }
    if (s.turn === A.seat && s.yourHand && s.yourHand.length) {
      const key = [s.round, s.turn, s.yourHand.map((c) => c.id).join("."), s.floor.map((c) => c.id).join("."), s.players.map((p) => p.capCount).join(".")].join("|");
      if (key !== lastKey && !playedKeys.has(key)) {
        playedKeys.add(key); lastKey = key;
        const cardId = bot.chooseCard(pseudoState(s, A.seat), A.seat, "medium");
        if (cardId !== null && cardId !== undefined) A.ws.send(JSON.stringify({ t: "play", cardId }));
      }
    }
    if (autoPlaysForB >= 2 && advances >= 6) break;
  }
  ok(autoPlaysForB >= 2, "idle client was auto-played at least twice (got " + autoPlaysForB + ")");
  ok(advances >= 6, "the match kept moving (" + advances + " turn advances)");
  ok(A.state && (A.state.phase === "playing" || A.state.phase === "roundOver"), "match is alive at the end (phase=" + (A.state && A.state.phase) + ")");

  A.ws.close(); B.ws.close();
  console.log(failures === 0 ? "\nALL TURN-TIMEOUT TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 90000);
main();
