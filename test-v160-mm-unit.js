// V160 matchmaker unit checks: departure-skip never rated, RPC failure safe, division boundaries, rated only once.
"use strict";
const { createMatchmaker, division } = require("./matchmaking.js");
let pass = 0, fail = 0;
function ok(c, n) { if (c) { pass++; console.log("  ok  " + n); } else { fail++; console.log("  FAIL " + n); } }
(async () => {
  process.env.MM_RANKED_ENABLED = "1";
  let calls = [], mode = "ok";
  global.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body || "{}") }); if (mode === "down") throw new Error("ECONNREFUSED"); if (mode === "500") return { ok: false, status: 500, json: async () => null };
    return { ok: true, status: 200, json: async () => ({ rated: true, a: { before: 1000, after: 1020, delta: 20, games: 1 }, b: { before: 1000, after: 980, delta: -20, games: 1 } }) }; };
  const sent = [];
  const mm = createMatchmaker({ rooms: new Map(), newCode: () => "ABCD", newToken: () => "t" + Math.random(), cleanName: (x) => x, cleanAvatar: (x) => x, cleanTurnTime: (x) => x, cleanTheme: (x) => x, validateToken: async () => null, send: (ws, m) => sent.push([ws.id, m]), sbUrl: "http://sb", serviceKey: "k", startMatch: () => {}, matchStartBlocked: () => false });
  const wsA = { id: "A", readyState: 1 }, wsB = { id: "B", readyState: 1 };
  const room = (key) => ({ matchKey: key, mm: { ranked: true, uids: ["ua", "ub"], rated: false, firstMatchKey: null }, seats: [{ userId: "ua", ws: wsA }, { userId: "ub", ws: wsB }] });
  let r = room("m1"); await mm.onMatchEnd(r, ["skip", "win"]);
  ok(calls.length === 0, "departure before 75% (skip) -> no rating RPC");
  ok(sent.length === 0, "departure before 75% -> no rating message");
  r = room("m2"); await mm.onMatchEnd(r, ["win", "loss"]);
  ok(calls.length === 1 && calls[0].body.p_result_a === "win" && calls[0].body.p_match_key === "m2", "normal ranked end -> one RPC with result + match key");
  ok(sent.filter((s) => s[1].status === "rating").length === 2, "both players get rating message");
  await mm.onMatchEnd(r, ["win", "loss"]);
  ok(calls.length === 1, "same room ending again -> not rated twice");
  r.matchKey = "m2b"; r.mm.rated = false; r.mm.firstMatchKey = "m2"; await mm.onMatchEnd(r, ["loss", "win"]);
  ok(calls.length === 1, "rematch in ranked room -> unrated");
  mode = "down"; r = room("m3"); let threw = false; try { await mm.onMatchEnd(r, ["tie", "tie"]); } catch { threw = true; }
  ok(!threw, "rating service unreachable -> no crash");
  mode = "500"; r = room("m4"); threw = false; try { await mm.onMatchEnd(r, ["tie", "tie"]); } catch { threw = true; }
  ok(!threw, "rating service HTTP 500 -> no crash");
  const q = { readyState: 1 }; r = { matchKey: "m5", mm: { ranked: false, uids: ["ua", "ub"] }, seats: [{ userId: "ua" }, { userId: "ub" }] }; const n0 = calls.length; await mm.onMatchEnd(r, ["win", "loss"]);
  ok(calls.length === n0, "quick match -> never rated");
  ok(division(899).name === "برونزي" && division(900).name === "فضي" && division(1100).name === "ذهبي" && division(1300).name === "بلاتيني" && division(1500).name === "ماسي" && division(1700).name === "أسطوري", "division boundaries");
  mm.stop && mm.stop();
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
