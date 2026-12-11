"use strict";
// V157 H1: the immutable outcome the server freezes into room.summary.recording
// must equal, seat by seat, what recordMatchForSeat actually records (win/loss/
// tie, or no record at all for a sub-75% departure), for 2/3/4 seats, ties,
// departures on either side of the 75% line, and a seat still inside grace.
// A stub Supabase captures the real record_match calls. Run: node test-v157-outcome.js
const http = require("http");
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL  " + l + (x ? "  " + x : "")); } };
const calls = [];
const stub = http.createServer((req, res) => {
  const ch = []; req.on("data", (c) => ch.push(c)); req.on("end", () => {
    let b = null; try { b = JSON.parse(Buffer.concat(ch).toString()); } catch { }
    res.setHeader("content-type", "application/json");
    if (req.url.includes("/rpc/record_match") && req.method === "POST") {
      if (b && b.p_match_key !== "__probe__") calls.push(b);
      if (b && !["win", "loss", "tie"].includes(b.p_result)) { res.statusCode = 400; res.end("{}"); return; }
      res.end('"recorded"'); return;
    }
    res.statusCode = 404; res.end("{}");
  });
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  process.env.SUPABASE_SERVICE_KEY = "service-test-key"; process.env.KHASRANA_SB_URL = "http://127.0.0.1:" + stub.address().port;
  process.env.KHASRANA_OUTBOX_PATH = require("path").join(require("os").tmpdir(), "v157o-ob-" + process.pid + ".jsonl");
  process.env.KHASRANA_DEADLETTER_PATH = require("path").join(require("os").tmpdir(), "v157o-dl-" + process.pid + ".jsonl");
  const srv = require("./server.js");
  const mkSeat = (i, o) => Object.assign({ name: "P" + i, userId: "u" + i, bot: false, departed: false, departedProgress: null, connected: true }, o || {});
  // [label, seats(override per seat), totals, expected results]  (expected written by hand from the owner's rule)
  const N = null, S = (o) => o;
  const cases = [
    ["2 seats, normal win/loss", [N, N], [30, 60], ["win", "loss"]],
    ["2 seats, tie", [N, N], [40, 40], ["tie", "tie"]],
    ["3 seats, normal", [N, N, N], [90, 20, 55], ["loss", "win", "loss"]],
    ["3 seats, tie at the minimum only", [N, N, N], [30, 30, 80], ["tie", "tie", "loss"]],
    ["3 seats, three-way tie", [N, N, N], [50, 50, 50], ["tie", "tie", "tie"]],
    ["4 seats, normal", [N, N, N, N], [70, 100, 25, 60], ["loss", "loss", "win", "loss"]],
    ["4 seats, tie of two at the minimum", [N, N, N, N], [25, 25, 70, 99], ["tie", "tie", "loss", "loss"]],
    ["2 seats, leaver at 40% with the LOWEST score: skipped, finisher wins", [S({ departed: true, departedProgress: 0.4 }), N], [10, 60], ["skip", "win"]],
    ["2 seats, leaver at 74.9%: skipped", [S({ departed: true, departedProgress: 0.749 }), N], [10, 60], ["skip", "win"]],
    ["2 seats, leaver at exactly 75% with the lowest score: forced LOSS, finisher wins", [S({ departed: true, departedProgress: 0.75 }), N], [10, 60], ["loss", "win"]],
    ["2 seats, leaver at 90% with lowest score: forced loss", [N, S({ departed: true, departedProgress: 0.9 })], [60, 10], ["win", "loss"]],
    ["3 seats, leaver below 75% + finisher tie", [S({ departed: true, departedProgress: 0.2 }), N, N], [5, 40, 40], ["skip", "tie", "tie"]],
    ["3 seats, leaver at/above 75% + finisher tie (leaver forced loss)", [S({ departed: true, departedProgress: 0.8 }), N, N], [5, 40, 40], ["loss", "tie", "tie"]],
    ["4 seats, two leavers (one skip, one loss), two finishers", [S({ departed: true, departedProgress: 0.1 }), S({ departed: true, departedProgress: 0.8 }), N, N], [10, 20, 55, 70], ["skip", "loss", "win", "loss"]],
    ["seat still inside grace when the match ends (not departed): plain finisher", [S({ connected: false, departed: false, dcAt: Date.now() }), N], [10, 60], ["win", "loss"]],
    ["guest seat (no account): outcome has a result but nothing is recorded", [S({ userId: null }), N], [10, 60], ["win", "loss"]],
  ];
  let key = 0;
  for (const [label, over, totals, want] of cases) {
    calls.length = 0;
    const room = { code: "TEST" + key, matchKey: "mk-" + (++key), seats: over.map((o, i) => mkSeat(i, o)), summary: { totals: totals.slice(), matchOver: true } };
    const plan = srv.recordingPlan(room, totals);
    const before = JSON.stringify(plan);
    srv.recordFinishedMatch(room, totals);
    await wait(250);
    const out = room.summary.recording;
    ok(out && Array.isArray(out.results) && out.results.length === room.seats.length, label + ": summary.recording present");
    ok(out && JSON.stringify(out.results) === JSON.stringify(want), label + ": outcome results " + JSON.stringify(out && out.results) + " == expected " + JSON.stringify(want));
    ok(JSON.stringify(plan) === before, label + ": plan not mutated by outcome");
    // outcome == what the recorder really wrote
    room.seats.forEach((s, i) => {
      const rec = calls.filter((c) => c.p_user_id === s.userId);
      if (!s.userId) { ok(rec.length === 0, label + ": guest seat " + i + " writes nothing"); return; }
      if (out.results[i] === "skip") ok(rec.length === 0, label + ": seat " + i + " skipped -> no record call");
      else ok(rec.length === 1 && rec[0].p_result === out.results[i], label + ": seat " + i + " recorded " + (rec[0] && rec[0].p_result) + " == outcome " + out.results[i]);
    });
    ok(calls.every((c) => c.p_match_key === room.matchKey), label + ": every call carries the single match key");
    ok(out.departureAdjusted === room.seats.some((s) => s.departed), label + ": departureAdjusted flag");
    ok(out.winnerSeat === plan.winnerSeat, label + ": winnerSeat equals the plan's");
  }
  // second call for the same room is NOT possible through applyPlay (room.recorded) - assert the helper is pure
  const r1 = srv.recordingOutcome({ seats: [mkSeat(0), mkSeat(1)] }, [10, 20], srv.recordingPlan({ seats: [mkSeat(0), mkSeat(1)] }, [10, 20]));
  const r2 = srv.recordingOutcome({ seats: [mkSeat(0), mkSeat(1)] }, [10, 20], srv.recordingPlan({ seats: [mkSeat(0), mkSeat(1)] }, [10, 20]));
  ok(JSON.stringify(r1) === JSON.stringify(r2), "recordingOutcome is a pure function");
  console.log("test-v157-outcome: " + pass + " passed, " + fail + " failed");
  stub.close(); process.exit(fail ? 1 : 0);
})();
