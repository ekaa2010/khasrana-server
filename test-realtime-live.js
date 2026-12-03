"use strict";
// Live protocol test: mirror the shipped client's EXACT Phoenix wire formats
// against the real Supabase Realtime server.
const WebSocket = require("ws");
const { HttpsProxyAgent } = require("https-proxy-agent");
const ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9veWxvYW9iYXRlbWZndWl3eWV3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU5NDUzOTUsImV4cCI6MjExMTUyMTM5NX0.DUjRx-IZKMy2FxA8z6lkFIRvlC7dAGkY2sNJudBrTUQ";
const URL = "wss://ooyloaobatemfguiwyew.supabase.co/realtime/v1/websocket?apikey=" + ANON + "&vsn=1.0.0";
const agent = new HttpsProxyAgent(process.env.https_proxy || process.env.HTTPS_PROXY);
let fails = 0; const ok = (c, l) => { console.log((c ? "PASS" : "FAIL") + "  " + l); if (!c) fails++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function conn(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL, { agent });
    const c = { name, ws, ref: 0, joined: {}, msgs: [] };
    c.send = (o) => ws.send(JSON.stringify(o));
    c.nextRef = () => String(++c.ref);
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      c.msgs.push(m);
      if (m.event === "phx_reply" && m.payload && m.payload.status === "ok") c.joined[m.topic] = m.ref;
    });
    ws.on("open", () => resolve(c));
    ws.on("error", (e) => { console.log(name, "WS ERROR", e.message); });
  });
}
function join(c, topic, config) {
  const ref = c.nextRef();
  c.send({ topic, event: "phx_join", payload: { config }, ref, join_ref: ref });
  return ref;
}

(async () => {
  const uidA = "test-user-aaaa", uidB = "test-user-bbbb";
  const A = await conn("A"), B = await conn("B");
  join(A, "realtime:lobby", { presence: { key: uidA }, broadcast: { ack: false, self: false } });
  join(B, "realtime:lobby", { presence: { key: uidB }, broadcast: { ack: false, self: false } });
  join(B, "realtime:user:" + uidB, { broadcast: { ack: false, self: false } });
  await wait(1800);
  ok(!!A.joined["realtime:lobby"], "A joined the presence lobby");
  ok(!!B.joined["realtime:user:" + uidB], "B joined its personal invite channel");

  // A tracks presence with the client's exact format
  A.send({
    topic: "realtime:lobby", event: "presence",
    payload: { type: "presence", event: "track", payload: { username: "tester_a", name: "Tester A", avatar: "moalem", photo_url: null, status: "online", room: "" } },
    ref: A.nextRef(), join_ref: A.joined["realtime:lobby"],
  });
  await wait(2000);
  const bSawA = B.msgs.some((m) => (m.event === "presence_state" || m.event === "presence_diff") && JSON.stringify(m.payload || {}).includes(uidA));
  ok(bSawA, "B sees A's presence (client track format works)");

  // A joins B's channel and broadcasts the invite, client format
  join(A, "realtime:user:" + uidB, { broadcast: { ack: false, self: false } });
  await wait(1500);
  A.send({
    topic: "realtime:user:" + uidB, event: "broadcast",
    payload: { type: "broadcast", event: "room-invite", payload: { fromUid: uidA, fromName: "Tester A", code: "WXYZ" } },
    ref: A.nextRef(), join_ref: A.joined["realtime:user:" + uidB],
  });
  await wait(2000);
  const bGotInvite = B.msgs.some((m) => m.event === "broadcast" && JSON.stringify(m.payload || {}).includes("room-invite") && JSON.stringify(m.payload || {}).includes("WXYZ"));
  ok(bGotInvite, "B receives the room-invite broadcast (client broadcast format works)");

  console.log(fails === 0 ? "\nALL REALTIME LIVE TESTS PASSED" : "\n" + fails + " FAILURES");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.log("ERROR", e.message); process.exit(2); });
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 45000);
