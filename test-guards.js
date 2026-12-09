"use strict";
// Server v20 — protocol/resource guards (SD-09 audit).
// Verifies the guards a single hostile or buggy client cannot be allowed
// to bypass, against a real child server with tightened limits:
//   - max WS frame size (ws maxPayload 64 KiB) — oversize frame kills
//     only that socket, the server stays up;
//   - per-connection message-rate ceiling (v20) — a raw message flood
//     terminates the socket;
//   - chat length cap (200 chars) — still enforced;
//   - global room-count cap (v20) — room creation is refused past it;
//   - failed-join throttle — repeated bad room codes close the socket.
// Guards that predate v20 (frame cap, chat cap, join throttle) are
// re-verified here so a future refactor cannot drop them silently.
const http = require("http");
const { spawn } = require("child_process");
const path = require("path");
const WebSocket = require("ws");

const PORT = 18077;
const BASE = "http://127.0.0.1:" + PORT;
const WSURL = "ws://127.0.0.1:" + PORT;

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log("  PASS " + name); }
  else { failed++; console.log("  FAIL " + name + (extra ? " — " + extra : "")); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getHealth() {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: PORT, path: "/health", timeout: 1500 }, (res) => {
      let data = "";
      res.on("data", (d) => { data += d; });
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WSURL);
    ws.messages = [];
    ws.on("message", (raw) => {
      let m = null;
      try { m = JSON.parse(raw.toString()); } catch { }
      if (m) ws.messages.push(m);
    });
    ws.on("open", () => resolve(ws));
    ws.on("error", () => { }); // close events carry the assertions
    setTimeout(() => reject(new Error("connect timeout")), 4000);
  });
}

async function waitFor(ws, pred, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const hit = ws.messages.find(pred);
    if (hit) return hit;
    if (ws.readyState === WebSocket.CLOSED) return null;
    await sleep(40);
  }
  return null;
}

function waitClose(ws, timeoutMs) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve(true);
    const to = setTimeout(() => resolve(false), timeoutMs);
    ws.on("close", () => { clearTimeout(to); resolve(true); });
  });
}

(async () => {
  const child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      SUPABASE_SERVICE_KEY: "",           // records off: guards are transport-level
      KHASRANA_MAX_ROOMS: "2",
      KHASRANA_MSG_RATE_LIMIT: "20",
      KHASRANA_MSG_RATE_WINDOW_MS: "10000",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => { });
  child.stderr.on("data", () => { });
  const watchdog = setTimeout(() => { console.error("watchdog: suite timed out"); child.kill(); process.exit(1); }, 45000);

  try {
    // Server up?
    let health = null;
    for (let i = 0; i < 40 && !health; i++) { health = await getHealth(); if (!health) await sleep(150); }
    check("health: 200 with the v157 banner", !!health && health.status === 200 && health.body.startsWith("Khasrana server OK v157"), JSON.stringify(health));

    // --- Chat length cap (pre-existing guard, re-verified) ---
    const a = await connect();
    a.send(JSON.stringify({ t: "create", name: "HostA", size: 2 }));
    const joinedA = await waitFor(a, (m) => m.t === "joined", 3000);
    check("chat cap setup: host created a room", !!joinedA, JSON.stringify(a.messages));
    const code = joinedA && joinedA.code;
    const b = await connect();
    b.send(JSON.stringify({ t: "join", code, name: "GuestB" }));
    const joinedB = await waitFor(b, (m) => m.t === "joined", 3000);
    check("chat cap setup: guest joined", !!joinedB);
    a.send(JSON.stringify({ t: "chat", text: "x".repeat(500) }));
    const chatMsg = await waitFor(b, (m) => m.t === "chat", 3000);
    check("chat length cap: a 500-char chat arrives truncated to 200", !!chatMsg && chatMsg.text.length === 200, chatMsg ? "len=" + chatMsg.text.length : "no chat received");
    b.send(JSON.stringify({ t: "leave" }));
    await sleep(150);
    a.send(JSON.stringify({ t: "leave" }));
    // Wait until the room is really gone so the room-cap test starts clean.
    let gone = false;
    for (let i = 0; i < 30 && !gone; i++) {
      const probe = await connect();
      probe.send(JSON.stringify({ t: "list" }));
      const listMsg = await waitFor(probe, (m) => m.t === "rooms", 1500);
      gone = !!listMsg && !listMsg.rooms.some((r) => r.code === code);
      try { probe.close(); } catch { }
      if (!gone) await sleep(120);
    }
    check("chat room cleaned up after both players leave", gone);
    try { a.close(); b.close(); } catch { }

    // --- Global room-count cap (v20) ---
    const s1 = await connect();
    s1.send(JSON.stringify({ t: "create", name: "R1", size: 2 }));
    check("room cap: first room created", !!(await waitFor(s1, (m) => m.t === "joined", 3000)));
    const s2 = await connect();
    s2.send(JSON.stringify({ t: "create", name: "R2", size: 2 }));
    check("room cap: second room created", !!(await waitFor(s2, (m) => m.t === "joined", 3000)));
    const s3 = await connect();
    s3.send(JSON.stringify({ t: "create", name: "R3", size: 2 }));
    const fullErr = await waitFor(s3, (m) => m.t === "error" && m.code === "server-full", 3000);
    check("room cap: third room refused with server-full", !!fullErr, JSON.stringify(s3.messages));
    try { s1.close(); s2.close(); s3.close(); } catch { }

    // --- Per-connection message-rate ceiling (v20) ---
    const flood = await connect();
    for (let i = 0; i < 30; i++) { try { flood.send(JSON.stringify({ t: "list" })); } catch { break; } }
    check("rate ceiling: a 30-message flood (limit 20/10s) terminates the socket", await waitClose(flood, 4000));

    // --- Max frame size (pre-existing guard, re-verified) ---
    const big = await connect();
    try { big.send("y".repeat(70000)); } catch { }
    check("frame cap: a 70 KB frame terminates only that socket", await waitClose(big, 4000));
    health = await getHealth();
    check("frame cap: server still healthy afterwards", !!health && health.status === 200);

    // --- Failed-join throttle (pre-existing guard, re-verified; runs last: it is per-IP) ---
    const guesser = await connect();
    for (let i = 0; i < 11; i++) { try { guesser.send(JSON.stringify({ t: "join", code: "ZZZZZZ", name: "G" })); } catch { break; } await sleep(30); }
    check("join throttle: the 11th bad-code join closes the socket", await waitClose(guesser, 4000));
  } catch (e) {
    check("suite completed without an exception", false, String(e && e.message ? e.message : e));
  } finally {
    clearTimeout(watchdog);
    child.kill();
  }

  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})();
