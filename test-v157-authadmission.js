"use strict";
// V157 R1-R3 integration: recovery-auth admission over REAL WebSockets against a
// controllable fake Supabase auth endpoint (no production contact). The server
// runs IN-PROCESS so room/limiter internals can be inspected and rooms destroyed.
// Asserts what was actually DISPATCHED and the maximum observed concurrency.
const http = require("http"), path = require("path"), os = require("os");
const PORT = 18177;
const LIM = { ROOM_INFLIGHT: 2, GLOBAL_INFLIGHT: 5, ROOM_MAX: 4, GLOBAL_MAX: 8, WINDOW_MS: 3000, TIMEOUT_MS: 800 };
const logs = [];
for (const k of ["log", "warn", "error"]) { const o = console[k].bind(console); console[k] = (...a) => { logs.push(a.join(" ")); if (process.env.V157_VERBOSE) o(...a); }; }
// ---- fake auth ----
const st = { calls: 0, inflight: 0, max: 0, byTok: new Map(), delay: () => 0, mode: () => "auto" };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const uidOf = (t) => { try { const p = JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()); return p.sub || null; } catch { return null; } };
const stub = http.createServer((req, res) => {
  if (!req.url.startsWith("/auth/v1/user")) { res.statusCode = 404; return res.end("{}"); }
  const tok = (req.headers.authorization || "").replace(/^Bearer /, "");
  st.calls++; st.inflight++; st.max = Math.max(st.max, st.inflight); st.byTok.set(tok, (st.byTok.get(tok) || 0) + 1);
  let done = false; const fin = () => { if (!done) { done = true; st.inflight--; } }; res.on("close", fin);
  setTimeout(() => {
    const mode = st.mode(tok);
    if (mode === "500") { res.statusCode = 503; return res.end("{}"); }
    const u = uidOf(tok); res.setHeader("content-type", "application/json");
    if (!u) { res.statusCode = 401; return res.end("{}"); }
    res.end(JSON.stringify({ id: u }));
  }, st.delay(tok));
});
const reset = () => { st.calls = 0; st.max = 0; st.byTok.clear(); st.delay = () => 0; st.mode = () => "auto"; };
let pass = 0, fail = 0, notes = [];
const ok = (c, l, x) => { if (c) { pass++; console.info("PASS  " + l); } else { fail++; console.info("FAIL  " + l + (x ? "  " + x : "")); } };
const limitation = (l) => { notes.push(l); console.info("LIMITATION (asserted, not a PASS of availability)  " + l); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await wait(20); } return false; };
const send = (c, o) => c.ws.send(JSON.stringify(o));
const lastErr = (c) => c.errors[c.errors.length - 1];
let WebSocket, S;
// JWT-shaped (unsigned: the FAKE auth stub is the verifier) so the trusted-owner path can read exp.
const EXP0 = Math.floor(Date.now() / 1000) + 3600;
const tk = (n, v = "", exp = EXP0) => b64({ alg: "HS256", typ: "JWT" }) + "." + b64({ sub: "uid-" + n, v, exp }) + ".sig" + "x".repeat(16);
let junkN = 0; const junk = () => "junk" + (++junkN) + "-" + "j".repeat(24);
function client() {
  return new Promise((resolve) => {
    const ws = new WebSocket("ws://127.0.0.1:" + PORT);
    const c = { ws, seat: -1, token: null, code: null, state: null, lobby: null, errors: [], joined: 0 };
    ws.on("message", (raw) => { let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.t === "joined") { c.seat = m.seat; c.token = m.token; c.code = m.code; c.joined++; }
      if (m.t === "error") c.errors.push(m); if (m.t === "state") c.state = m; if (m.t === "lobby") c.lobby = m; });
    ws.on("error", () => { }); ws.on("open", () => resolve(c));
  });
}
async function startRoom(n1, n2) {
  const A = await client(); send(A, { t: "create", name: "حسام", size: 2, authToken: tk(n1) }); await until(() => A.code);
  const B = await client(); send(B, { t: "join", code: A.code, name: "منى", authToken: tk(n2) }); await until(() => B.code);
  await until(() => A.lobby && A.lobby.seats && A.lobby.seats.every((s) => s.uid));
  send(A, { t: "start" }); await until(() => A.state && A.state.phase === "playing" && B.state && B.state.phase === "playing");
  const room = S._internals.rooms.get(A.code);
  return { A, B, code: A.code, room };
}
const drop = async (c) => { c.ws.terminate(); await wait(250); };
const flood = async (code, n, { terminate = false } = {}) => {
  const cs = await Promise.all(Array.from({ length: n }, client));
  cs.forEach((c) => send(c, { t: "join", code, name: "x", authToken: junk() }));
  if (terminate) { await wait(40); cs.forEach((c) => c.ws.terminate()); return cs; }
  await until(() => cs.every((c) => c.errors.length > 0), 6000);
  return cs;
};
// waves of concurrent garbage joins until the room's window cap is consumed
const exhaust = async (code) => { for (let i = 0; i < 6; i++) { await flood(code, LIM.ROOM_INFLIGHT); const r = S._internals.rooms.get(code); if (r.recoveryAuth.dispatched >= LIM.ROOM_MAX) return; } };
const codes = (cs) => cs.reduce((m, c) => { const k = c.errors.length ? lastErr(c).code : "none"; m[k] = (m[k] || 0) + 1; return m; }, {});

(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { KHASRANA_SB_URL: "http://127.0.0.1:" + stub.address().port, KHASRANA_GRACE_MS: "60000",
    KHASRANA_RA_ROOM_INFLIGHT: LIM.ROOM_INFLIGHT, KHASRANA_RA_GLOBAL_INFLIGHT: LIM.GLOBAL_INFLIGHT, KHASRANA_RA_ROOM_MAX: LIM.ROOM_MAX,
    KHASRANA_RA_GLOBAL_MAX: LIM.GLOBAL_MAX, KHASRANA_RA_WINDOW_MS: LIM.WINDOW_MS, KHASRANA_RA_TIMEOUT_MS: LIM.TIMEOUT_MS,
    KHASRANA_OUTBOX_PATH: path.join(os.tmpdir(), "v157aa-ob-" + process.pid), KHASRANA_DEADLETTER_PATH: path.join(os.tmpdir(), "v157aa-dl-" + process.pid) });
  delete process.env.SUPABASE_SERVICE_KEY;
  WebSocket = require("ws"); S = require("./server.js");
  await new Promise((r) => S.httpServer.listen(PORT, "127.0.0.1", r));
  const G = S.raGlobal;
  const roll = () => wait(LIM.WINDOW_MS + 250);

  // S1 — concurrent flood: reservation is synchronous, so concurrency & total are bounded AT DISPATCH
  console.info("# S1 concurrent flood of 40 distinct garbage tokens, auth delayed 300ms");
  let R = await startRoom(1, 2); await drop(R.A); reset(); st.delay = () => 300;
  const g0 = G.totalDispatched;
  const cs = await flood(R.code, 40);
  ok(st.max <= LIM.ROOM_INFLIGHT, "max concurrent outbound auth calls <= per-room in-flight cap", "max=" + st.max);
  ok(st.calls <= LIM.ROOM_MAX, "total dispatched calls <= per-room window cap", "calls=" + st.calls);
  ok(G.totalDispatched - g0 === st.calls, "server dispatch counter equals calls actually received by the auth stub", G.totalDispatched - g0 + " vs " + st.calls);
  const c1 = codes(cs); ok((c1["recovery-busy"] || 0) >= 40 - LIM.ROOM_MAX, "excess attempts refused locally as recovery-busy", JSON.stringify(c1));
  ok(!("none" in c1), "every attempt got a definite answer", JSON.stringify(c1));
  ok(G.inflight === 0 && R.room.recoveryAuth.inflight === 0 && raSize() === 0, "in-flight counters and flight map return to zero");
  function raSize() { return S.raFlights.size; }

  // S2 — socket closes before the response: still counted
  console.info("# S2 close-before-response is still counted");
  R = await startRoom(3, 4); await drop(R.A); await roll(); reset(); st.delay = () => 500;
  const e0 = await flood(R.code, 3, { terminate: true });
  await wait(900);
  ok(st.calls === LIM.ROOM_INFLIGHT, "only the in-flight cap was dispatched for 3 abandoned requests", "calls=" + st.calls);
  ok(R.room.recoveryAuth.dispatched === st.calls, "abandoned requests were counted at dispatch", R.room.recoveryAuth.dispatched + " vs " + st.calls);
  ok(R.room.recoveryAuth.inflight === 0 && G.inflight === 0, "slots released when the late responses settled");
  st.delay = () => 0; const e1 = await flood(R.code, 6);
  ok(st.calls === LIM.ROOM_MAX, "later attempts cannot exceed the window cap in total", "calls=" + st.calls);

  // S3 — legitimate owner after room exhaustion: trusted token, then cached rotated token. No external call.
  console.info("# S3 legit owner after the room budget is exhausted");
  S._internals.tokenCache.delete(tk(3)); // simulate 5-min cache expiry: only the seat's own verified binding can vouch now
  const before = st.calls;
  const O1 = await client(); send(O1, { t: "join", code: R.code, name: "z", authToken: tk(3) });
  ok(await until(() => O1.joined === 1) && O1.seat === R.A.seat, "owner with the seat's own token recovers although the room is exhausted");
  ok(st.calls === before, "  ... with zero outbound calls (trusted owner path)", "calls " + before + "->" + st.calls);
  await drop(O1);
  const primer = await client(); send(primer, { t: "create", name: "p", size: 2, authToken: tk(3, "cache") }); await until(() => primer.code);
  await until(() => S.cachedUserId(tk(3, "cache")) === "uid-3"); const before2 = st.calls;
  const O2 = await client(); send(O2, { t: "join", code: R.code, name: "z", authToken: tk(3, "cache") });
  ok(await until(() => O2.joined === 1), "owner presenting a DIFFERENT but cached valid token recovers under exhaustion");
  ok(st.calls === before2, "  ... with zero outbound calls (positive cache path)", "calls " + before2 + "->" + st.calls);
  await drop(O2);

  // S4 — FRESH valid token under exhaustion: documented limitation
  console.info("# S4 fresh/rotated valid token under exhaustion");
  const before3 = st.calls;
  const O3 = await client(); send(O3, { t: "join", code: R.code, name: "z", authToken: tk(3, "fresh") });
  await until(() => O3.errors.length > 0);
  ok(lastErr(O3) && lastErr(O3).code === "recovery-busy" && st.calls === before3, "fresh valid token is refused with retryable recovery-busy and no outbound call");
  limitation("a fresh/rotated token is refused while the room (or global) auth window is exhausted; it succeeds after the window rolls");
  await roll();
  const O4 = await client(); send(O4, { t: "join", code: R.code, name: "z", authToken: tk(3, "fresh") });
  ok(await until(() => O4.joined === 1), "same fresh token succeeds once the window has rolled");
  await drop(O4);

  // S4b — an expired JWT is never trusted locally
  console.info("# S4b expired token is not trusted by the local owner path");
  await roll(); reset(); const EXPd = Math.floor(Date.now() / 1000) - 60;
  const Ae = await client(); send(Ae, { t: "create", name: "e", size: 2, authToken: tk(31, "", EXPd) }); await until(() => Ae.code);
  const Be = await client(); send(Be, { t: "join", code: Ae.code, name: "f", authToken: tk(32) }); await until(() => Be.code);
  await until(() => Ae.lobby && Ae.lobby.seats.every((x) => x.uid)); send(Ae, { t: "start" }); await until(() => Ae.state && Ae.state.phase === "playing");
  await drop(Ae); S._internals.tokenCache.delete(tk(31, "", EXPd)); const be = st.calls;
  const Ce = await client(); send(Ce, { t: "join", code: Ae.code, name: "x", authToken: tk(31, "", EXPd) });
  await until(() => Ce.joined || Ce.errors.length);
  ok(st.calls === be + 1, "expired token is re-verified externally instead of trusted locally", "calls " + be + "->" + st.calls);

  // S5 — global isolation semantics
  console.info("# S5 global exhaustion across rooms");
  await roll();
  const R5 = await startRoom(5, 6), R6 = await startRoom(7, 8), R7 = await startRoom(9, 10);
  await drop(R5.A); await drop(R6.A); await drop(R7.A); reset(); const gs = G.totalDispatched;
  await exhaust(R5.code); await exhaust(R6.code);
  ok(G.dispatched >= LIM.GLOBAL_MAX && st.calls === LIM.GLOBAL_MAX, "global window cap reached by two flooded rooms", "calls=" + st.calls + " dispatched=" + G.dispatched);
  const b5 = st.calls;
  const P = await client(); send(P, { t: "rejoin", code: R7.code, token: R7.A.token });
  ok(await until(() => P.joined === 1), "plain seat-token rejoin is unaffected by global exhaustion");
  await drop(P);
  const T = await client(); send(T, { t: "join", code: R7.code, name: "z", authToken: tk(9) });
  ok(await until(() => T.joined === 1) && st.calls === b5, "other room: trusted owner recovers under GLOBAL exhaustion with zero calls");
  await drop(T);
  const F = await client(); send(F, { t: "join", code: R7.code, name: "z", authToken: tk(9, "fresh") });
  await until(() => F.errors.length > 0);
  ok(lastErr(F).code === "recovery-busy" && st.calls === b5, "other room: fresh token refused under global exhaustion, no call dispatched");
  limitation("global exhaustion (> RA_GLOBAL_MAX dispatches/window) refuses fresh-token recovery in OTHER rooms until the window rolls");
  await roll();
  const F2 = await client(); send(F2, { t: "join", code: R7.code, name: "z", authToken: tk(9, "fresh") });
  ok(await until(() => F2.joined === 1), "fresh token recovers after the window rolls");

  // S6 — wrong authenticated account is an ownership refusal, not an auth failure
  console.info("# S6 wrong authenticated account");
  R = await startRoom(11, 12); await drop(R.A); reset();
  const W = await client(); send(W, { t: "join", code: R.code, name: "x", authToken: tk(99) });
  await until(() => W.errors.length > 0);
  ok(lastErr(W).code === "started" && W.seat === -1, "valid but wrong account is refused as ownership (started), not auth failure");
  const O6 = await client(); send(O6, { t: "join", code: R.code, name: "x", authToken: tk(11, "fresh") });
  ok(await until(() => O6.joined === 1), "owner's fresh recovery still admitted afterwards (wrong account did not poison the budget)");
  ok(R.room.recoveryAuth.dispatched === 2, "only the two real dispatches were counted", "dispatched=" + R.room.recoveryAuth.dispatched);

  // S7 — duplicate recovery of the same seat: single-flight, exactly one wins
  console.info("# S7 duplicate same-seat recovery");
  R = await startRoom(13, 14); await drop(R.A); reset(); st.delay = () => 300;
  const D = await Promise.all([client(), client(), client()]);
  D.forEach((c) => send(c, { t: "join", code: R.code, name: "x", authToken: tk(13, "dup") }));
  await until(() => D.every((c) => c.joined || c.errors.length));
  ok(D.filter((c) => c.joined === 1).length === 1, "exactly one duplicate recovery wins the seat");
  ok(st.calls === 1 && (st.byTok.get(tk(13, "dup")) === 1), "identical concurrent tokens share ONE outbound request", "calls=" + st.calls);
  const oldTok = R.A.token; const RJ = await client(); send(RJ, { t: "rejoin", code: R.code, token: oldTok });
  await until(() => RJ.errors.length > 0); ok(lastErr(RJ).code === "no-seat", "pre-recovery seat token is dead after rotation");

  // S8 — grace expiry and rooms without a reservable seat: zero auth calls
  console.info("# S8 grace expiry / no reservable seat");
  R = await startRoom(15, 16); await drop(R.A); reset();
  R.room.seats[R.A.seat].dcAt = Date.now() - S.GRACE_MS - 1000;
  const X = await Promise.all(Array.from({ length: 10 }, client)); X.forEach((c) => send(c, { t: "join", code: R.code, name: "x", authToken: tk(15, "fresh") }));
  await until(() => X.every((c) => c.errors.length));
  ok(st.calls === 0 && X.every((c) => lastErr(c).code === "started"), "expired grace: refused with zero auth calls");
  R = await startRoom(17, 18); reset();
  const Y = await Promise.all(Array.from({ length: 20 }, client)); Y.forEach((c) => send(c, { t: "join", code: R.code, name: "x", authToken: junk() }));
  await until(() => Y.every((c) => c.errors.length));
  ok(st.calls === 0, "room with every seat connected: 20 joins cause zero auth calls");

  // S9 — room destroyed and code reused while a request is in flight
  console.info("# S9 room deletion / code reuse during an in-flight request");
  R = await startRoom(19, 20); await drop(R.A); reset(); st.delay = () => 400;
  const Z = await client(); send(Z, { t: "join", code: R.code, name: "x", authToken: tk(19, "late") });
  await until(() => st.inflight === 1);
  S.destroyRoom(R.room);
  const reused = { code: R.code, phase: "lobby", seats: [{ name: "new", token: "n", ws: null, connected: false }], size: 2, hostSeat: 0 };
  S._internals.rooms.set(R.code, reused); const snap = JSON.stringify(reused);
  await until(() => Z.errors.length > 0);
  ok(Z.joined === 0 && lastErr(Z).code === "no-room", "late completion does not attach to the destroyed room or the reused code");
  ok(JSON.stringify(reused) === snap && !reused.recoveryAuth, "reused room object untouched and carries no inherited auth-budget state");
  S._internals.rooms.delete(R.code);

  // S10 — bounded timeout, 5xx, hung auth service
  console.info("# S10 timeout / unavailable");
  R = await startRoom(21, 22); await drop(R.A); reset(); st.delay = () => 5000;
  const H = await client(); const t0 = Date.now(); send(H, { t: "join", code: R.code, name: "x", authToken: tk(21, "hang") });
  await until(() => H.errors.length > 0, 3000);
  ok(lastErr(H) && lastErr(H).code === "auth-recovery-failed" && Date.now() - t0 < 2500, "hung auth service: bounded by timeout, answered auth-recovery-failed", "ms=" + (Date.now() - t0));
  await wait(100); ok(R.room.recoveryAuth.inflight === 0 && G.inflight === 0, "  slot released after timeout");
  reset(); st.mode = () => "500"; const H2 = await client(); send(H2, { t: "join", code: R.code, name: "x", authToken: tk(21, "five") });
  await until(() => H2.errors.length > 0); ok(lastErr(H2).code === "auth-recovery-failed", "auth service 503: auth-recovery-failed, no seat taken");
  ok(H2.joined === 0 && S.cachedUserId(tk(21, "five")) === null, "  failures are not cached as identities");

  // S11 — per-socket serialisation
  console.info("# S11 one socket cannot stack requests");
  reset(); R = await startRoom(23, 24); await drop(R.A); reset(); st.delay = () => 300;
  const M = await client(); for (let i = 0; i < 5; i++) send(M, { t: "join", code: R.code, name: "x", authToken: junk() });
  await until(() => M.errors.length >= 5, 3000); ok(st.calls === 1 && st.max === 1, "5 joins from one socket dispatch exactly one request", "calls=" + st.calls);

  // S12 — cleanup / secrets
  console.info("# S12 bounded cleanup and no token leakage");
  await wait(300);
  ok(S.raFlights.size === 0 && G.inflight === 0, "no flights or in-flight slots left behind");
  ok(G.maxInflight <= LIM.GLOBAL_INFLIGHT, "global max in-flight never exceeded cap", "max=" + G.maxInflight);
  const sw = S.sweepNow(); ok(typeof sw === "object", "lifecycle sweep still runs");
  const leaked = logs.filter((l) => /eyJ[A-Za-z0-9_-]{20,}\.|junk\d+-j{10}|sigx{10}/.test(l)); ok(leaked.length === 0, "no raw auth token appears in server logs", leaked.slice(0, 1).join("|"));
  console.info("\nNOTES: " + notes.length + " limitation(s) asserted: " + JSON.stringify(notes));
  console.info("test-v157-authadmission: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.info("CRASH " + (e && e.stack || e)); process.exit(2); });
