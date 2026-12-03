// v53: selectable match target (50/100/150/200, default 100) — engine-level checks.
const E = require("./engine");
let pass = 0, fail = 0;
function chk(name, cond) { if (cond) { pass++; } else { fail++; console.log("FAIL:", name); } }

function rig(target, totals, basraPts, caps) {
  const s = E.newMatch(["A", "B"], target);
  s.players.forEach((p, i) => {
    p.total = totals[i];
    p.basraPts = basraPts[i];
    p.cap = new Array(caps[i]).fill({ id: 100 + i });
  });
  s.floor = [];
  s.lastCapturer = -1;
  return s;
}

// target stored + validated
chk("target 50 stored", E.newMatch(["A", "B"], 50).target === 50);
chk("target 150 stored", E.newMatch(["A", "B"], 150).target === 150);
chk("target 200 stored", E.newMatch(["A", "B"], 200).target === 200);
chk("invalid target -> 100", E.newMatch(["A", "B"], 999).target === 100);
chk("missing target -> 100", E.newMatch(["A", "B"]).target === 100);

// A reaches 45+10+30(most cards)=85: over at target 50, NOT over at target 100? (85<100 -> not over), over at default
let r = E.finishRound(rig(50, [45, 0], [10, 0], [3, 0]));
chk("85 ends match at target 50", r.matchOver === true && r.totals[0] === 85);
r = E.finishRound(rig(100, [45, 0], [10, 0], [3, 0]));
chk("85 does NOT end match at target 100", r.matchOver === false);
r = E.finishRound(rig(200, [90, 0], [10, 0], [3, 0])); // 90+40=130
chk("130 does NOT end match at target 200", r.matchOver === false && r.totals[0] === 130);
r = E.finishRound(rig(undefined, [90, 0], [10, 0], [3, 0])); // default 100
chk("130 ends match at default target", r.matchOver === true);
r = E.finishRound(rig(150, [120, 0], [10, 0], [3, 0])); // 120+40=160
chk("160 ends match at target 150", r.matchOver === true);
chk("winner is lowest total", r.winner === 1);

console.log(`target-v53: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
