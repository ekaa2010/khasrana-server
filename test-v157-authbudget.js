"use strict";
// V157 H1b extension (Moss): outbound auth-call amplification on the
// code+account recovery path WHILE a seat is reserved — the case the
// hasReservableSeat precheck does not cover. Isolated stub only.
// Verifies the per-room failed-validation budget fix:
//   - legit recovery works;
//   - a 40-garbage-token flood costs at most BUDGET_MAX outbound calls;
//   - another room's recovery is unaffected (per-room isolation);
//   - after the budget window rolls, recovery in the flooded room works.
const http = require("http"), path = require("path"), os = require("os");
const { spawn } = require("child_process");
const WebSocket = require("ws");
const PORT = 18131, GRACE = 60000, BUDGET_MS = 3000, BUDGET_MAX = 12;
const TOK = { A: "tokenA-aaaaaaaaaaaaaaaaaaaaaaaa", B: "tokenB-bbbbbbbbbbbbbbbbbbbbbbbb", C: "tokenC-cccccccccccccccccccccccc", D: "tokenD-dddddddddddddddddddddddd" };
const UID = { [TOK.A]: "uid-a", [TOK.B]: "uid-b", [TOK.C]: "uid-c", [TOK.D]: "uid-d" };
let authCalls = 0, pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) { pass++; console.log("PASS  " + l); } else { fail++; console.log("FAIL  " + l + (x ? "  " + x : "")); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stub = http.createServer((req, res) => {
  if (req.url.startsWith("/auth/v1/user")) {
    authCalls++;
    const b = (req.headers.authorization || "").replace(/^Bearer /, "");
    res.setHeader("content-type", "application/json");
    if (UID[b]) { res.end(JSON.stringify({ id: UID[b] })); return; }
    res.statusCode = 401; res.end("{}"); return;
  }
  res.statusCode = 404; res.end("{}");
});
function client() {
  return new Promise((resolve) => {
    const ws = new WebSocket("ws://127.0.0.1:" + PORT);
    const c = { ws, seat: -1, token: null, code: null, state: null, lobby: null, errors: [] };
    ws.on("message", (raw) => { let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.t === "joined") { c.seat = m.seat; c.token = m.token; c.code = m.code; }
      if (m.t === "error") c.errors.push(m); if (m.t === "state") c.state = m; if (m.t === "lobby") c.lobby = m; });
    ws.on("error", () => {});
    ws.on("open", () => resolve(c));
  });
}
const send = (c, o) => c.ws.send(JSON.stringify(o));
const until = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await wait(25); } return false; };
async function startedRoom(tA, tB) {
  const a = await client(); send(a, { t: "create", name: "لاعب أ", size: 2, authToken: tA });
  await until(() => a.code);
  const b = await client(); send(b, { t: "join", code: a.code, name: "لاعب ب", authToken: tB });
  await until(() => b.code);
  await until(() => a.lobby && a.lobby.seats && a.lobby.seats.every((s) => s.uid));
  send(a, { t: "start" });
  await until(() => a.state && a.state.phase === "playing");
  return { a, b, code: a.code };
}
(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const env = Object.assign({}, process.env, { PORT: String(PORT), KHASRANA_SB_URL: "http://127.0.0.1:" + stub.address().port, KHASRANA_GRACE_MS: String(GRACE),
    KHASRANA_RECOVERY_BUDGET_MS: String(BUDGET_MS),
    KHASRANA_OUTBOX_PATH: path.join(os.tmpdir(), "v157ab-ob-" + process.pid + ".jsonl"), KHASRANA_DEADLETTER_PATH: path.join(os.tmpdir(), "v157ab-dl-" + process.pid + ".jsonl") });
  delete env.SUPABASE_SERVICE_KEY;
  const child = spawn(process.execPath, ["server.js"], { cwd: __dirname, env, stdio: "ignore" });
  await wait(1500);

  const R = await startedRoom(TOK.A, TOK.B);
  R.a.ws.terminate(); await wait(400); // seat A reserved
  const A2 = await client(); send(A2, { t: "join", code: R.code, name: "x", authToken: TOK.A });
  ok(await until(() => A2.code === R.code), "legit recovery works before any flood");
  A2.ws.terminate(); await wait(400); // reserved again

  const base = authCalls;
  const probes = [];
  for (let i = 0; i < 40; i++) { const p = await client(); probes.push(p); send(p, { t: "join", code: R.code, name: "x", authToken: "garbage-" + i + "-0123456789abcdef" }); }
  await wait(1500);
  const floodCalls = authCalls - base;
  console.log("INFO  reserved-seat garbage flood: 40 joins -> " + floodCalls + " outbound auth calls");
  ok(floodCalls <= BUDGET_MAX, "garbage flood is bounded by the per-room budget (" + floodCalls + " <= " + BUDGET_MAX + ")");

  // Per-room isolation: a different room's recovery still works right now.
  const R2 = await startedRoom(TOK.C, TOK.D);
  R2.a.ws.terminate(); await wait(400);
  const C2 = await client(); send(C2, { t: "join", code: R2.code, name: "x", authToken: TOK.C });
  ok(await until(() => C2.code === R2.code), "another room's recovery is unaffected by the flooded room's budget");

  // Window roll: after BUDGET_MS, the flooded room accepts recovery again.
  await wait(BUDGET_MS + 600);
  const A3 = await client(); send(A3, { t: "join", code: R.code, name: "x", authToken: TOK.A });
  ok(await until(() => A3.code === R.code), "recovery in the flooded room works again after the budget window rolls");

  child.kill(); stub.close();
  console.log("test-v157-authbudget: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
