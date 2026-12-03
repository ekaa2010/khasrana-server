"use strict";
// Test: in-room chat messages and avatar emotes are relayed to everyone.
const WebSocket = require("ws");
const URL = process.env.TEST_URL || "ws://localhost:8080";
const opts = process.env.TEST_URL ? { agent: new (require("https-proxy-agent").HttpsProxyAgent)(process.env.https_proxy || process.env.HTTPS_PROXY) } : {};
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL, opts);
    const c = { name, ws, seat: -1, code: null, chats: [], emotes: [] };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.code = m.code; }
      if (m.t === "chat") c.chats.push(m);
      if (m.t === "emote") c.emotes.push(m);
    });
    ws.on("open", () => resolve(c));
  });
}

async function main() {
  const A = await client("راشد");
  A.ws.send(JSON.stringify({ t: "create", name: "راشد", size: 2 }));
  await wait(400);
  const B = await client("صاحب");
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "صاحب" }));
  await wait(400);

  A.ws.send(JSON.stringify({ t: "chat", text: "يلا بينا نلعب 😄" }));
  await wait(400);
  ok(B.chats.some((c) => c.text.includes("يلا بينا") && c.seat === 0 && c.name === "راشد"), "chat reaches the other player with name and seat");
  ok(A.chats.some((c) => c.text.includes("يلا بينا")), "chat echoes back to the sender too");

  B.ws.send(JSON.stringify({ t: "emote", id: "chicken" }));
  await wait(400);
  ok(A.emotes.some((e) => e.id === "chicken" && e.seat === 1), "chicken emote reaches the other player");

  B.ws.send(JSON.stringify({ t: "emote", id: "bogus" }));
  await wait(300);
  ok(!A.emotes.some((e) => e.id === "bogus"), "invalid emote ids are dropped");

  A.ws.send(JSON.stringify({ t: "chat", text: "   " }));
  await wait(300);
  ok(B.chats.length === 1, "empty chat messages are dropped");

  A.ws.send(JSON.stringify({ t: "start" }));
  await wait(500);
  B.ws.send(JSON.stringify({ t: "chat", text: "بالتوفيق" }));
  await wait(400);
  ok(A.chats.some((c) => c.text === "بالتوفيق"), "chat also works mid-game");

  console.log(failures === 0 ? "\nALL CHAT TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 30000);
main();
