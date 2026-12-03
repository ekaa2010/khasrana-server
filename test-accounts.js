"use strict";
// Test: Supabase account tokens attach identity (uid + photo) to seats.
const WebSocket = require("ws");
const URL = process.env.TEST_URL || "ws://localhost:8080";
const opts = process.env.TEST_URL ? { agent: new (require("https-proxy-agent").HttpsProxyAgent)(process.env.https_proxy || process.env.HTTPS_PROXY) } : {};
const SB = "https://ooyloaobatemfguiwyew.supabase.co";
const ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9veWxvYW9iYXRlbWZndWl3eWV3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU5NDUzOTUsImV4cCI6MjExMTUyMTM5NX0.DUjRx-IZKMy2FxA8z6lkFIRvlC7dAGkY2sNJudBrTUQ";
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function anonUser() {
  const r = await fetch(SB + "/auth/v1/signup", { method: "POST", headers: { apikey: ANON, "Content-Type": "application/json" }, body: "{}" });
  const j = await r.json();
  return { token: j.access_token, id: j.user.id };
}

function client() {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL, opts);
    const c = { ws, seat: -1, code: null, lobby: null, state: null };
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
  const acct = await anonUser();
  const photo = SB + "/storage/v1/object/public/avatars/" + acct.id + "/avatar.jpg";
  const A = await client();
  A.ws.send(JSON.stringify({ t: "create", name: "صاحب الحساب", size: 2, authToken: acct.token, photoUrl: photo, avatar: "princess" }));
  await wait(300);
  const B = await client();
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "زائر", authToken: "bogus-token-that-is-long-enough" }));
  await wait(1200); // token validation is async

  ok(B.lobby && B.lobby.seats[0].uid === acct.id, "host seat carries the account uid after token validation");
  ok(B.lobby && B.lobby.seats[0].photoUrl === photo, "host seat carries the profile photo URL");
  ok(B.lobby && !B.lobby.seats[1].uid, "a bogus token attaches no identity");

  A.ws.send(JSON.stringify({ t: "start" }));
  await wait(600);
  ok(A.state && A.state.players[0].uid === acct.id && A.state.players[0].photoUrl === photo, "identity rides into the game state");

  console.log(failures === 0 ? "\nALL ACCOUNT TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 40000);
main();
