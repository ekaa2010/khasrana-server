"use strict";
// V158 H1 round-boundary protocol tests (server only; isolated server on a free port, no credentials,
// no production URL). Reproduces the sequences from the field report at phase roundOver:
// leave / socket close / duplicate / stale / legacy nextRound, host absent, rejoin at roundOver and playing,
// 2/3/4 seats incl. bot fill. Asserts exactly ONE next round starts and the match keeps moving.
const H = require("./v158-harness.js");
const { wait } = H;
let pass = 0, fail = 0;
const ok = (c, m, d) => { if (c) { pass++; console.log("PASS  " + m); } else { fail++; console.log("FAIL  " + m + (d ? " :: " + JSON.stringify(d) : "")); } };
const snap = (c) => { const s = c.state; return s ? { phase: s.phase, round: s.round, deck: s.deckCount, floor: s.floor.length, hand: (s.yourHand || []).length, turn: s.turn } : null; };

async function toRoundOver(url, names, opts, startOpts) {
  const cs = await H.makeRoom(url, names, opts);
  const live = cs.filter((c) => c);
  await H.pump(live, () => live.every((c) => c.state && c.state.phase === "roundOver"), 120000);
  return cs;
}
// progress = something on the table changed (a card was played) within `ms`
async function progresses(cs, ms) {
  const live = cs.filter((c) => !c.closed && c.state);
  const before = JSON.stringify(live.map((c) => [c.state.round, c.state.deckCount, c.state.floor.length, (c.state.yourHand || []).length, c.state.turn]));
  const t0 = Date.now(); let moved = false;
  while (Date.now() - t0 < ms && !moved) {
    for (const c of live) H.playIfTurn(c);
    await wait(40);
    moved = JSON.stringify(live.map((c) => [c.state.round, c.state.deckCount, c.state.floor.length, (c.state.yourHand || []).length, c.state.turn])) !== before;
  }
  return moved;
}
function maxRound(cs) { return Math.max.apply(null, cs.filter((c) => c.state).map((c) => c.state.round)); }

(async () => {
  const S = await H.spawnServer({ KHASRANA_GRACE_MS: "3000" });
  try {
    for (const variant of ["leave-then-next", "next-then-leave", "close-then-next", "duplicate-clicks", "stale-round-field", "legacy-no-round", "host-absent"]) {
      const cs = await toRoundOver(S.url, ["A", "B"], { target: 200, turnTime: 0 });
      const [A, B] = cs;
      ok(A.state.phase === "roundOver" && B.state.phase === "roundOver", "2P " + variant + ": both at roundOver round 1");
      const r1 = A.state.round;
      let sender = B;
      if (variant === "leave-then-next") { A.send({ t: "leave" }); await wait(250); B.send({ t: "nextRound", round: r1 }); }
      else if (variant === "next-then-leave") { B.send({ t: "nextRound", round: r1 }); A.send({ t: "leave" }); }
      else if (variant === "close-then-next") { A.ws.close(); await wait(250); B.send({ t: "nextRound", round: r1 }); }
      else if (variant === "duplicate-clicks") { for (let i = 0; i < 5; i++) { A.send({ t: "nextRound", round: r1 }); B.send({ t: "nextRound", round: r1 }); B.send({ t: "nextRound" }); } }
      else if (variant === "stale-round-field") {
        B.send({ t: "nextRound", round: r1 }); await wait(400);
        const afterFirst = maxRound(cs);
        B.send({ t: "nextRound", round: r1 }); A.send({ t: "nextRound", round: 99 }); await wait(500);
        ok(afterFirst === r1 + 1 && maxRound(cs) === r1 + 1, "2P stale-round-field: stale/mismatched round never starts another round", { afterFirst, now: maxRound(cs) });
      }
      else if (variant === "legacy-no-round") { A.send({ t: "nextRound" }); }
      else if (variant === "host-absent") { A.send({ t: "leave" }); await wait(250); sender = B; B.send({ t: "nextRound" }); }
      await wait(700);
      const s = snap(B);
      ok(s.phase === "playing" && s.round === r1 + 1, "2P " + variant + ": exactly one next round started", s);
      ok(s.hand === 4 && s.deck + s.floor + 4 * 2 <= 52 && s.deck > 0, "2P " + variant + ": legal fresh deal (4 cards, deck>0)", s);
      ok(await progresses(cs, 7000), "2P " + variant + ": match keeps moving (no empty-playing freeze)");
      ok(maxRound(cs) === r1 + 1, "2P " + variant + ": no second round started", { max: maxRound(cs) });
      cs.forEach((c) => { try { c.ws.close(); } catch { } });
      await wait(150);
    }
    // 3 and 4 seats (4 = 2 humans + 2 bots)
    for (const [label, names, bots] of [["3P", ["A", "B", "C"], false], ["4P-bots", ["A", "B"], true]]) {
      const A = await H.client(S.url, "A"); A.send({ t: "create", name: "A", size: label === "3P" ? 3 : 4, target: 200, turnTime: 0 }); await wait(250);
      const cs = [A];
      for (const n of names.slice(1)) { const c = await H.client(S.url, n); c.send({ t: "join", code: A.code, name: n }); cs.push(c); await wait(200); }
      A.send({ t: "start", bots }); await wait(500);
      await H.pump(cs, () => cs.every((c) => c.state && c.state.phase === "roundOver"), 150000);
      ok(cs.every((c) => c.state && c.state.phase === "roundOver"), label + ": reached roundOver");
      const r1 = A.state.round, host = A;
      host.send({ t: "leave" }); await wait(250);
      const next = cs[1];
      next.send({ t: "nextRound", round: r1 }); next.send({ t: "nextRound", round: r1 }); await wait(700);
      const s = snap(next);
      ok(s.phase === "playing" && s.round === r1 + 1, label + ": host left, remaining human starts exactly one next round", s);
      ok(await progresses(cs.slice(1), 9000), label + ": match keeps moving");
      ok(maxRound(cs.slice(1)) === r1 + 1, label + ": still one round", { max: maxRound(cs.slice(1)) });
      cs.forEach((c) => { try { c.ws.close(); } catch { } });
      await wait(150);
    }
    // all humans absent at roundOver, rejoin with tokens at roundOver, then at playing
    {
      const cs = await toRoundOver(S.url, ["A", "B"], { target: 200, turnTime: 0 });
      const [A, B] = cs; const r1 = A.state.round; const code = A.code;
      const tokA = A.token, tokB = B.token;
      A.ws.close(); B.ws.close(); await wait(400);
      const A2 = await H.client(S.url, "A"); A2.send({ t: "rejoin", code, token: tokA }); await wait(500);
      ok(A2.state && A2.state.phase === "roundOver" && A2.state.round === r1 && !!A2.state.roundSummary, "rejoin at roundOver restores the summary state (not an empty table)", snap(A2));
      A2.send({ t: "nextRound", round: r1 }); await wait(600);
      ok(A2.state.phase === "playing" && A2.state.round === r1 + 1, "after rejoin the next-round request works (host/either seat)", snap(A2));
      const B2 = await H.client(S.url, "B"); B2.send({ t: "rejoin", code, token: tokB }); await wait(500);
      ok(B2.state && B2.state.phase === "playing" && B2.state.round === r1 + 1 && B2.state.yourHand.length > 0, "rejoin during playing: legal hand restored", snap(B2));
      ok(await progresses([A2, B2], 6000), "rejoined room keeps moving");
      [A2, B2].forEach((c) => { try { c.ws.close(); } catch { } });
    }
  } finally { S.stop(); }
  console.log("test-v158-roundboundary: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
