"use strict";
// V158 test harness: spawns an isolated server on a free port (no credentials, no production URL) and
// provides minimal WebSocket clients that play legal cards via bot.chooseCard. Test-only.
const { spawn } = require("child_process");
const net = require("net");
const path = require("path");
const WebSocket = require("ws");
const bot = require("./bot");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); }); }
async function spawnServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: Object.assign({}, process.env, { PORT: String(port), KHASRANA_OUTBOX_PATH: require("os").tmpdir() + "/kh158-outbox-" + port + ".jsonl", KHASRANA_DEADLETTER_PATH: require("os").tmpdir() + "/kh158-dl-" + port + ".jsonl" }, env || {}),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = []; child.stdout.on("data", (d) => logs.push(String(d))); child.stderr.on("data", (d) => logs.push(String(d)));
  for (let i = 0; i < 60; i++) {
    await wait(150);
    const ok = await new Promise((r) => { const q = require("http").get({ host: "127.0.0.1", port, path: "/health", timeout: 500 }, (x) => { x.resume(); r(x.statusCode === 200); }); q.on("error", () => r(false)); q.on("timeout", () => { q.destroy(); r(false); }); });
    if (ok) return { port, url: "ws://127.0.0.1:" + port, child, logs, stop: () => { try { child.kill(); } catch { } } };
  }
  child.kill(); throw new Error("server did not start: " + logs.join(""));
}
function client(url, name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const c = { name, ws, seat: -1, code: null, token: null, lobby: null, state: null, errors: [], frames: [], closed: false };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.code = m.code; c.token = m.token; }
      if (m.t === "lobby") c.lobby = m;
      if (m.t === "state") c.state = m;
      if (m.t === "error") c.errors.push(m);
      c.frames.push({ t: m.t, phase: m.phase, round: m.round, turn: m.turn });
    });
    ws.on("close", () => { c.closed = true; });
    ws.on("open", () => resolve(c)); ws.on("error", reject);
    c.send = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  });
}
function pseudoState(state, seat) {
  return { over: false, komiTrap: !!state.komiTrap, floor: state.floor, deck: new Array(state.deckCount), seen: {}, lastCapturer: -1,
    players: state.players.map((p, i) => ({ name: p.name, hand: i === seat ? state.yourHand : new Array(p.handCount).fill({ id: -1 }), cap: new Array(p.capCount), basra: p.basra, basraPts: p.basraPts, total: p.total })) };
}
// play this client's turn if it is its turn; returns true if a play was sent
function playIfTurn(c) {
  const s = c.state; if (!s || s.phase !== "playing" || s.turn !== c.seat || !s.yourHand || !s.yourHand.length) return false;
  let id = bot.chooseCard(pseudoState(s, c.seat), c.seat, "medium");
  if (id === null || id === undefined) id = s.yourHand[0].id;
  c.send({ t: "play", cardId: id }); return true;
}
async function pump(clients, until, maxMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (until()) return true;
    for (const c of clients) if (!c.closed) playIfTurn(c);
    await wait(25);
  }
  return until();
}
async function makeRoom(url, names, opts) {
  const A = await client(url, names[0]);
  A.send(Object.assign({ t: "create", name: names[0], size: names.length, target: 200, turnTime: 0 }, opts || {}));
  await wait(250);
  const cs = [A];
  for (let i = 1; i < names.length; i++) { const B = await client(url, names[i]); B.send({ t: "join", code: A.code, name: names[i] }); cs.push(B); await wait(200); }
  A.send({ t: "start" }); await wait(400);
  return cs;
}
module.exports = { spawnServer, client, pump, playIfTurn, makeRoom, wait, pseudoState };
