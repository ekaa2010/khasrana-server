"use strict";
const E = require("./engine.js");
const deck = E.makeDeck();
const card = (rank, suit) => deck.find(c => c.rank === rank && c.suit === suit);
let pass = 0, fail = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); cond ? pass++ : fail++; };
function setup(p0hand, p1hand, floor) {
  const s = E.newMatch(["أ","ب"]); E.startRound(s);
  s.players[0].hand = p0hand; s.players[1].hand = p1hand;
  s.floor = floor; s.turn = 0; s.lastCapturer = -1; s.deck = [];
  s.players.forEach(p => { p.cap = []; p.basra = 0; p.basraPts = 0; });
  return s;
}
// 1. Jack sweeps lone 9 -> ordinary, 0
let s = setup([card("J",0)], [card("5",1)], [card("9",2)]);
let r = E.resolvePlay(s, 0, card("J",0).id, null);
ok(r.event.kind === "capture" && !r.event.isBasra && r.event.basraPts === 0 && s.players[0].cap.length === 2, "J sweeps lone 9 = ordinary 0");
// 2. Jack sweeps lone King -> ordinary, 0
s = setup([card("J",0)], [card("5",1)], [card("K",2)]);
r = E.resolvePlay(s, 0, card("J",0).id, null);
ok(r.event.kind === "capture" && !r.event.isBasra && r.event.basraPts === 0, "J sweeps lone K = ordinary 0");
// 3. Jack sweeps [J,5,3] -> ordinary, 0
s = setup([card("J",0)], [card("5",1)], [card("J",1), card("5",2), card("3",3)]);
r = E.resolvePlay(s, 0, card("J",0).id, null);
ok(r.event.kind === "capture" && !r.event.isBasra && r.event.basraPts === 0 && s.players[0].cap.length === 4, "J sweeps J+5+3 = ordinary 0");
// 4. Mirror: Jack takes lone floor Jack -> Basra 30
s = setup([card("J",0)], [card("5",1)], [card("J",2)]);
r = E.resolvePlay(s, 0, card("J",0).id, null);
ok(r.event.isBasra && r.event.basraPts === 30 && s.players[0].basra === 1, "J takes lone J = Basra 30");
// 5. Mirror is FORCED: hand [J,4], floor [J] -> playing the 4 is rejected
s = setup([card("J",0), card("4",1)], [card("5",1)], [card("J",2)]);
r = E.resolvePlay(s, 0, card("4",1).id, null);
ok(!r.ok && r.code === "forced", "lone J on floor forces the Jack");
// 6. Komi sweeps [J,5] -> ordinary, 0
s = setup([card("7",2)], [card("5",1)], [card("J",1), card("5",3)]);
r = E.resolvePlay(s, 0, card("7",2).id, null);
ok(r.event.kind === "capture" && !r.event.isBasra && r.event.basraPts === 0, "Komi sweeps J+5 = ordinary 0");
// 7. Komi takes [3,4] (value Basra) -> 10, and it was forced
s = setup([card("7",2), card("2",0)], [card("5",1)], [card("3",0), card("4",1)]);
r = E.resolvePlay(s, 0, card("2",0).id, null);
ok(!r.ok && r.code === "forced", "Komi forced on value-Basra floor");
r = E.resolvePlay(s, 0, card("7",2).id, null);
ok(r.event.isBasra && r.event.basraPts === 10, "Komi value Basra = 10");
// 8. Komi takes lone floor Jack -> Basra 10
s = setup([card("7",2)], [card("5",1)], [card("J",3)]);
r = E.resolvePlay(s, 0, card("7",2).id, null);
ok(r.event.isBasra && r.event.basraPts === 10, "Komi takes lone J = Basra 10");
// 9. Komi takes lone Queen -> Basra 10 (old face rule intact)
s = setup([card("7",2)], [card("5",1)], [card("Q",3)]);
r = E.resolvePlay(s, 0, card("7",2).id, null);
ok(r.event.isBasra && r.event.basraPts === 10, "Komi takes lone Q = Basra 10");
// 10. Normal Basra: 8 takes 3+5 -> 10
s = setup([card("8",0)], [card("5",1)], [card("3",0), card("5",2)]);
r = E.resolvePlay(s, 0, card("8",0).id, null);
ok(r.event.isBasra && r.event.basraPts === 10, "8 takes 3+5 = Basra 10");
// 11. Q takes lone Q -> Basra 10
s = setup([card("Q",0)], [card("5",1)], [card("Q",2)]);
r = E.resolvePlay(s, 0, card("Q",0).id, null);
ok(r.event.isBasra && r.event.basraPts === 10, "Q takes lone Q = Basra 10");
// 12. Jack sweeps [Q,K] -> ordinary 0
s = setup([card("J",0)], [card("5",1)], [card("Q",1), card("K",2)]);
r = E.resolvePlay(s, 0, card("J",0).id, null);
ok(r.event.kind === "capture" && !r.event.isBasra, "J sweeps Q+K = ordinary 0");
// 13. Burnt-Komi trap: victim plays a plain card -> forced Basra 10
s = setup([card("3",0)], [card("5",1)], [card("7",2)]);
s.komiTrap = true;
r = E.resolvePlay(s, 0, card("3",0).id, null);
ok(r.event.isBasra && r.event.basraPts === 10 && r.event.wasTrap, "burnt-Komi trap with plain card = 10");
// 14. Burnt-Komi trap: victim plays Jack -> 30
s = setup([card("J",0)], [card("5",1)], [card("7",2)]);
s.komiTrap = true;
r = E.resolvePlay(s, 0, card("J",0).id, null);
ok(r.event.isBasra && r.event.basraPts === 30 && r.event.wasTrap, "burnt-Komi trap with Jack = 30");
// 15. Round end: tie on most cards -> nobody gets 30; basra pts stand
let s3 = E.newMatch(["أ","ب"]); E.startRound(s3);
s3.players[0].cap = [card("2",0),card("3",0)]; s3.players[0].basraPts = 10;
s3.players[1].cap = [card("2",1),card("3",1)]; s3.players[1].basraPts = 0;
s3.floor = []; s3.lastCapturer = 0;
let sum = E.finishRound(s3);
ok(sum.roundPts[0] === 10 && sum.roundPts[1] === 0, "most-cards tie = no +30");
// 16. Round end: unique most cards +30 on top of a Basra 10 = 40
s3 = E.newMatch(["أ","ب"]); E.startRound(s3);
s3.players[0].cap = [card("2",0),card("3",0),card("4",0)]; s3.players[0].basraPts = 10;
s3.players[1].cap = [card("2",1)];
s3.floor = []; s3.lastCapturer = 0;
sum = E.finishRound(s3);
ok(sum.roundPts[0] === 40 && sum.roundPts[1] === 0, "unique most cards +30 stacks with Basra 10");
console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
