"use strict";
// V157 H1b: authenticated seat recovery over REAL WebSockets, against a real
// child server and a FAKE Supabase auth endpoint (no production contact).
// Run: node test-v157-recovery.js
const http = require("http"), path = require("path"), os = require("os");
const { spawn } = require("child_process");
const WebSocket = require("ws");
const PORT = 18123, GRACE = 3000;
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

function client(label) {
  return new Promise((resolve) => {
    const ws = new WebSocket("ws://127.0.0.1:" + PORT);
    const c = { label, ws, seat: -1, token: null, code: null, state: null, lobby: null, msgs: [], errors: [], closed: false };
    ws.on("message", (raw) => { let m; try { m = JSON.parse(raw.toString()); } catch { return; } c.msgs.push(m);
      if (m.t === "joined") { c.seat = m.seat; c.token = m.token; c.code = m.code; }
      if (m.t === "error") c.errors.push(m); if (m.t === "state") c.state = m; if (m.t === "lobby") c.lobby = m; });
    ws.on("close", () => { c.closed = true; }); ws.on("error", () => { });
    ws.on("open", () => resolve(c));
  });
}
const send = (c, o) => c.ws.send(JSON.stringify(o));
const until = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await wait(25); } return false; };
const lastErr = (c) => c.errors[c.errors.length - 1];

async function startRoom(opts = {}) {
  const A = await client("A"); send(A, { t: "create", name: "حسام", size: 2, authToken: TOK.A });
  await until(() => A.code);
  const B = await client("B"); send(B, { t: "join", code: A.code, name: "منى", authToken: TOK.B });
  await until(() => B.code);
  await until(() => A.lobby && A.lobby.seats && A.lobby.seats.every((s) => s.uid)); // both accounts bound
  send(A, { t: "start" });
  await until(() => A.state && A.state.phase === "playing" && B.state && B.state.phase === "playing");
  return { A, B };
}

(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const env = Object.assign({}, process.env, { PORT: String(PORT), KHASRANA_SB_URL: "http://127.0.0.1:" + stub.address().port, KHASRANA_GRACE_MS: String(GRACE),
    KHASRANA_OUTBOX_PATH: path.join(os.tmpdir(), "v157-ob-" + process.pid + ".jsonl"), KHASRANA_DEADLETTER_PATH: path.join(os.tmpdir(), "v157-dl-" + process.pid + ".jsonl") });
  delete env.SUPABASE_SERVICE_KEY;
  const child = spawn(process.execPath, ["server.js"], { cwd: __dirname, env, stdio: "ignore" });
  await wait(1500);

  // ---- 1. happy path: same account, new socket, within grace ----
  let { A, B } = await startRoom();
  const oldTok = A.token, seat = A.seat, code = A.code;
  const handBefore = (A.state.yourHand || []).map((c) => c.id).join(",");
  A.ws.terminate(); await wait(400);
  const A2 = await client("A2"); send(A2, { t: "join", code, name: "whatever", authToken: TOK.A });
  ok(await until(() => A2.code === code), "same account + room code recovers the reserved seat");
  ok(A2.seat === seat, "  same seat index (" + A2.seat + ")");
  ok(A2.token && A2.token !== oldTok, "  seat token rotated");
  await until(() => A2.state);
  ok(A2.state && (A2.state.yourHand || []).map((c) => c.id).join(",") === handBefore, "  hand restored exactly");
  ok(await until(() => B.state && B.state.players && B.state.players[seat] && B.state.players[seat].connected !== false), "  opponent sees the seat connected again");

  // ---- 2. the old seat token no longer works ----
  const R1 = await client("R1"); send(R1, { t: "rejoin", code, token: oldTok });
  ok(await until(() => R1.errors.length > 0) && lastErr(R1).code === "no-seat", "old seat token is dead after rotation (rejoin refused)");
  const R2 = await client("R2"); send(R2, { t: "rejoin", code, token: A2.token });
  ok(await until(() => R2.code === code), "new seat token works for plain rejoin");
  A2.ws.terminate(); await wait(400); // R2 now owns the seat; drop it again for the next cases
  R2.ws.terminate(); await wait(500);

  // ---- 3. wrong identity / no identity / garbage ----
  const W = await client("wrong-account"); send(W, { t: "join", code, name: "x", authToken: TOK.C });
  ok(await until(() => W.errors.length > 0) && lastErr(W).code === "started" && W.seat === -1, "different valid account is refused");
  const G = await client("guest"); send(G, { t: "join", code, name: "حسام" });
  ok(await until(() => G.errors.length > 0) && lastErr(G).code === "started" && G.seat === -1, "no identity + right name + right code is refused");
  const BadT = await client("bad-token"); send(BadT, { t: "join", code, name: "x", authToken: "not-a-real-token-1234567890" });
  ok(await until(() => BadT.errors.length > 0) && BadT.seat === -1, "garbage token is refused");
  const Long = await client("long-token"); send(Long, { t: "join", code, name: "x", authToken: "t".repeat(2500) });
  ok(await until(() => Long.errors.length > 0) && lastErr(Long).code === "started", "over-long token is refused without an auth call");
  const Obj = await client("object-token"); send(Obj, { t: "join", code, name: "x", authToken: { a: 1 } });
  ok(await until(() => Obj.errors.length > 0) && lastErr(Obj).code === "started", "non-string token is refused");

  // ---- 4. simultaneous recovery: exactly one wins ----
  const S1 = await client("S1"), S2 = await client("S2");
  send(S1, { t: "join", code, name: "x", authToken: TOK.A }); send(S2, { t: "join", code, name: "x", authToken: TOK.A });
  await until(() => (S1.code ? 1 : 0) + (S2.code ? 1 : 0) + (S1.errors.length ? 1 : 0) + (S2.errors.length ? 1 : 0) >= 2);
  const winners = [S1, S2].filter((c) => c.code === code), losers = [S1, S2].filter((c) => c.errors.length);
  ok(winners.length === 1 && losers.length === 1, "two simultaneous recoveries of the same seat: exactly one succeeds (" + winners.length + "/" + losers.length + ")");
  const W1 = winners[0];

  // ---- 5. an active (connected) seat can never be taken over ----
  const T = await client("takeover"); send(T, { t: "join", code, name: "x", authToken: TOK.A });
  ok(await until(() => T.errors.length > 0) && T.seat === -1, "connected seat cannot be taken over by the same account");
  ok(!W1.closed, "  the live owner was not kicked");

  // ---- 6. a socket that already has a seat cannot recover another ----
  send(W1, { t: "join", code, name: "x", authToken: TOK.A });
  ok(await until(() => W1.errors.length > 0) && lastErr(W1).code === "already-in-room", "socket already seated is refused (already-in-room)");

  // ---- 7. cross-room: account has no seat in another room ----
  const X = await startRoomWith("خالد", "ليلى", TOK.C, TOK.D);
  X.A.ws.terminate(); await wait(400);
  const Cross = await client("cross"); send(Cross, { t: "join", code: X.code, name: "x", authToken: TOK.A });
  ok(await until(() => Cross.errors.length > 0) && Cross.seat === -1, "account with no seat in that room cannot recover into it");

  // ---- 8. grace expiry ----
  W1.ws.terminate(); await wait(GRACE + 1500);
  const Late = await client("late"); send(Late, { t: "join", code, name: "x", authToken: TOK.A });
  ok(await until(() => Late.errors.length > 0) && Late.seat === -1, "after grace expiry the seat is a bot and recovery is refused");
  const LateRejoin = await client("late-token"); send(LateRejoin, { t: "rejoin", code, token: W1.token });
  ok(await until(() => LateRejoin.errors.length > 0) && lastErr(LateRejoin).code === "no-seat", "after grace expiry the seat token is dead too");

  // ---- 9. close while the recovery's auth call is in flight ----
  const Z = await startRoomWith("a1", "b1", TOK.A, TOK.B);
  Z.A.ws.terminate(); await wait(400);
  const Q = await client("quick-close"); send(Q, { t: "join", code: Z.code, name: "x", authToken: TOK.A }); Q.ws.terminate(); await wait(600);
  const Q2 = await client("after-quick-close"); send(Q2, { t: "join", code: Z.code, name: "x", authToken: TOK.A });
  ok(await until(() => Q2.code === Z.code), "a recovery socket that dies mid-validation does not wedge the seat (next attempt still works)");

  // ---- 10. amplification: garbage tokens vs a started room ----
  const before = authCalls; const probes = [];
  for (let i = 0; i < 40; i++) { const p = await client("probe" + i); probes.push(p); send(p, { t: "join", code: Z.code, name: "x", authToken: "garbage-token-number-" + i + "-0123456789" }); }
  await wait(1200);
  const extra = authCalls - before;
  console.log("INFO  40 garbage-token joins to a started room caused " + extra + " outbound Supabase auth calls");
  ok(extra <= 5, "garbage-token joins must not each trigger an outbound auth call (got " + extra + ")", "amplification");

  child.kill(); stub.close();
  console.log("test-v157-recovery: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);

  async function startRoomWith(nameA, nameB, tA, tB) {
    const a = await client("A"); send(a, { t: "create", name: nameA, size: 2, authToken: tA });
    await until(() => a.code);
    const b = await client("B"); send(b, { t: "join", code: a.code, name: nameB, authToken: tB });
    await until(() => b.code);
    await until(() => a.lobby && a.lobby.seats && a.lobby.seats.every((s) => s.uid));
    send(a, { t: "start" });
    await until(() => a.state && a.state.phase === "playing");
    return { A: a, B: b, code: a.code };
  }
})();
