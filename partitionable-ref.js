"use strict";
// Shared helpers for the partitionable() tests (server and client copies are
// byte-identical). Nothing here is used by the game itself.
//
//   referenceChecker  - independent exact solver (different search order and
//                       memo key from the production code: groups are built
//                       around the SMALLEST remaining value, non-decreasing)
//   legacyPartitionable - the V155 32-bit-mask algorithm, frozen verbatim, so
//                       the tests can document exactly what the bug was
//   mulberry32        - small seeded PRNG for reproducible random tests

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// values: array of integers 1..10 (numeric cards only), V: target 1..10
function referenceChecker(values, V) {
  if (!Number.isInteger(V) || V < 1 || V > 10) return false;
  let total = 0;
  const cnt = new Array(V + 1).fill(0);
  for (const v of values) {
    if (!Number.isInteger(v) || v < 1 || v > V) return false;
    cnt[v]++; total += v;
  }
  if (total % V !== 0) return false;
  const memo = new Map();
  function go() {
    let s = 1;
    while (s <= V && !cnt[s]) s++;
    if (s > V) return true;
    const key = cnt.join(",");
    if (memo.has(key)) return memo.get(key);
    cnt[s]--;
    let res = false;
    (function fill(rem, minv) {
      if (res) return;
      if (rem === 0) { if (go()) res = true; return; }
      for (let v = minv; v <= Math.min(rem, V); v++) {
        if (!cnt[v]) continue;
        cnt[v]--; fill(rem - v, v); cnt[v]++;
        if (res) return;
      }
    })(V - s, s);
    cnt[s]++;
    memo.set(key, res);
    return res;
  }
  return go();
}

// V155 production code, frozen. 1 << n wraps at n >= 32 and the 60,000-step
// budget can reject partitions that exist.
let _legacyBudget = 0;
function legacyPartitionable(cards, V) {
  const vals = [];
  for (let i = 0; i < cards.length; i++) {
    const v = cards[i].value;
    if (v === null || v > V) return false;
    vals.push(v);
  }
  let total = 0;
  for (let k = 0; k < vals.length; k++) total += vals[k];
  if (total % V !== 0) return false;
  const n = vals.length, full = (1 << n) - 1, memo = {};
  _legacyBudget = 60000;
  function solve(mask) {
    if (mask === full) return true;
    if (memo[mask]) return false;
    if (--_legacyBudget < 0) return false;
    let i = 0; while (mask & (1 << i)) i++;
    const rest = [];
    for (let j = i + 1; j < n; j++) if (!(mask & (1 << j))) rest.push(j);
    let found = false;
    (function enumSub(idx, sum, chosen) {
      if (found || _legacyBudget < 0) return;
      _legacyBudget--;
      if (sum === V) { if (solve(mask | chosen | (1 << i))) found = true; return; }
      if (sum > V || idx >= rest.length) return;
      const jj = rest[idx];
      enumSub(idx + 1, sum + vals[jj], chosen | (1 << jj));
      enumSub(idx + 1, sum, chosen);
    })(0, vals[i], 0);
    if (!found) memo[mask] = true;
    return found;
  }
  return solve(0);
}

function cardsFrom(values) {
  return values.map((v, i) => ({ id: i, rank: v === null ? "J" : String(v), suit: 0, value: v }));
}

module.exports = { mulberry32, referenceChecker, legacyPartitionable, cardsFrom };
