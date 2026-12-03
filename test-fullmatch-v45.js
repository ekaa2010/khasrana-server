"use strict";
// Full bot-vs-bot matches on the patched engine at every difficulty.
const E = require("./engine.js");
const bot = require("./bot.js");
let done = 0;
for (const diff of ["easy","medium","hard","pro"]) {
  for (let g = 0; g < 3; g++) {
    const s = E.newMatch(["بوت1","بوت2","بوت3"].slice(0, 2 + (g % 2)));
    E.startRound(s);
    let guard = 0;
    while (!s.over && guard++ < 5000) {
      const p = s.turn;
      const mv = bot.chooseCard(s, p, diff);
      if (mv === null || mv === undefined) throw new Error("bot returned no move (" + diff + ")");
      const r = E.resolvePlay(s, p, mv, null);
      if (!r.ok) throw new Error("illegal bot move (" + diff + "): " + r.error);
      if (r.roundOver && !r.roundOver.matchOver) E.startRound(s);
    }
    if (!s.over) throw new Error("match did not finish (" + diff + ")");
    done++;
  }
}
console.log("FULL-MATCH SIMS PASS:", done, "matches completed");
