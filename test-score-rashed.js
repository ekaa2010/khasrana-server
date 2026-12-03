"use strict";
const E = require("./engine.js");
const deck = E.makeDeck();
const card = (rank, suit) => deck.find(c => c.rank === rank && c.suit === suit);
// T1: lone 9 on floor, play a Jack
let s = E.newMatch(["أ","ب"]); E.startRound(s);
const J = card("J",0), nine = card("9",2), five = card("5",1);
s.players[0].hand = [J]; s.players[1].hand = [five];
s.floor = [nine]; s.turn = 0; s.lastCapturer = -1; s.deck = [];
let r = E.resolvePlay(s, 0, J.id, null);
console.log("T1 jack-takes-lone-9:", JSON.stringify({kind:r.event.kind, isBasra:r.event.isBasra, basraPts:r.event.basraPts, cap0:s.players[0].cap.length, basraPtsTotal:s.players[0].basraPts}));
// T3: round end - leftovers to last capturer BEFORE most-cards count; basra 10 + most 30
let s3 = E.newMatch(["أ","ب"]); E.startRound(s3);
s3.players[0].cap = [card("2",0),card("3",0),card("4",0)]; s3.players[0].basraPts = 10; s3.players[0].basra = 1;
s3.players[1].cap = [card("2",1),card("3",1)];
s3.floor = [card("5",0),card("6",0),card("7",0),card("8",0),card("9",0),card("10",0),card("Q",0),card("K",0),card("5",2),card("6",2)];
s3.lastCapturer = 1;
let sum = E.finishRound(s3);
console.log("T3 round-end:", JSON.stringify({counts:sum.counts, roundPts:sum.roundPts, leftoverTo:sum.leftoverTo, leftoverCount:sum.leftoverCount}));
