"use strict";
// Test: chosen avatars travel with seats, and movie-quote emotes relay.
const WebSocket = require("ws");
const URL = process.env.TEST_URL || "ws://localhost:8080";
const opts = process.env.TEST_URL ? { agent: new (require("https-proxy-agent").HttpsProxyAgent)(process.env.https_proxy || process.env.HTTPS_PROXY) } : {};
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL, opts);
    const c = { name, ws, seat: -1, code: null, lobby: null, state: null, emotes: [] };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.code = m.code; }
      if (m.t === "lobby") c.lobby = m;
      if (m.t === "state") c.state = m;
      if (m.t === "emote") c.emotes.push(m);
    });
    ws.on("open", () => resolve(c));
  });
}

async function main() {
  const A = await client("المعلم");
  A.ws.send(JSON.stringify({ t: "create", name: "المعلم", size: 2, avatar: "princess" }));
  await wait(400);
  const B = await client("الباشا");
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "الباشا", avatar: "hanem" }));
  await wait(400);
  ok(B.lobby && B.lobby.seats[0].avatar === "princess", "guest sees the host's chosen avatar in the lobby");
  ok(B.lobby && B.lobby.seats[1].avatar === "hanem", "host sees the guest's chosen avatar in the lobby");

  B.ws.send(JSON.stringify({ t: "emote", id: "ef_baba" }));
  await wait(400);
  ok(A.emotes.some((e) => e.id === "ef_baba" && e.seat === 1), "movie-quote emote relays like the others");

  A.ws.send(JSON.stringify({ t: "start" }));
  await wait(500);
  ok(A.state && A.state.players[1].avatar === "hanem", "avatars ride along in game state");

  console.log(failures === 0 ? "\nALL SOCIAL2 TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 30000);
main();
