"use strict";
// Test: the room host's table/card theme is shared with everyone in the room.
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
  const A = await client("المضيف");
  A.ws.send(JSON.stringify({ t: "create", name: "المضيف", size: 2, theme: { table: "t3", cards: "c5" } }));
  await wait(400);
  ok(A.lobby && A.lobby.theme && A.lobby.theme.table === "t3" && A.lobby.theme.cards === "c5", "host theme stored at create");

  const B = await client("الضيف");
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "الضيف" }));
  await wait(400);
  ok(B.lobby && B.lobby.theme && B.lobby.theme.table === "t3" && B.lobby.theme.cards === "c5", "guest receives the host theme in the lobby");

  B.ws.send(JSON.stringify({ t: "theme", theme: { table: "t9", cards: "c9" } }));
  await wait(300);
  ok(A.lobby.theme.table === "t3", "a guest cannot change the room theme");

  A.ws.send(JSON.stringify({ t: "theme", theme: { table: "t7", cards: "c2" } }));
  await wait(300);
  ok(B.lobby && B.lobby.theme.table === "t7" && B.lobby.theme.cards === "c2", "host theme change reaches the guest live");

  A.ws.send(JSON.stringify({ t: "start" }));
  await wait(500);
  ok(A.state && A.state.theme && A.state.theme.table === "t7", "theme rides along in game state");
  ok(B.state && B.state.theme && B.state.theme.cards === "c2", "guest state carries the theme too");

  A.ws.send(JSON.stringify({ t: "theme", theme: { table: "t25", cards: "c25" } }));
  await wait(300);
  ok(B.state && B.state.theme.table === "t25" && B.state.theme.cards === "c25", "theme ids above 10 (t25/c25) are accepted and shared");

  A.ws.send(JSON.stringify({ t: "theme", theme: { table: "bogus", cards: "c2" } }));
  await wait(300);
  ok(B.state.theme.table === "t1" && B.state.theme.cards === "c2", "an invalid theme half falls back to the default; the valid half is kept");

  // --- v126 new designs: t26/c26 (Rose Cafe) + t27/c27 (Carnival) ---
  A.ws.send(JSON.stringify({ t: "theme", theme: { table: "t26", cards: "c26" } }));
  await wait(300);
  ok(B.state && B.state.theme.table === "t26" && B.state.theme.cards === "c26", "v126 Rose Cafe ids (t26/c26) are accepted and shared");

  A.ws.send(JSON.stringify({ t: "theme", theme: { table: "t27", cards: "c27" } }));
  await wait(300);
  ok(B.state && B.state.theme.table === "t27" && B.state.theme.cards === "c27", "v126 Carnival ids (t27/c27) are accepted and shared");

  A.ws.send(JSON.stringify({ t: "theme", theme: { table: "t28", cards: "c28" } }));
  await wait(300);
  ok(B.state && B.state.theme.table === "t1" && B.state.theme.cards === "c1", "ids above the v126 cap (t28/c28) fall back to the defaults");

  A.ws.send(JSON.stringify({ t: "theme", theme: { table: "t27", cards: "c99" } }));
  await wait(300);
  ok(B.state && B.state.theme.table === "t27" && B.state.theme.cards === "c1", "mixed validity: t27 kept, c99 falls back (per-half independence)");

  console.log(failures === 0 ? "\nALL THEME TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 30000);
main();
