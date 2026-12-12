"use strict";
// Deal-fairness tests (server v26): over many rounds and every player
// count, no dealt hand — opening deal or any redeal — may ever violate
// the caps (<=2 Jacks, <=2 of a rank, <=3 face cards), while the deck
// stays exactly 52 unique cards with 4 Jacks, the opening-floor
// screening is unchanged, and carried-Komi dealing is unchanged.
const E = require("./engine.js");
const { minimumPenalty, penalty } = require("./fairness-oracle.js");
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
// V158: the engine repairs a deal with swaps and a bounded (60-attempt)
// pooled reshuffle, so "every hand is fair" is only required when a fair
// deal EXISTS. A violation is accepted only when the actual total penalty
// equals the independently computed minimum over every way of splitting
// the pooled hand+stock cards (min-cost max-flow oracle) AND that minimum
// is > 0. An infeasible pool never excuses an avoidable violation.
function fairnessVerdict(hands, stock) {
  const n = hands.length;
  const actual = hands.reduce((s, h) => s + penalty(h), 0);
  if (actual === 0) return { ok: true, actual, min: 0 };
  const min = minimumPenalty(hands.reduce((a, h) => a.concat(h), []).concat(stock), n);
  return { ok: actual === min && min > 0, actual, min };
}
let pooledMinimumCases = 0, infeasibleCases = 0;
function handsFair(state, tag) {
  const n = state.players.length;
  const hands = state.players.map((p) => p.hand);
  check(tag + ": exactly four cards per seat", hands.every((h) => h.length === 4));
  const pool = hands.reduce((a, h) => a.concat(h), []).concat(state.deck);
  check(tag + ": pool unique", new Set(pool.map((c) => c.id)).size === pool.length);
  const v = fairnessVerdict(hands, state.deck);
  if (v.actual > 0) {
    pooledMinimumCases++;
    if (v.min > 0) infeasibleCases++;
    const counts = {}; pool.forEach((c) => { counts[c.rank] = (counts[c.rank] || 0) + 1; });
    console.log("[fairness] violation " + tag + " players=" + n + " actual=" + v.actual + " minimum=" + v.min + " pool=" + JSON.stringify(counts));
  }
  check(tag + ": violation only if unavoidable (actual " + v.actual + " min " + v.min + ")", v.ok);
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


// ---- V158 oracle fixtures, controls and adversarial pools -------------
const FACE = { J: 1, Q: 1, K: 1 };
const mkCard = (rank, i) => ({ id: rank + "#" + i, rank, value: FACE[rank] ? null : 1 });
const poolOf = (spec) => { const seen = {}; return spec.split(" ").map((r) => mkCard(r, (seen[r] = (seen[r] || 0) + 1))); };
function dealState(spec, n) { // round-robin 4 each from the pool, remainder is the undealt stock (like dealHands)
  const p = poolOf(spec).reverse();
  const st = { players: Array.from({ length: n }, () => ({ hand: [] })), deck: [] };
  for (let r = 0; r < 4; r++) for (let i = 0; i < n; i++) st.players[i].hand.push(p.pop());
  st.deck = p; return st;
}
// negative / positive controls of the checker itself
check("control: oracle min of 8 faces / no stock / 2 seats is 2", minimumPenalty(poolOf("K Q K J J Q J Q"), 2) === 2);
check("control: avoidable violation FAILS (actual 2, min 0)", fairnessVerdict([poolOf("J J J J"), poolOf("2 3 4 5")], poolOf("K Q K Q 6 7 8 9")).ok === false);
check("control: unavoidable minimum passes (actual 2 == min 2 > 0)", fairnessVerdict([poolOf("K K Q J"), poolOf("Q Q J J")].map((h, i) => i ? [mkCard("Q", 2), mkCard("Q", 3), mkCard("J", 2), mkCard("J", 3)] : [mkCard("K", 1), mkCard("K", 2), mkCard("Q", 1), mkCard("J", 1)]), []).ok === true);
check("control: actual above minimum FAILS (4 vs 2)", fairnessVerdict([[mkCard("K", 1), mkCard("K", 2), mkCard("Q", 1), mkCard("Q", 2)], [mkCard("J", 1), mkCard("J", 2), mkCard("J", 3), mkCard("Q", 3)]], []).ok === false);
// engine on fixtures
{
  const st = dealState("K Q K J J Q J Q", 2); E.validateDeal(st);
  const v = fairnessVerdict(st.players.map((q) => q.hand), st.deck);
  check("fixture: 8 faces no stock -> engine reaches the unavoidable minimum 2", v.actual === 2 && v.min === 2 && v.ok);
  const st2 = dealState("K Q K J J Q J 2 3 4", 2); E.validateDeal(st2);
  const v2 = fairnessVerdict(st2.players.map((q) => q.hand), st2.deck);
  check("fixture: feasible counterpart repaired to 0", v2.actual === 0);
  const st3 = dealState("J J J J 2 3 4 5 6 7 8 9", 3); E.validateDeal(st3);
  check("fixture: 3 seats four Jacks repaired to 0", st3.players.every((q) => penalty(q.hand) === 0));
  const st4 = dealState("K K K K Q Q Q Q J J J J 2 3 4 5", 4); E.validateDeal(st4);
  const v4 = fairnessVerdict(st4.players.map((q) => q.hand), st4.deck);
  check("fixture: 4 seats 12 faces + stock -> engine == oracle minimum", v4.actual === minimumPenalty(poolOf("K K K K Q Q Q Q J J J J 2 3 4 5"), 4));
}
// seeded adversarial pools (face-heavy, small stock) vs the oracle, all player counts
{
  let sd = 158; const rn = () => { sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; return sd / 4294967296; };
  const RK = ["A","2","3","4","5","6","7","8","9","10","J","Q","K"];
  let gaps = 0, cases = 0, violated = 0;
  for (const n of [2, 3, 4]) for (let t = 0; t < 1500; t++) {
    const size = 4 * n + Math.floor(rn() * 6), w = rn(), pool = [], cnt = {};
    while (pool.length < size) { const r = rn() < w ? ["J","Q","K"][Math.floor(rn() * 3)] : RK[Math.floor(rn() * 13)]; if ((cnt[r] || 0) >= 4) continue; cnt[r] = (cnt[r] || 0) + 1; pool.push(mkCard(r, cnt[r])); }
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rn() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    const min = minimumPenalty(pool, n), p = pool.slice();
    const st = { players: Array.from({ length: n }, () => ({ hand: [] })), deck: [] };
    for (let r = 0; r < 4; r++) for (let i = 0; i < n; i++) st.players[i].hand.push(p.pop());
    st.deck = p; E.validateDeal(st); cases++;
    const act = st.players.reduce((s, q) => s + penalty(q.hand), 0);
    if (act > 0) violated++;
    if (act !== min) { gaps++; if (gaps < 4) console.log("[fairness] ALGORITHM GAP n=" + n + " actual=" + act + " minimum=" + min + " pool=" + pool.map((c) => c.rank).join(" ")); }
  }
  check("adversarial pools: engine reaches the independent minimum in all " + cases + " cases (" + violated + " unavoidable-violation cases, gaps " + gaps + ")", gaps === 0);
}

check("caps are not over-flattening: some hands still hold exactly 2 Jacks", sawTwoJacks > 0);
check("caps are not over-flattening: some hands still hold a pair", sawPair > 0);
check("caps are not over-flattening: some hands still hold 3 face cards", sawThreeFaces > 0);
console.log("deal-fairness: " + passed + " passed, " + failed + " failed (" + handsSeen + " hands observed)");
process.exit(failed ? 1 : 0);
