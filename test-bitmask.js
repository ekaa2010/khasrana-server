"use strict";
// partitionable() regression suite (V156 bitmask fix). Pure: no server, no
// network, fixed seeds -> reproducible. Run: node test-bitmask.js
const fs = require("fs");
const path = require("path");
const E = require("./engine");
const { mulberry32, referenceChecker, legacyPartitionable, cardsFrom } = require("./partitionable-ref");
const VEC = JSON.parse(fs.readFileSync(path.join(__dirname, "partitionable-vectors.json"), "utf8"));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; console.log("FAIL  " + name + (detail ? "  " + detail : "")); }
}
const P = E.partitionable;
const t0 = Date.now();

// ---- 1. golden vectors (expected values come from the independent reference) ----
let bad = 0;
const byTag = {};
for (const c of VEC.cases) {
  const got = P(cardsFrom(c.values), c.V);
  byTag[c.tag] = byTag[c.tag] || { n: 0, bad: 0, t: 0, f: 0 };
  byTag[c.tag].n++; c.expected ? byTag[c.tag].t++ : byTag[c.tag].f++;
  if (got !== c.expected) { bad++; byTag[c.tag].bad++; if (bad <= 3) console.log("  vector mismatch", JSON.stringify(c)); }
}
check("golden vectors: " + VEC.cases.length + " cases, 0 mismatches", bad === 0, "mismatches=" + bad);
for (const tag of Object.keys(byTag)) check("vector tag '" + tag + "' all correct (" + byTag[tag].n + ")", byTag[tag].bad === 0);
check("vectors contain both positive and negative cases", VEC.meta.trueCount > 100 && VEC.cases.length - VEC.meta.trueCount > 100);
const big = VEC.cases.filter((c) => c.values.length > 31);
check("vectors include floors larger than 31 cards (both outcomes)", big.some((c) => c.expected) && big.some((c) => !c.expected), "big=" + big.length);
check("vectors have no stale expectations (reference re-derives every expected value)",
  VEC.cases.every((c) => c.expected === (c.values.some((v) => v === null) ? false : referenceChecker(c.values, c.V))));

// ---- 2. the V155 bugs, documented against the frozen legacy code ----
const fn = VEC.cases.filter((c) => c.tag === "v155-budget-false-negative");
check("V155 budget false negatives exist in vectors (" + fn.length + ")", fn.length >= 20);
check("  legacy wrongly REJECTS every one (partition exists)", fn.every((c) => legacyPartitionable(cardsFrom(c.values), c.V) === false && c.expected === true));
check("  fixed code ACCEPTS every one", fn.every((c) => P(cardsFrom(c.values), c.V) === true));
const wrap = VEC.cases.filter((c) => c.tag === "v155-wrap");
check("V155 32-bit wrap cases exist in vectors (" + wrap.length + ")", wrap.length >= 20 && wrap.every((c) => c.values.length >= 32));
check("  legacy disagrees with the truth on every one", wrap.every((c) => legacyPartitionable(cardsFrom(c.values), c.V) !== c.expected));
check("  fixed code agrees with the truth on every one", wrap.every((c) => P(cardsFrom(c.values), c.V) === c.expected));

// ---- 3. the original hand-written cases from the candidate package ----
const numeric = E.makeDeck().filter((c) => c.value !== null);
const floor32 = numeric.filter((c) => c.value <= 8);
check("32 cards 1..8 x4, V=9 partitionable", floor32.length === 32 && P(floor32, 9) === true);
check("32 cards 1..8 x4, V=8 partitionable", P(floor32, 8) === true);
check("32 cards 1..8 x4, V=7 not partitionable (8s exceed target)", P(floor32, 7) === false);
check("all 40 numeric cards, V=10 partitionable", numeric.length === 40 && P(numeric, 10) === true);
const all40 = (V) => P(numeric.filter((c) => c.value <= V), V);
check("every V=1..10: the legal cards <= V that sum to a multiple of V partition", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].every((V) => {
  const s = numeric.filter((c) => c.value <= V); const t = s.reduce((a, c) => a + c.value, 0);
  return t % V === 0 ? all40(V) === true : all40(V) === false;
}));

// ---- 4. seeded random vs the independent reference ----
{
  const R = mulberry32(424242);
  let n = 0, mis = 0, bigN = 0, trueN = 0;
  for (let i = 0; i < 25000; i++) {
    const maxV = 1 + Math.floor(R() * 10);
    const pool = []; for (let v = 1; v <= maxV; v++) for (let k = 0; k < 4; k++) pool.push(v);
    for (let a = pool.length - 1; a > 0; a--) { const b = Math.floor(R() * (a + 1)); [pool[a], pool[b]] = [pool[b], pool[a]]; }
    const size = Math.floor(R() * (pool.length + 1));
    const vals = pool.slice(0, size);
    const V = 1 + Math.floor(R() * 10);
    const want = referenceChecker(vals, V), got = P(cardsFrom(vals), V);
    n++; if (size > 31) bigN++; if (want) trueN++;
    if (got !== want) { mis++; if (mis <= 3) console.log("  random mismatch", V, JSON.stringify(vals)); }
  }
  check("seeded random (seed 424242): " + n + " cases (" + trueN + " partitionable, " + bigN + " with >31 cards), 0 mismatches", mis === 0 && trueN > 500 && bigN > 100, "mis=" + mis + " true=" + trueN + " big=" + bigN);
}

// ---- 5. invalid values and edge cases (must be a plain false, never a throw) ----
const mk = (vals) => vals.map((v, i) => ({ id: i, value: v }));
const noThrow = (f) => { try { return f(); } catch (e) { return "THROW:" + e.message; } };
check("empty floor -> true (same as V155)", P([], 5) === true && P([], 1) === true);
check("face card (null) -> false", P(mk([2, 3, null]), 5) === false && P(mk([null]), 5) === false);
check("value above target -> false", P(mk([2, 6]), 5) === false);
for (const bad of [0, -1, 1.5, NaN, Infinity, "3", undefined, 11, 100, 2 ** 31]) {
  check("invalid card value " + String(bad) + " -> false", noThrow(() => P(mk([bad, 3]), 3)) === false);
}
for (const V of [0, -5, 11, 100, 1.5, NaN, Infinity, "5", undefined, null, 2 ** 31]) {
  check("invalid target " + String(V) + " -> false", noThrow(() => P(mk([5, 5]), V)) === false);
}
check("sum not a multiple of target -> false", P(mk([1, 1]), 3) === false);
check("single card equal to target -> true", P(mk([7]), 7) === true);
check("only the card values matter (extra fields / ids ignored)", P([{ value: 2, junk: 1 }, { value: 3, id: "x" }], 5) === true);

// ---- 6. purity: no mutation, order independence, no hidden state ----
{
  const cards = mk([9, 1, 5, 5, 8, 2, 4, 6, 3, 7, 10]);
  const snap = JSON.stringify(cards);
  const a = P(cards, 10), b = P(cards, 10);
  check("input array and cards are not mutated", JSON.stringify(cards) === snap);
  check("repeated calls give the same answer", a === b);
  const R = mulberry32(7); let orderOK = true;
  for (let i = 0; i < 300; i++) {
    const v = cards.map((c) => c.value); const V = 1 + Math.floor(R() * 10);
    const want = P(mk(v), V);
    for (let a2 = v.length - 1; a2 > 0; a2--) { const b2 = Math.floor(R() * (a2 + 1)); [v[a2], v[b2]] = [v[b2], v[a2]]; }
    if (P(mk(v), V) !== want) orderOK = false;
  }
  check("answer does not depend on card order (300 shuffles)", orderOK);
  // a slow failing call must not leak state into the next call (V155 used a module-level budget)
  const hard = VEC.cases.filter((c) => c.tag === "big-floor" && !c.expected).slice(0, 5);
  const easy = P(mk([2, 3]), 5);
  hard.forEach((c) => P(cardsFrom(c.values), c.V));
  check("no hidden state between calls", P(mk([2, 3]), 5) === easy && easy === true);
}

// ---- 7. engine-level behaviour with big floors ----
{
  const f40 = numeric.slice();
  const sweepRef = (cards) => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].filter((V) => referenceChecker(cards.map((c) => c.value), V));
  check("sweepValues: full 40-card floor matches the reference (" + JSON.stringify(E.sweepValues(f40)) + ")", JSON.stringify(E.sweepValues(f40)) === JSON.stringify(sweepRef(f40)) && E.sweepValues(f40).length > 0);
  check("sweepValues: 32-card floor (1..8 x4) matches the reference (" + JSON.stringify(E.sweepValues(floor32)) + ")", JSON.stringify(E.sweepValues(floor32)) === JSON.stringify(sweepRef(floor32)) && E.sweepValues(floor32).length > 0);
  const hand = [{ id: 900, rank: "5", suit: 0, value: 5 }];
  const forcedBig = E.forcedCards(hand, floor32);
  check("forcedCards: a 5 is not forced on the 32-card floor (sum 144 is not a multiple of 5)", forcedBig.length === 0);
  const hand8 = [{ id: 901, rank: "8", suit: 1, value: 8 }];
  check("forcedCards: an 8 IS forced on the 32-card floor (sum 144 = 18 x 8)", E.forcedCards(hand8, floor32).length === 1);
  check("isBasraAble: 32-card numeric floor", E.isBasraAble(floor32) === true);
}

// ---- 8. coarse performance guard (generous: catches accidental exponential blow-ups) ----
{
  const hard = VEC.cases.filter((c) => !c.expected && c.values.length >= 24);
  const t1 = Date.now();
  for (let r = 0; r < 20; r++) for (const c of hard) P(cardsFrom(c.values), c.V);
  const ms = Date.now() - t1;
  check("performance: " + hard.length * 20 + " hard rejections in " + ms + " ms (< 5000)", ms < 5000);
  check("whole suite stays fast (" + (Date.now() - t0) + " ms < 20000)", Date.now() - t0 < 20000);
}

console.log("test-bitmask: " + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
