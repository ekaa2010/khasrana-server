"use strict";
// خسرانة — computer players for online rooms.
// A faithful port of the client's AI (same scoring, same difficulty levels:
// easy / medium / hard / pro). The bot only CHOOSES which card to play;
// the engine's resolvePlay executes it exactly like a human's play.
const engine = require("./engine");
const { isJack, isKomi, isSweeper } = engine;
const CARD_DEFS = engine.makeDeck();

function cheapestSacrifice(hand) {
  let sac = null, best = Infinity;
  hand.forEach((c) => {
    const cost = isJack(c) ? 99 : (c.value === null ? 5 : c.value) + Math.random();
    if (cost < best) { best = cost; sac = c; }
  });
  return sac;
}

function holdProb(state, aiIdx, V) {
  const next = state.players[(aiIdx + 1) % state.players.length];
  const h = next.hand.length;
  if (!h) return 0;
  const inHand = {};
  state.players[aiIdx].hand.forEach((c) => { inHand[c.id] = true; });
  let N = 0, k = 0;
  for (let id = 0; id < 52; id++) {
    if ((state.seen && state.seen[id]) || inHand[id]) continue;
    N++;
    const d = CARD_DEFS[id];
    if (d.value === V || isKomi(d)) k++;
  }
  if (!N || !k) return 0;
  return 1 - Math.pow(1 - k / N, h);
}

// Basra points a capture would actually score under the corrected rules
// (rashed, 2026-11-29) — mirrors engine.resolvePlay exactly.
function basraPtsFor(state, card, sugg) {
  const floor = state.floor;
  if (!sugg || sugg.length !== floor.length) return 0;
  if (engine.komiTrapActive(state)) return isJack(card) ? 30 : 10;
  if (isJack(card)) return floor.length === 1 && isJack(floor[0]) ? 30 : 0;
  if (isKomi(card)) {
    const hasJack = floor.some((fc) => isJack(fc));
    if (hasJack && floor.length > 1) return 0;
    return engine.isBasraAble(floor) ? 10 : 0;
  }
  return engine.isBasraAble(floor) ? 10 : 0;
}

function scoreCapture(state, difficulty, pIdx, card, sugg) {
  const floor = state.floor;
  const bp = basraPtsFor(state, card, sugg);
  const isB = bp > 0;
  if (difficulty === "medium") {
    let mc = -sugg.length * 7 - 6;
    if (isB) mc -= bp === 30 ? 45 : 25;
    else if (isSweeper(card)) mc -= 4;
    return mc;
  }
  let cs = -sugg.length * 7 - 6;
  if (isB) cs -= bp === 30 ? 60 : 30;
  else if (isSweeper(card)) cs -= 6;
  if (engine.sweepValues(floor).length) cs += 11;
  const next = state.players[(pIdx + 1) % state.players.length];
  if (state.deck.length === 0 && next.hand.length <= 1) cs -= 10;
  if (difficulty === "pro") {
    const myC = state.players[pIdx].cap.length + sugg.length + 1;
    let maxOther = 0;
    state.players.forEach((q, qi) => { if (qi !== pIdx) maxOther = Math.max(maxOther, q.cap.length); });
    const endFactor = state.deck.length <= 14 ? 1 : 0.35;
    if (myC > maxOther) cs -= (myC - maxOther) * 3 * endFactor;
    if (state.deck.length === 0 && state.lastCapturer === pIdx) cs -= 6;
  }
  return cs;
}

function scoreTrail(state, difficulty, pIdx, card) {
  const floor = state.floor;
  if (difficulty !== "hard" && difficulty !== "pro") return Math.random() * 3;
  let s = Math.random() * 3;
  const nf = floor.concat(card);
  if (floor.length === 0) {
    if (isSweeper(card)) s += 26;
    else if (card.value === null) s += 8;
    else if (card.value >= 8) s += 3;
  } else {
    const traps = engine.sweepValues(nf);
    if (difficulty === "pro") {
      if (nf.length >= 2 && traps.length) {
        let prob = 0;
        for (let ti = 0; ti < traps.length; ti++) prob = Math.max(prob, holdProb(state, pIdx, traps[ti]));
        s += prob > 0.05 ? 8 + 46 * prob : -6;
      }
    } else if (nf.length >= 2 && traps.length) s += 34 + nf.length * 2;
    if (card.value === null) s += 4;
  }
  return s;
}

// Returns the card id the bot plays, or null if no legal move exists.
function chooseCard(state, pIdx, difficulty) {
  if (state.over) return null;
  const hand = state.players[pIdx].hand;
  const floor = state.floor;
  if (!hand.length) return null;

  if (engine.komiTrapActive(state)) {
    const sac = difficulty === "easy" ? hand[Math.floor(Math.random() * hand.length)] : cheapestSacrifice(hand);
    return sac.id;
  }
  const forced = engine.forcedCards(hand, floor);
  if (forced.length) {
    // Cheapest forced Basra first — mirrors the client AI, which sorts by
    // captureBasraPts: a Komi/value forced take costs 10, while the
    // lone-Jack mirror taken by a Jack costs 30, so the 10 goes first.
    // The old sweeper-last tiebreak is kept for equal costs.
    forced.sort((a, b) =>
      (basraPtsFor(state, a, floor) - basraPtsFor(state, b, floor)) ||
      ((isSweeper(a) ? 1 : 0) - (isSweeper(b) ? 1 : 0)));
    return forced[0].id;
  }
  const options = [];
  for (let i = 0; i < hand.length; i++) {
    const card = hand[i];
    const sugg = engine.suggestCapture(card, floor);
    if (sugg && sugg.length) {
      options.push({ card, capture: sugg, score: difficulty === "easy" ? 0 : scoreCapture(state, difficulty, pIdx, card, sugg) });
    } else if (!(isSweeper(card) && !engine.canBurnSweeper(state, pIdx, card))) {
      let ts;
      if (difficulty === "easy") ts = 0;
      else if (difficulty === "medium") {
        ts = Math.random() * 3;
        if (!floor.length) {
          if (isSweeper(card)) ts += 20;
          else if (card.value === null) ts += 6;
          else if (card.value >= 8) ts += 2;
        } else if (card.value === null) ts += 3;
      } else ts = scoreTrail(state, difficulty, pIdx, card);
      options.push({ card, capture: null, score: ts });
    }
  }
  if (!options.length) return null;
  let pick;
  if (difficulty === "easy") {
    pick = options[Math.floor(Math.random() * options.length)];
  } else {
    options.sort((a, b) => b.score - a.score);
    pick = options[0];
    if (difficulty === "medium" && options.length > 1 && Math.random() < 0.12) pick = options[1];
  }
  return pick.card.id;
}

module.exports = { chooseCard };
