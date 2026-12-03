"use strict";
// Test: per-turn clock — if a human does not play in time, the computer plays for them.
const WebSocket = require("ws");
const URL = process.env.TEST_URL || "ws://localhost:8080";
const opts = process.env.TEST_URL ? { agent: new (require("https-proxy-agent").HttpsProxyAgent)(process.env.https_proxy || process.env.HTTPS_PROXY) } : {};
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL, opts);
    const c = { name, ws, seat: -1, code: null, lobby: null, state: null };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.code = m.code; }
      if (m.t === "lobby") c.lobby = m;
      if (m.t === "state") c.state = m;
    });
    ws.on("open", () => resolve(c));
  });
}

async function main() {
  const A = await client("ساكت");
  A.ws.send(JSON.stringify({ t: "create", name: "ساكت", size: 2, turnTime: 10 }));
  await wait(400);
  ok(A.lobby && A.lobby.turnTime === 10, "lobby carries the chosen turn time (10s)");

  const B = await client("شاهد");
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "شاهد" }));
  await wait(300);
  A.ws.send(JSON.stringify({ t: "start" }));
  await wait(600);
  ok(A.state && A.state.phase === "playing", "match started");
  ok(A.state.turnTime === 10, "state carries turnTime");
  ok(typeof A.state.turnEndsIn === "number" && A.state.turnEndsIn > 0 && A.state.turnEndsIn <= 10000, "state carries a live countdown (" + A.state.turnEndsIn + "ms)");

  const firstTurn = A.state.turn;
  const floorBefore = A.state.floor.length;
  const capBefore = A.state.players.map((p) => p.capCount).join(",");
  // NOBODY plays. The clock must play for the current player after ~10s.
  const t0 = Date.now();
  let moved = false;
  while (Date.now() - t0 < 16000) {
    await wait(250);
    if (!A.state) continue;
    const capNow = A.state.players.map((p) => p.capCount).join(",");
    if (A.state.turn !== firstTurn || A.state.floor.length !== floorBefore || capNow !== capBefore) { moved = true; break; }
  }
  ok(moved, "after the clock ran out, a move was played automatically");
  console.log(failures === 0 ? "\nALL TIMER TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 40000);
main();
