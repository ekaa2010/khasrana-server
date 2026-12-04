"use strict";
// خسرانة KHASRANA — server-side rules engine.
// A faithful port of the exact engine that runs in the single-file client
// (same deal, same forced-Basra logic, same scoring), minus UI and sound.
const crypto = require("crypto");

const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];

function randBelow(n) {
  const limit = Math.floor(4294967296 / n) * n;
  const arr = new Uint32Array(1);
  do { crypto.getRandomValues(arr); } while (arr[0] >= limit);
  return arr[0] % n;
}

function makeDeck() {
  const d = [];
  let id = 0;
  for (let s = 0; s < 4; s++) {
    for (let r = 0; r < 13; r++) {
      const rank = RANKS[r];
      const value = r === 0 ? 1 : r <= 9 ? r + 1 : null; // A=1, 2..10, J/Q/K=null
      d.push({ id: id++, rank, suit: s, value });
    }
  }
  return d;
}

function shuffle(a) {
  for (let pass = 0; pass < 7; pass++) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = randBelow(i + 1);
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
    if (a.length > 2) {
      const cut = 1 + randBelow(a.length - 1);
      const head = a.splice(0, cut);
      for (let k = 0; k < head.length; k++) a.push(head[k]);
    }
  }
  return a;
}

const isJack = (c) => c.rank === "J";
const isKomi = (c) => c.rank === "7" && c.suit === 2; // 7 of diamonds (suit 2)
const isSweeper = (c) => isJack(c) || isKomi(c);

let _budget = 0;
function partitionable(cards, V) {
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
  _budget = 60000;
  function solve(mask) {
    if (mask === full) return true;
    if (memo[mask]) return false;
    if (--_budget < 0) return false;
    let i = 0; while (mask & (1 << i)) i++;
    const rest = [];
    for (let j = i + 1; j < n; j++) if (!(mask & (1 << j))) rest.push(j);
    let found = false;
    (function enumSub(idx, sum, chosen) {
      if (found || _budget < 0) return;
      _budget--;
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

function findSubset(cards, target) {
  let res = null;
  (function rec(idx, rem, chosen) {
    if (res) return;
    if (rem === 0) { res = chosen.slice(); return; }
    if (idx >= cards.length || rem < 0) return;
    if (cards[idx].value !== null && cards[idx].value <= rem) {
      chosen.push(cards[idx]); rec(idx + 1, rem - cards[idx].value, chosen); chosen.pop();
      if (res) return;
    }
    rec(idx + 1, rem, chosen);
  })(0, target, []);
  return res;
}

function sweepValues(floor) {
  const out = [];
  if (!floor.length) return out;
  for (let i = 0; i < floor.length; i++) if (floor[i].value === null) return out;
  for (let V = 1; V <= 10; V++) if (partitionable(floor, V)) out.push(V);
  return out;
}

function isBasraAble(floor) {
  if (!floor.length) return false;
  let allNum = true;
  for (let i = 0; i < floor.length; i++) if (floor[i].value === null) { allNum = false; break; }
  if (allNum) return sweepValues(floor).length > 0;
  const r = floor[0].rank;
  for (let j = 1; j < floor.length; j++) if (floor[j].rank !== r) return false;
  return true;
}

function forcedCards(hand, floor) {
  if (!floor.length) return [];
  const able = isBasraAble(floor);
  const out = [];
  for (let i = 0; i < hand.length; i++) {
    const c = hand[i];
    if (isJack(c)) {
      // Mirror trap (rashed, 2026-11-29): a lone Jack on the floor taken by a
      // Jack is the one forced Jack Basra (30). Otherwise the Jack never locks.
      if (floor.length === 1 && isJack(floor[0])) out.push(c);
      continue;
    }
    if (isKomi(c)) { if (able) out.push(c); continue; }
    if (c.value !== null) { if (partitionable(floor, c.value)) out.push(c); continue; }
    let allSame = true;
    for (let j = 0; j < floor.length; j++) if (floor[j].rank !== c.rank) { allSame = false; break; }
    if (allSame) out.push(c);
  }
  return out;
}

function validCapture(played, selected, floor) {
  if (!selected.length) return false;
  if (isSweeper(played)) return selected.length === floor.length;
  if (played.value !== null) return partitionable(selected, played.value);
  for (let i = 0; i < selected.length; i++) if (selected[i].rank !== played.rank) return false;
  return true;
}

function leftoverGroup(floor, played, picked) {
  const pickedIds = {};
  picked.forEach((c) => { pickedIds[c.id] = true; });
  const rest = floor.filter((c) => !pickedIds[c.id]);
  if (!rest.length) return null;
  if (played.value !== null) {
    return findSubset(rest.filter((c) => c.value !== null), played.value);
  }
  const same = rest.filter((c) => c.rank === played.rank);
  return same.length ? same : null;
}

function canBurnSweeper(state, pIdx, card) {
  if (!isSweeper(card) || state.floor.length) return false;
  const hand = state.players[pIdx].hand;
  for (let i = 0; i < hand.length; i++) if (!isSweeper(hand[i])) return false;
  if (isJack(card)) for (let j = 0; j < hand.length; j++) if (isKomi(hand[j])) return false;
  return true;
}

function komiTrapActive(state) {
  return !!(state.komiTrap && state.floor.length === 1 && isKomi(state.floor[0]));
}

function suggestCapture(played, floor) {
  if (!floor.length) return null;
  if (isSweeper(played)) return floor.slice();
  if (played.value === null) {
    const same = floor.filter((c) => c.rank === played.rank);
    return same.length ? same : null;
  }
  const V = played.value;
  let taken = [], rest = floor.slice();
  rest = rest.filter((c) => { if (c.value === V) { taken.push(c); return false; } return true; });
  let guard = 0;
  while (guard++ < 24) {
    const pool = rest.filter((c) => c.value !== null && c.value < V);
    const sub = findSubset(pool, V);
    if (!sub) break;
    sub.forEach((c) => { taken.push(c); rest.splice(rest.indexOf(c), 1); });
  }
  return taken.length ? taken : null;
}

function openingFloorScore(cand) {
  let faces = 0, score = 0;
  for (let i = 0; i < cand.length; i++) {
    if (cand[i].value === null) faces++;
    if (isJack(cand[i])) score += 100;
    if (isKomi(cand[i])) score += 100;
  }
  score += faces * 10;
  if (isBasraAble(cand)) score += 50;
  return score;
}

function dealOpeningFloor(state) {
  let best = null, bestScore = Infinity;
  for (let attempt = 0; attempt < 120 && state.deck.length >= 4; attempt++) {
    const cand = [];
    for (let i = 0; i < 4; i++) cand.push(state.deck.pop());
    const score = openingFloorScore(cand);
    if (score < bestScore) { bestScore = score; best = cand.slice(); }
    if (score <= 10) { state.floor = cand; return; }
    for (let j = 0; j < cand.length; j++) state.deck.splice(randBelow(state.deck.length + 1), 0, cand[j]);
    shuffle(state.deck);
  }
  if (best) {
    for (let k = 0; k < best.length; k++) {
      const ix = state.deck.indexOf(best[k]);
      if (ix >= 0) state.deck.splice(ix, 1);
    }
    state.floor = best;
  }
}

// ==== Deal fairness validation layer (to be inserted into engine.js) ====
// Caps for every 4-card hand, on the opening deal and every redeal:
//   at most 2 Jacks, at most 2 cards of the same rank, at most 3 face cards.
// Repair never re-deals a hand and never touches the floor: excess cards are
// swapped with the undealt stock (then, if the stock cannot help, with a
// non-violating card from another hand); the last resort is a reshuffle of
// exactly the pooled hand+stock cards for that deal. The 52-card deck
// composition is therefore unchanged by construction.

function handFairnessScore(hand) {
  let jacks = 0, faces = 0;
  const byRank = {};
  for (let i = 0; i < hand.length; i++) {
    const c = hand[i];
    if (c.rank === "J") jacks++;
    if (c.value === null) faces++;
    byRank[c.rank] = (byRank[c.rank] || 0) + 1;
  }
  let score = Math.max(0, jacks - 2) + Math.max(0, faces - 3);
  for (const r in byRank) score += Math.max(0, byRank[r] - 2);
  return score;
}

function isFairHand(hand) { return handFairnessScore(hand) === 0; }

// Indexes of the cards in `hand` that contribute to its unfairness:
// a Jack while jacks > 2, a card of a rank held more than twice, or a face
// card while faces > 3. A card may qualify for several reasons at once.
function excessCardIndexes(hand) {
  let jacks = 0, faces = 0;
  const byRank = {};
  for (let i = 0; i < hand.length; i++) {
    const c = hand[i];
    if (c.rank === "J") jacks++;
    if (c.value === null) faces++;
    byRank[c.rank] = (byRank[c.rank] || 0) + 1;
  }
  const out = [];
  for (let i = 0; i < hand.length; i++) {
    const c = hand[i];
    if ((c.rank === "J" && jacks > 2) || byRank[c.rank] > 2 || (c.value === null && faces > 3)) out.push(i);
  }
  return out;
}

// Try to repair one hand by swapping its excess cards with stock cards.
// A swap is accepted only when it strictly lowers the hand's fairness
// score, so this always terminates. Returns true when the hand is fair.
function repairHandFromStock(hand, stock) {
  let guard = 0;
  while (!isFairHand(hand) && stock.length && guard++ < 24) {
    const excess = excessCardIndexes(hand);
    if (!excess.length) break;
    const hi = excess[randBelow(excess.length)];
    const before = handFairnessScore(hand);
    let bestDi = -1, bestScore = before;
    // scan the whole stock in a random order for the best swap-in
    const order = stock.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) { const j = randBelow(i + 1); const t = order[i]; order[i] = order[j]; order[j] = t; }
    for (let k = 0; k < order.length; k++) {
      const di = order[k];
      const old = hand[hi]; hand[hi] = stock[di];
      const s = handFairnessScore(hand);
      hand[hi] = old;
      if (s < bestScore) { bestScore = s; bestDi = di; if (s === 0) break; }
    }
    if (bestDi < 0) break; // no stock card improves this hand
    const t = hand[hi]; hand[hi] = stock[bestDi]; stock[bestDi] = t;
  }
  return isFairHand(hand);
}

// Cross-hand repair: swap an excess card of hand A with a card of hand B
// when that strictly lowers A's score without raising B's.
function repairHandFromHands(hand, others) {
  let guard = 0;
  while (!isFairHand(hand) && guard++ < 24) {
    const excess = excessCardIndexes(hand);
    if (!excess.length) break;
    const beforeA = handFairnessScore(hand);
    let move = null;
    for (let ei = 0; ei < excess.length && !move; ei++) {
      const hi = excess[ei];
      for (let oi = 0; oi < others.length && !move; oi++) {
        const other = others[oi];
        if (other === hand) continue;
        const beforeB = handFairnessScore(other);
        for (let bi = 0; bi < other.length; bi++) {
          const t = hand[hi]; hand[hi] = other[bi]; other[bi] = t;
          const ok = handFairnessScore(hand) < beforeA && handFairnessScore(other) <= beforeB;
          if (ok) { move = true; break; }
          const u = hand[hi]; hand[hi] = other[bi]; other[bi] = u; // swap back
        }
      }
    }
    if (!move) break;
  }
  return isFairHand(hand);
}

// Validate (and repair) every hand of the deal that just happened.
// state.deck is the undealt stock for this deal.
function validateDeal(state) {
  const hands = state.players.map((p) => p.hand);
  let allFair = true;
  for (let i = 0; i < hands.length; i++) {
    if (!isFairHand(hands[i]) && !repairHandFromStock(hands[i], state.deck)) allFair = false;
  }
  if (!allFair) {
    for (let i = 0; i < hands.length; i++) {
      if (!isFairHand(hands[i])) repairHandFromHands(hands[i], hands);
    }
  }
  if (hands.every(isFairHand)) return;
  // Last resort: reshuffle exactly the pooled hand+stock cards of this
  // deal and re-deal them in the same round-robin pattern. The multiset
  // of cards in play is unchanged, so the deck composition cannot drift.
  let best = null, bestScore = Infinity;
  for (let attempt = 0; attempt < 60; attempt++) {
    const pool = [];
    for (let i = 0; i < hands.length; i++) for (let k = 0; k < hands[i].length; k++) pool.push(hands[i][k]);
    for (let k = 0; k < state.deck.length; k++) pool.push(state.deck[k]);
    shuffle(pool);
    const trial = hands.map(() => []);
    const per = hands[0].length;
    for (let r = 0; r < per; r++)
      for (let i = 0; i < trial.length; i++) trial[i].push(pool.pop());
    let score = 0;
    for (let i = 0; i < trial.length; i++) score += handFairnessScore(trial[i]);
    if (score < bestScore) { bestScore = score; best = { trial, rest: pool }; }
    if (score === 0) break;
  }
  if (best) {
    for (let i = 0; i < hands.length; i++) state.players[i].hand = best.trial[i];
    state.deck = best.rest;
  }
}

function dealHands(state) {
  // A deal is all-or-nothing: exactly 4 cards to EVERY player, or no deal
  // at all. The old partial deal is what froze matches after a carried
  // burned Komi: that round plays from 51 cards (the Komi is alone on the
  // floor), so the deck ran out mid-deal, one seat came up short, ran out
  // of cards first, and the turn landed on an empty hand with no way to
  // play. Now a carried round deals 48/44/… and when fewer than a full
  // deal remains (exactly 3 cards), those cards simply stay undealt and
  // maybeRedeal ends the round instead.
  const need = 4 * state.players.length;
  if (state.deck.length < need) return false;
  for (let r = 0; r < 4; r++)
    for (let i = 0; i < state.players.length; i++)
      state.players[i].hand.push(state.deck.pop());
  validateDeal(state);
  return true;
}

// returns 'continue' | 'over'
function maybeRedeal(state) {
  const allEmpty = state.players.every((p) => p.hand.length === 0);
  if (allEmpty) {
    if (dealHands(state)) return "continue";
    return "over";
  }
  return "continue";
}

const MATCH_TARGETS = [50, 100, 150, 200];
function newMatch(playerNames, target) {
  return {
    deck: [], floor: [], seen: {},
    players: playerNames.map((name) => ({ name, hand: [], cap: [], basra: 0, basraPts: 0, total: 0 })),
    round: 0, turn: 0, lastCapturer: -1, lastPlayedId: -1, komiTrap: false, over: false,
    target: MATCH_TARGETS.includes(target) ? target : 100,
  };
}

function startRound(state) {
  state.round++;
  state.deck = shuffle(makeDeck());
  state.floor = [];
  state.players.forEach((p) => { p.hand = []; p.cap = []; p.basra = 0; p.basraPts = 0; });
  state.lastCapturer = -1; state.lastPlayedId = -1; state.over = false;
  if (state.komiTrap) {
    for (let ki = 0; ki < state.deck.length; ki++) {
      if (isKomi(state.deck[ki])) { state.floor.push(state.deck.splice(ki, 1)[0]); break; }
    }
  } else {
    dealOpeningFloor(state);
  }
  state.seen = {};
  state.floor.forEach((c) => { state.seen[c.id] = true; });
  dealHands(state);
  state.turn = (state.round - 1) % state.players.length;
}

// Resolve one play. picks = array of floor card ids for a manual
// «اقترح أكلة» selection, or null for a normal (double-click) play.
// Returns { ok:true, event } or { ok:false, error, code }.
function resolvePlay(state, p, cardId, picks) {
  const hand = state.players[p].hand;
  const idx = hand.findIndex((c) => c.id === cardId);
  if (idx < 0) return { ok: false, code: "no-card", error: "الورقة دي مش في إيدك." };
  const card = hand[idx];
  let capture = null;

  if (komiTrapActive(state)) {
    capture = state.floor.slice(); // any card takes the burned Komi
  } else {
    const forced = forcedCards(hand, state.floor);
    if (forced.length) {
      if (!forced.some((f) => f.id === card.id))
        return { ok: false, code: "forced", error: "مقفول عليك! دي بصرة إجباري — لازم تلعب الورقة المضيئة وتشيل البصرة." };
      capture = state.floor.slice();
    } else if (picks && picks.length) {
      // Reject malformed manual picks BEFORE any state change: every pick
      // must be an integer id, and no id may repeat — a duplicated id made
      // the capture loop count one floor card twice (audit C2).
      const seenPicks = new Set();
      for (const id of picks) {
        if (!Number.isInteger(id) || seenPicks.has(id))
          return { ok: false, code: "bad-pick", error: "اختيار غير صحيح: كل ورقة من الأرض بتتختار مرة واحدة بس." };
        seenPicks.add(id);
      }
      const picked = [];
      for (const id of picks) {
        const fc = state.floor.find((c) => c.id === id);
        if (!fc) return { ok: false, code: "bad-pick", error: "في ورقة من اللي اخترتها مش على الأرض." };
        picked.push(fc);
      }
      if (!validCapture(card, picked, state.floor))
        return { ok: false, code: "invalid", error: "الأكلة دي مش صح للورقة دي: الورق المختار لازم مجموعه — أو مجموعات منه — يساوي قيمة ورقتك بالظبط، أو يكون كله من نفس رتبتها." };
      const left = leftoverGroup(state.floor, card, picked);
      if (left)
        return { ok: false, code: "leftover", error: "⛔ غير مسموح! لسه على الأرض مجموعة تانية بتتاكل بنفس الورقة وانت ما اخترتهاش — الأكلة لازم تاخد كل المجموعات، مفيش انتقاء." };
      capture = picked;
    } else if (isSweeper(card)) {
      if (state.floor.length) capture = state.floor.slice();
      else if (!canBurnSweeper(state, p, card))
        return { ok: false, code: "burn", error: "الحرق ممنوع دلوقتي: الورقة دي ما تتحرقش على أرض فاضية إلا في آخر ورقك (والكومي يتحرق قبل الولد)." };
      else capture = null; // legal burn
    } else {
      capture = suggestCapture(card, state.floor);
    }
  }

  // ---- execute, mirroring the client's doPlay ----
  hand.splice(idx, 1);
  state.lastPlayedId = card.id;
  if (state.seen) state.seen[card.id] = true;
  const wasTrap = komiTrapActive(state);
  if (wasTrap) { capture = state.floor.slice(); state.komiTrap = false; }

  const event = { player: p, card, kind: "trail", captured: 0, isBasra: false, basraPts: 0, wasTrap };
  if (capture && capture.length) {
    // Basra scoring (corrected by rashed, 2026-11-29): a Jack sweep is ordinary
    // cards (0) — the only Jack Basra is the lone-floor-Jack mirror taken by a
    // Jack (30). A Komi sweep of a floor holding a Jack plus other cards is
    // ordinary too (a Basra must be made by the numbers). The burnt-Komi trap
    // stays a forced Basra: 10, or 30 when taken with a Jack.
    let basraPts = 0;
    if (wasTrap) {
      basraPts = isJack(card) ? 30 : 10;
    } else if (isJack(card)) {
      basraPts = state.floor.length === 1 && isJack(state.floor[0]) ? 30 : 0;
    } else if (isKomi(card)) {
      const hasJack = state.floor.some((fc) => isJack(fc));
      if (!(hasJack && state.floor.length > 1) && capture.length === state.floor.length && isBasraAble(state.floor)) basraPts = 10;
    } else if (capture.length === state.floor.length && isBasraAble(state.floor)) {
      basraPts = 10;
    }
    const isBasra = basraPts > 0;
    capture.forEach((fc) => {
      const fi = state.floor.indexOf(fc);
      if (fi >= 0) state.floor.splice(fi, 1);
      state.players[p].cap.push(fc);
    });
    state.players[p].cap.push(card);
    state.lastCapturer = p;
    event.kind = "capture";
    event.captured = capture.length;
    if (isBasra) {
      state.players[p].basra++;
      state.players[p].basraPts += basraPts;
      event.isBasra = true;
      event.basraPts = basraPts;
    }
  } else {
    state.floor.push(card);
    if (isKomi(card)) { state.komiTrap = true; event.kind = "burn-komi"; }
    else if (isJack(card)) event.kind = "burn-jack";
  }

  const st = maybeRedeal(state);
  if (st === "over") {
    const summary = finishRound(state);
    return { ok: true, event, roundOver: summary };
  }
  // Turn-advance safeguard: never hand the turn to a seat holding no
  // cards while anyone still holds cards — skip forward to the next seat
  // that can actually play. (With all-or-nothing deals every hand empties
  // together, so this is belt-and-braces against any future deal change.)
  let nt = (p + 1) % state.players.length;
  while (state.players[nt].hand.length === 0 && state.players.some((pl) => pl.hand.length > 0)) {
    nt = (nt + 1) % state.players.length;
  }
  state.turn = nt;
  return { ok: true, event };
}

function finishRound(state) {
  state.over = true;
  let leftoverTo = -1, leftoverCount = 0, komiCarried = false;
  if (state.floor.length) {
    let award = state.floor;
    if (state.komiTrap) {
      award = state.floor.filter((c) => !isKomi(c));
      komiCarried = true;
    }
    if (award.length && state.lastCapturer >= 0) {
      leftoverTo = state.lastCapturer;
      leftoverCount = award.length;
      award.forEach((c) => state.players[state.lastCapturer].cap.push(c));
    }
    state.floor = [];
  }
  const counts = state.players.map((p) => p.cap.length);
  const maxC = Math.max.apply(null, counts);
  const holders = counts.filter((n) => n === maxC).length;
  const roundPts = state.players.map((p, i) => p.basraPts + (holders === 1 && counts[i] === maxC && maxC > 0 ? 30 : 0));
  state.players.forEach((p, i) => { p.total += roundPts[i]; });
  const matchOver = state.players.some((p) => p.total >= (state.target || 100));
  let winner = -1;
  if (matchOver) {
    const minT = Math.min.apply(null, state.players.map((p) => p.total));
    const winners = state.players.map((p, i) => (p.total === minT ? i : -1)).filter((i) => i >= 0);
    winner = winners.length === 1 ? winners[0] : -2; // -2 = tie
  }
  return {
    round: state.round, counts, roundPts, basraPts: state.players.map((p) => p.basraPts),
    basras: state.players.map((p) => p.basra), totals: state.players.map((p) => p.total),
    leftoverTo, leftoverCount, komiCarried, matchOver, winner,
  };
}

module.exports = {
  RANKS, makeDeck, shuffle, isJack, isKomi, isSweeper, forcedCards, isBasraAble,
  komiTrapActive, newMatch, startRound, resolvePlay, finishRound,
  suggestCapture, canBurnSweeper, partitionable, sweepValues,
  dealHands, maybeRedeal, isFairHand, handFairnessScore, validateDeal,
};
