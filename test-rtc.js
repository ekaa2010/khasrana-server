"use strict";
// Test: WebRTC voice signaling is relayed between roommates only.
const WebSocket = require("ws");
const URL = process.env.TEST_URL || "ws://localhost:8080";
const opts = process.env.TEST_URL ? { agent: new (require("https-proxy-agent").HttpsProxyAgent)(process.env.https_proxy || process.env.HTTPS_PROXY) } : {};
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL, opts);
    const c = { name, ws, seat: -1, code: null, rtc: [] };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.code = m.code; }
      if (m.t === "rtc") c.rtc.push(m);
    });
    ws.on("open", () => resolve(c));
  });
}

async function main() {
  const A = await client("أ");
  A.ws.send(JSON.stringify({ t: "create", name: "أ", size: 2 }));
  await wait(400);
  const B = await client("ب");
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "ب" }));
  await wait(400);

  A.ws.send(JSON.stringify({ t: "rtc", to: 1, data: { kind: "offer", sdp: "fake-sdp" } }));
  await wait(300);
  ok(B.rtc.some((r) => r.from === 0 && r.data && r.data.sdp === "fake-sdp"), "offer relayed to the roommate with sender seat");

  B.ws.send(JSON.stringify({ t: "rtc", to: 0, data: { kind: "candidate", candidate: "fake-ice" } }));
  await wait(300);
  ok(A.rtc.some((r) => r.from === 1 && r.data && r.data.candidate === "fake-ice"), "ICE candidate relayed back");

  A.ws.send(JSON.stringify({ t: "rtc", to: 9, data: { kind: "offer" } }));
  A.ws.send(JSON.stringify({ t: "rtc", to: 0, data: { kind: "offer" } }));
  await wait(300);
  ok(B.rtc.length === 1 && A.rtc.length === 1, "invalid or self-addressed signaling is dropped");

  console.log(failures === 0 ? "\nALL RTC TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 30000);
main();
