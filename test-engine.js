"use strict";
// Engine regression tests — server v15 (independent audit C1/C2).
//
//  C1: a round that starts with a carried burned Komi used to deal from
//      51 cards with PARTIAL deals: one seat ran out first, the turn
//      landed on its empty hand, and the match froze. The owner's rule
//      stands — the carried floor stays the lone burned Komi as the trap
//      and no floor cards are added; the fix is that deals are
//      all-or-nothing (exactly 4 to each player), so a carried round
//      simply leaves its final 3 cards undealt and ends.
//  C2: a manual «اقترح أكلة» whose picks repeat a floor-card id (or hold
//      a non-integer) counted that card twice. Such picks are now
//      rejected before any state change.
//
// This suite is pure engine: no server, no network.
const engine = require("./engine");

let failures = 0, checks = 0;
const ok = (cond, label) => { checks++; if (!cond) { failures++; console.log("FAIL  " + label); } };

const totalCards = (s) =>
  s.deck.length + s.floor.length +
  s.players.reduce((n, p) => n + p.hand.length + p.cap.length, 0);

// Play one random legal card for whoever's turn it is. Returns the
// resolvePlay result, or null when NO card in the turn player's hand is
// accepted (a freeze / dead state).
function randomPlay(s) {
  const p = s.turn;
  const hand = s.players[p].hand.slice();
  // shuffle the try-order so play is random, not hand-ordered
  for (let i = hand.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = hand[i]; hand[i] = hand[j]; hand[j] = t;
  }
  for (const c of hand) {
    const res = engine.resolvePlay(s, p, c.id, null);
    if (res.ok) return res;
  }
  return null;
}

// Drive one full round with random play. Returns a list of problems.
function driveRound(s, carried) {
  const problems = [];
  if (carried) {
    if (!(s.floor.length === 1 && engine.isKomi(s.floor[0])))
      problems.push("carried round must open with the lone burned Komi on the floor");
    if (!engine.komiTrapActive(s)) problems.push("trap not active at carried round start");
  } else {
    if (s.floor.length !== 4) problems.push("normal round must open with a 4-card floor");
  }
  if (!s.players.every((p) => p.hand.length === 4)) problems.push("opening deal is not exactly 4 per player");
  if (totalCards(s) !== 52) problems.push("cards not conserved at round start: " + totalCards(s));

  let steps = 0, sprung = false;
  while (true) {
    if (++steps > 500) { problems.push("round did not end within 500 plays (freeze)"); break; }
    const turn = s.turn;
    if (!s.players[turn].hand.length) { problems.push("turn landed on an empty hand (freeze)"); break; }
    // hand sizes may differ by at most one card mid-cycle; a bigger gap
    // means an uneven (partial) deal happened somewhere.
    const sizes = s.players.map((p) => p.hand.length);
    if (Math.max.apply(null, sizes) - Math.min.apply(null, sizes) > 1)
      problems.push("uneven hands mid-round: " + sizes.join("/"));
    const res = randomPlay(s);
    if (!res) { problems.push("no legal card accepted for seat " + turn + " (freeze)"); break; }
    if (carried && steps === 1) {
      if (!res.event.wasTrap) problems.push("first play of a carried round did not spring the trap");
      else {
        sprung = true;
        if (!res.event.isBasra || (res.event.basraPts !== 10 && res.event.basraPts !== 30))
          problems.push("trap spring is not a forced Basra of 10/30 (got " + res.event.basraPts + ")");
      }
    }
    if (totalCards(s) !== 52 && !res.roundOver) { problems.push("cards not conserved mid-round: " + totalCards(s)); break; }
    if (res.roundOver) {
      // A round whose LAST play burns the Komi ends at 51 by design: the
      // burned Komi is held out of the floor award (finishRound) and is
      // represented by the komiTrap flag until the next round rebuilds a
      // full deck around it.
      const expect = res.roundOver.komiCarried ? 51 : 52;
      if (totalCards(s) !== expect)
        problems.push("cards not conserved at round end: " + totalCards(s) + " (komiCarried=" + !!res.roundOver.komiCarried + ")");
      break;
    }
  }
  if (carried && !sprung && !problems.length) problems.push("trap never sprang");
  if (s.deck.length !== (carried ? 3 : 0))
    problems.push((carried ? "carried" : "normal") + " round must end with " + (carried ? 3 : 0) + " undealt cards, got " + s.deck.length);
  return problems;
}

// ---- 1. Carried-Komi rounds: 3000 per player count, zero freezes ----
for (const n of [2, 3, 4]) {
  const names = Array.from({ length: n }, (_, i) => "P" + i);
  let bad = 0, firstBad = null;
  for (let r = 0; r < 3000; r++) {
    const s = engine.newMatch(names, 100000); // target huge: we drive single rounds
    s.komiTrap = true; // previous round ended with the burned Komi on the floor
    engine.startRound(s);
    const problems = driveRound(s, true);
    if (problems.length) { bad++; if (!firstBad) firstBad = problems[0]; }
  }
  ok(bad === 0, "carried-Komi rounds, " + n + " players: 3000 rounds, " + bad + " bad" + (firstBad ? " (" + firstBad + ")" : ""));
  console.log("done carried " + n + "p: " + (3000 - bad) + "/3000 clean");
}

// ---- 2. Normal rounds: 52 cards, 4-card floor, even deals ----
for (const n of [2, 3, 4]) {
  const names = Array.from({ length: n }, (_, i) => "P" + i);
  let bad = 0, firstBad = null;
  for (let r = 0; r < 1000; r++) {
    const s = engine.newMatch(names, 100000);
    engine.startRound(s);
    const problems = driveRound(s, false);
    if (problems.length) { bad++; if (!firstBad) firstBad = problems[0]; }
  }
  ok(bad === 0, "normal rounds, " + n + " players: 1000 rounds, " + bad + " bad" + (firstBad ? " (" + firstBad + ")" : ""));
  console.log("done normal " + n + "p: " + (1000 - bad) + "/1000 clean");
}

// ---- 3. dealHands / maybeRedeal are all-or-nothing ----
{
  const s = engine.newMatch(["A", "B"], 100);
  s.deck = engine.makeDeck().slice(0, 7); // one short of a full 2-player deal
  ok(engine.maybeRedeal(s) === "over", "maybeRedeal ends the round when a full deal is impossible");
  ok(s.players.every((p) => p.hand.length === 0), "no partial cards were dealt");
  s.deck = engine.makeDeck().slice(0, 8);
  ok(engine.maybeRedeal(s) === "continue", "maybeRedeal deals when a full deal is possible");
  ok(s.players.every((p) => p.hand.length === 4), "the deal gave exactly 4 to each player");
}

// ---- 4. The trap's price: 10, or 30 when taken with a Jack ----
function trapScenario(playedRank) {
  const deck = engine.makeDeck();
  const komi = deck.find((c) => engine.isKomi(c));
  const played = deck.find((c) => c.rank === playedRank && !engine.isKomi(c));
  const filler = deck.filter((c) => c !== komi && c !== played).slice(0, 6);
  const s = engine.newMatch(["A", "B"], 100);
  s.floor = [komi];
  s.komiTrap = true;
  s.players[0].hand = [played, filler[0], filler[1], filler[2]];
  s.players[1].hand = [filler[3], filler[4], filler[5]];
  s.deck = deck.filter((c) => !s.floor.includes(c) && !s.players[0].hand.includes(c) && !s.players[1].hand.includes(c));
  s.turn = 0;
  s.seen = {};
  return { s, played, komi };
}
{
  const { s, played, komi } = trapScenario("5");
  const res = engine.resolvePlay(s, 0, played.id, null);
  ok(res.ok && res.event.wasTrap && res.event.isBasra && res.event.basraPts === 10, "trap taken with a plain card costs a 10-point forced Basra");
  ok(s.players[0].cap.includes(komi) && s.players[0].cap.includes(played), "the trap taker captures the burned Komi plus the played card");
  ok(s.floor.length === 0 && !s.komiTrap, "the trap is spent after the first play");
}
{
  const { s, played } = trapScenario("J");
  const res = engine.resolvePlay(s, 0, played.id, null);
  ok(res.ok && res.event.wasTrap && res.event.isBasra && res.event.basraPts === 30, "trap taken with a Jack costs a 30-point forced Basra");
}

// ---- 5. Duplicate / non-integer manual picks (C2) ----
function pickScenario() {
  const deck = engine.makeDeck();
  const byRank = (r, used) => deck.find((c) => c.rank === r && !used.includes(c));
  const c3 = byRank("3", []), c9 = byRank("9", []), cK = byRank("K", []);
  const c6 = byRank("6", []), c3b = byRank("3", [c3]), c2 = byRank("2", []);
  const s = engine.newMatch(["A", "B"], 100);
  s.floor = [c3, c9, cK];
  s.players[0].hand = [c6, c3b, c2];
  s.players[1].hand = [byRank("4", [])];
  s.deck = deck.filter((c) => !s.floor.includes(c) && !s.players[0].hand.includes(c) && !s.players[1].hand.includes(c));
  s.turn = 0;
  s.seen = {};
  return { s, c3, c6, c3b };
}
{
  const { s, c3, c6 } = pickScenario();
  const before = JSON.stringify({ h: s.players[0].hand.map((c) => c.id), f: s.floor.map((c) => c.id), cap: s.players[0].cap.length, turn: s.turn });
  const res = engine.resolvePlay(s, 0, c6.id, [c3.id, c3.id]);
  const after = JSON.stringify({ h: s.players[0].hand.map((c) => c.id), f: s.floor.map((c) => c.id), cap: s.players[0].cap.length, turn: s.turn });
  ok(!res.ok && res.code === "bad-pick", "duplicate picks [3,3] are rejected (bad-pick)");
  ok(before === after, "hand/floor/cap/turn unchanged after the rejected duplicate pick");
}
{
  const { s, c3, c6 } = pickScenario();
  const res = engine.resolvePlay(s, 0, c6.id, [c3.id, 1.5]);
  ok(!res.ok && res.code === "bad-pick", "a non-integer pick is rejected (bad-pick)");
  const res2 = engine.resolvePlay(s, 0, c6.id, [c3.id, String(c3.id)]);
  ok(!res2.ok && res2.code === "bad-pick", "a string pick id is rejected (bad-pick)");
  ok(s.players[0].hand.length === 3 && s.floor.length === 3 && s.players[0].cap.length === 0, "state unchanged after malformed picks");
}
{
  const { s, c3, c3b } = pickScenario();
  const res = engine.resolvePlay(s, 0, c3b.id, [c3.id]);
  ok(res.ok && res.event.kind === "capture" && res.event.captured === 1, "a legal manual capture still works (a 3 takes the lone 3)");
  ok(s.players[0].cap.length === 2 && s.floor.length === 2, "the legal capture moved exactly the picked card plus the played card");
}

console.log("\n" + checks + " checks, " + failures + " failures");
console.log(failures === 0 ? "ALL ENGINE TESTS PASSED" : "ENGINE TESTS FAILED");
process.exit(failures ? 1 : 0);
