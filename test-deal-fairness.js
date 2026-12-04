"use strict";
// Deal-fairness tests (server v26): over many rounds and every player
// count, no dealt hand — opening deal or any redeal — may ever violate
// the caps (<=2 Jacks, <=2 of a rank, <=3 face cards), while the deck
// stays exactly 52 unique cards with 4 Jacks, the opening-floor
// screening is unchanged, and carried-Komi dealing is unchanged.
const E = require("./engine.js");
let passed = 0, failed = 0;
let failPrints = 0;
function check(name, cond) { if (cond) { passed++; } else { failed++; if (failPrints++ < 15) console.log("FAIL: " + name); } }

function allCards(state) {
  const out = [];
  state.deck.forEach((c) => out.push(c));
  state.floor.forEach((c) => out.push(c));
  state.players.forEach((p) => { p.hand.forEach((c) => out.push(c)); p.cap.forEach((c) => out.push(c)); });
  return out;
}
function deckIntact(state, tag) {
  const all = allCards(state);
  const ids = new Set(all.map((c) => c.id));
  check(tag + ": 52 unique cards", all.length === 52 && ids.size === 52);
  check(tag + ": exactly 4 Jacks", all.filter((c) => c.rank === "J").length === 4);
}
function handsFair(state, tag) {
  state.players.forEach((p, i) => check(tag + ": seat " + i + " hand fair " + JSON.stringify(p.hand.map((c) => c.rank)), E.isFairHand(p.hand)));
}
function floorScreened(state, tag) {
  const f = state.floor;
  check(tag + ": floor has 4 cards", f.length === 4);
  check(tag + ": floor has no Jack", !f.some((c) => E.isJack(c)));
  check(tag + ": floor has no Komi", !f.some((c) => E.isKomi(c)));
  check(tag + ": floor at most 1 face", f.filter((c) => c.value === null).length <= 1);
  check(tag + ": floor not Basra-able", !E.isBasraAble(f));
}

let sawTwoJacks = 0, sawPair = 0, sawThreeFaces = 0, handsSeen = 0;
function observe(state) {
  state.players.forEach((p) => {
    handsSeen++;
    const j = p.hand.filter((c) => c.rank === "J").length;
    if (j === 2) sawTwoJacks++;
    if (p.hand.filter((c) => c.value === null).length === 3) sawThreeFaces++;
    const by = {}; p.hand.forEach((c) => { by[c.rank] = (by[c.rank] || 0) + 1; });
    if (Object.values(by).some((v) => v === 2)) sawPair++;
  });
}

for (const n of [2, 3, 4]) {
  const names = Array.from({ length: n }, (_, i) => "P" + i);
  for (let round = 0; round < 300; round++) {
    const st = E.newMatch(names, 100);
    E.startRound(st);
    const tag = n + "P round " + round;
    deckIntact(st, tag + " opening");
    floorScreened(st, tag + " opening");
    handsFair(st, tag + " opening");
    observe(st);
    // play the round out: hands empty -> redeal, until the deck can't deal
    let guard = 0;
    while (guard++ < 20) {
      const floorBefore = st.floor.slice();
      // simulate the hands being played away: the cards stay accounted
      // for in the capture piles, exactly as in a real round
      st.players.forEach((p) => { p.cap.push.apply(p.cap, p.hand); p.hand = []; });
      const res = E.maybeRedeal(st);
      if (res === "over") break;
      handsFair(st, tag + " redeal " + guard);
      deckIntact(st, tag + " redeal " + guard);
      check(tag + " redeal " + guard + ": floor untouched by redeal",
        st.floor.length === floorBefore.length && st.floor.every((c, i) => c.id === floorBefore[i].id));
      observe(st);
    }
  }
}

// Carried-Komi rounds: floor stays the lone burned Komi, every deal is a
// full 4-each deal, caps still hold, deck still 52 unique with 4 Jacks.
for (const n of [2, 3, 4]) {
  for (let round = 0; round < 120; round++) {
    const st = E.newMatch(Array.from({ length: n }, (_, i) => "P" + i), 100);
    st.komiTrap = true;
    E.startRound(st);
    const tag = "komi " + n + "P round " + round;
    check(tag + ": floor is the lone Komi", st.floor.length === 1 && E.isKomi(st.floor[0]));
    check(tag + ": every hand has exactly 4", st.players.every((p) => p.hand.length === 4));
    handsFair(st, tag);
    deckIntact(st, tag);
    let guard = 0;
    while (guard++ < 20) {
      st.players.forEach((p) => { p.cap.push.apply(p.cap, p.hand); p.hand = []; });
      if (E.maybeRedeal(st) === "over") break;
      check(tag + " redeal " + guard + ": floor still the lone Komi", st.floor.length === 1 && E.isKomi(st.floor[0]));
      handsFair(st, tag + " redeal " + guard);
      deckIntact(st, tag + " redeal " + guard);
    }
  }
}

check("caps are not over-flattening: some hands still hold exactly 2 Jacks", sawTwoJacks > 0);
check("caps are not over-flattening: some hands still hold a pair", sawPair > 0);
check("caps are not over-flattening: some hands still hold 3 face cards", sawThreeFaces > 0);
console.log("deal-fairness: " + passed + " passed, " + failed + " failed (" + handsSeen + " hands observed)");
process.exit(failed ? 1 : 0);
