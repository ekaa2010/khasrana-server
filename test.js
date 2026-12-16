"use strict";
// Simulated-players test: two bots play a full match over WebSocket,
// plus privacy, error and rejoin checks.
//
// Determinism (gate closure, 2026-12-15): the driver used to play as fast
// as its 40 ms timers allowed, with several plays in flight at once. Two
// bots reacting to every broadcast at that cadence send ~100 messages per
// socket inside the server's 10 s flood-guard window (MSG_RATE_LIMIT,
// server.js — a deliberate production protection); the guard terminates
// the socket, the dead bot never learns the round ended, and because the
// driver advances rounds from the host seat only, the match froze until
// the watchdog. Whether a run tripped the guard depended on the deal and
// on machine load — the classic flake signature. The driver now:
//   * paces every bot to at most one play per 250 ms (<=40 plays/10 s per
//     socket, far under the guard, counting setup and nextRound traffic);
//   * keeps at most ONE play in flight per bot and revalidates it against
//     the latest state at send time (phase, turn, card still in hand), so
//     duplicate state deliveries can no longer mint duplicate plays and
//     not-turn cascades;
//   * runs setup and the rejoin on awaited state conditions instead of
//     fixed wall-clock sleeps, so slow machines change timing, not truth.
// Every original assertion is unchanged, and the 150 s watchdog stands.
const WebSocket = require("ws");
const URL = process.env.TEST_URL || "ws://localhost:8080";
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };

const PLAY_GAP_MS = 250; // per-bot minimum interval between plays

function bot(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL, (process.env.TEST_URL && /^wss:/i.test(process.env.TEST_URL)) ? { agent: new (require("https-proxy-agent").HttpsProxyAgent)(process.env.https_proxy || process.env.HTTPS_PROXY) } : {});
    const b = { name, ws, seat: -1, token: null, code: null, state: null, errors: [], rejections: [], waitFresh: false, fp: null, exhaustions: 0, lastPlayed: null, playTimer: null, nextPlayAt: 0, nextRoundFor: null };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { b.seat = m.seat; b.token = m.token; b.code = m.code; }
      if (m.t === "error") {
        b.errors.push(m);
        b.rejections.push({ code: m.code || "?", cardId: b.lastPlayed, fp: b.fp });
        // (a queued play, if any, revalidates itself at send time)
        if (m.code === "not-turn") {
          if (b.lastPlayed != null && b.tried) b.tried.delete(b.lastPlayed);
          b.waitFresh = true; // stale view: only a fresh state may drive the next play
        } else if (b.state) setTimeout(() => onState(b), 5);
      }
      if (m.t === "state") {
        b.state = m;
        const fp = [m.phase, m.round, m.turn, (m.floor || []).map((c) => c.id).join(","), (m.yourHand || []).map((c) => c.id).join(",")].join("|");
        if (fp !== b.fp) { b.fp = fp; b.waitFresh = false; }
        if (!b.firstState && m.phase === "playing") b.firstState = m;
        onState(b);
      }
      if (m.t === "lobby") b.lobby = m;
    });
    ws.on("open", () => resolve(b));
  });
}

// Poll a state condition until it holds; on deadline, record a named
// failure and end the test instead of hanging to the global watchdog.
async function waitFor(fn, label, deadlineMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < deadlineMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  ok(false, label);
  finish();
  throw new Error("waitFor deadline: " + label);
}

let phase = "setup";
let moves = 0, basras = 0;
function onState(b) {
  const s = b.state;
  if (!s || phase === "done") return;
  // privacy: nobody else's cards may ever appear
  if (s.players) s.players.forEach((p) => { if (p.hand) { ok(false, "privacy leak: players[].hand present"); phase = "done"; } });
  if (s.phase === "playing" && s.turn === s.yourSeat) {
    if (b.waitFresh) return; // a not-turn rejection said our view is stale; wait for fresh state
    if (b.playTimer) return; // one play queued at most — no duplicate plays
    const hand = s.yourHand;
    if (!hand.length) return;
    const sig = s.round + ":" + hand.map((c) => c.id).join(",");
    if (b.sig !== sig) { b.sig = sig; b.tried = new Set(); }
    let cardId;
    if (s.forced && s.forced.length) cardId = s.forced[0];
    else {
      const ordered = hand.filter((c) => !(c.rank === "J" || (c.rank === "7" && c.suit === 2)))
        .concat(hand.filter((c) => c.rank === "J" || (c.rank === "7" && c.suit === 2)));
      const next = ordered.find((c) => !b.tried.has(c.id));
      if (!next) {
        // Every card in hand was rejected under this state. Do not go silent:
        // once, wait for a fresh state and retry with a clean slate (bounded,
        // state-aware). A second exhaustion is a real failure — report the
        // recorded rejections and fail instead of stalling to the watchdog.
        b.exhaustions++;
        if (b.exhaustions >= 2) {
          ok(false, "bot " + b.name + " exhausted all cards twice; rejections: " + JSON.stringify(b.rejections.slice(-8)));
          phase = "done";
          finish();
          return;
        }
        b.waitFresh = true;
        b.tried = new Set();
        return;
      }
      cardId = next.id;
    }
    b.tried.add(cardId);
    b.lastPlayed = cardId;
    const delay = Math.max(40, b.nextPlayAt - Date.now());
    b.playTimer = setTimeout(() => {
      b.playTimer = null;
      // Revalidate against the LATEST state before sending: the world may
      // have moved on while this play was queued (redeal, round end, turn
      // passed). A stale play is dropped, never sent — the fresh state
      // drives the next decision instead.
      const cur = b.state;
      const stillValid = cur && cur.phase === "playing" && cur.turn === cur.yourSeat && !b.waitFresh
        && (cur.yourHand || []).some((c) => c.id === cardId);
      if (!stillValid) { if (cur) onState(b); return; }
      b.nextPlayAt = Date.now() + PLAY_GAP_MS;
      moves++;
      b.ws.send(JSON.stringify({ t: "play", cardId }));
    }, delay);
  }
  if (s.lastEvent && s.lastEvent.isBasra) basras++;
  if (s.phase === "roundOver" && b.seat === 0) {
    if (b.nextRoundFor !== s.round) { // advance once per round, not per broadcast
      b.nextRoundFor = s.round;
      setTimeout(() => b.ws.send(JSON.stringify({ t: "nextRound" })), 20);
    }
  }
  if (s.phase === "matchOver" && phase !== "done") {
    phase = "done";
    const totals = s.players.map((p) => p.total);
    console.log("match over. totals:", totals, "| moves:", moves, "| basra events seen:", basras);
    ok(totals.some((t) => t >= 100), "match ended with someone at 100+");
    ok(s.roundSummary && s.roundSummary.winner === totals.indexOf(Math.min(...totals)), "winner is the lowest total");
    ok(moves > 40, "a real number of moves were played (" + moves + ")");
    finish();
  }
}

let A, B;
async function main() {
  // error path: joining a non-existent room
  const probe = await bot("probe");
  probe.ws.send(JSON.stringify({ t: "join", code: "ZZZZ", name: "probe" }));
  await waitFor(() => probe.errors.length > 0, "probe received an error for a fake room");
  ok(probe.errors.some((e) => e.code === "no-room"), "joining a fake room is rejected");
  probe.ws.close();

  A = await bot("راشد");
  B = await bot("صاحب");
  A.ws.send(JSON.stringify({ t: "create", name: "راشد", size: 2 }));
  await waitFor(() => A.code && A.seat === 0, "room created for host");
  ok(A.code && A.seat === 0, "room created, host seat 0, code " + A.code);
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "صاحب" }));
  await waitFor(() => B.seat === 1, "second player seated");
  ok(B.seat === 1, "second player joined at seat 1");
  await waitFor(() => A.lobby && A.lobby.canStart, "lobby canStart when full");
  ok(A.lobby && A.lobby.canStart, "lobby says canStart when full");

  // non-host cannot start
  B.ws.send(JSON.stringify({ t: "start" }));
  await waitFor(() => B.errors.some((e) => e.code === "not-host"), "non-host start error received");
  ok(B.errors.some((e) => e.code === "not-host"), "non-host start is rejected");

  A.ws.send(JSON.stringify({ t: "start" }));
  await waitFor(() => A.state && A.state.phase === "playing" && A.firstState && B.firstState, "match started and both players dealt");
  ok(A.state && A.state.phase === "playing", "match started");
  ok(A.firstState.yourHand.length === 4 && B.firstState.yourHand.length === 4, "both players dealt 4 cards");
  ok(A.firstState.floor.length === 4, "floor dealt (" + (A.firstState.floor || []).length + ")");
  const aIds = new Set(A.firstState.yourHand.map((c) => c.id));
  ok(B.firstState.yourHand.every((c) => !aIds.has(c.id)), "hands are disjoint — no shared cards");
  phase = "playing";

  // rejoin test mid-game: once the match is genuinely underway (state
  // condition, not a wall-clock guess), B drops and rejoins with its token
  await waitFor(() => moves >= 6, "match underway before rejoin test", 30000);
  const token = B.token, code = B.code;
  B.ws.close();
  await new Promise((r) => setTimeout(r, 300));
  const B2 = await bot("صاحب");
  B2.ws.send(JSON.stringify({ t: "rejoin", code, token }));
  await waitFor(() => B2.seat === 1 && B2.state && B2.state.yourHand, "rejoin restores seat and hand");
  ok(B2.seat === 1 && B2.state && B2.state.yourHand, "rejoin restores seat and hand");
  B = B2; // the driver reads state from whichever socket is live
  B.state = B2.state;
  B2.isRejoined = true;
  // from now on, states arrive on B2; the onState closure uses the bot object passed in — B2 has its own.
}

function finish() {
  console.log(failures === 0 ? "\nALL TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT — match did not finish"); process.exit(2); }, 150000);
main();
