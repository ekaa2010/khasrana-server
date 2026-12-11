"use strict";
// V157 (Moss, post-ChatGPT-review): the positive token cache must never
// outlive the credential itself. Regression suite for the gap ChatGPT's
// probe demonstrated against the corrected candidate: an EXPIRED JWT with
// an UNEXPIRED cache entry was accepted by cachedUserId (and by the cache
// fast path in validateTokenDetailed), because only the cache TTL was
// checked. The fake auth endpoint here behaves like real Supabase: it
// rejects expired tokens with 401. No production contact.
const http = require("http"), path = require("path"), os = require("os");
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const nowS = () => Math.floor(Date.now() / 1000);
const jwt = (sub, exp) => b64({ alg: "HS256", typ: "JWT" }) + "." + b64({ sub, exp }) + ".sig" + "x".repeat(16);
const st = { calls: 0, byTok: new Map() };
const stub = http.createServer((req, res) => {
  if (!req.url.startsWith("/auth/v1/user")) { res.statusCode = 404; return res.end("{}"); }
  const tok = (req.headers.authorization || "").replace(/^Bearer /, "");
  st.calls++; st.byTok.set(tok, (st.byTok.get(tok) || 0) + 1);
  let payload = null;
  try { payload = JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString()); } catch { }
  res.setHeader("content-type", "application/json");
  if (!payload || !payload.sub) { res.statusCode = 401; return res.end("{}"); }
  if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now()) { res.statusCode = 401; return res.end(JSON.stringify({ message: "token is expired" })); }
  res.end(JSON.stringify({ id: payload.sub }));
});
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) { pass++; console.log("PASS  " + l); } else { fail++; console.log("FAIL  " + l + (x ? "  " + x : "")); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { KHASRANA_SB_URL: "http://127.0.0.1:" + stub.address().port,
    KHASRANA_OUTBOX_PATH: path.join(os.tmpdir(), "v157ce-ob-" + process.pid), KHASRANA_DEADLETTER_PATH: path.join(os.tmpdir(), "v157ce-dl-" + process.pid) });
  delete process.env.SUPABASE_SERVICE_KEY;
  const S = require("./server.js");
  const cache = S._internals.tokenCache;

  // 1) ChatGPT probe reproduction: expired JWT + live cache entry.
  const expiredTok = jwt("uid-ghost", nowS() - 600);
  cache.set(expiredTok, { userId: "uid-ghost", exp: Date.now() + 300000 });
  ok(S.cachedUserId(expiredTok) === null, "expired JWT is NOT served by cachedUserId peek despite live cache entry");
  const before = st.byTok.get(expiredTok) || 0;
  const r1 = await S.validateTokenDetailed(expiredTok, 0);
  ok(r1.uid === null && r1.status === "invalid", "expired JWT is NOT served by validateTokenDetailed cache path", JSON.stringify(r1));
  ok((st.byTok.get(expiredTok) || 0) === before + 1, "expired cache hit fell through to a live validation dispatch");
  ok(!cache.has(expiredTok), "expired cache entry was evicted / not re-cached");

  // 2) Valid token: cached normally, second call is a cache hit.
  const goodTok = jwt("uid-good", nowS() + 3600);
  const g1 = await S.validateTokenDetailed(goodTok, 0);
  ok(g1.uid === "uid-good" && !g1.cached, "valid token validates live");
  const g2 = await S.validateTokenDetailed(goodTok, 0);
  ok(g2.uid === "uid-good" && g2.cached === true && (st.byTok.get(goodTok) || 0) === 1, "valid token second call served from cache (no extra dispatch)");
  ok(S.cachedUserId(goodTok) === "uid-good", "cachedUserId returns uid for a valid cached token");

  // 3) Cache entry is capped at the token's own expiry.
  const shortTok = jwt("uid-short", nowS() + 60);
  await S.validateTokenDetailed(shortTok, 0);
  const e3 = cache.get(shortTok);
  ok(e3 && e3.exp <= (nowS() + 60) * 1000 + 50 && e3.exp < Date.now() + 5 * 60 * 1000, "cache entry exp capped at JWT exp (not the full 5-min TTL)", e3 && String(e3.exp));

  // 4) Nearly-expired token: once its exp passes, every fast path refuses it.
  const nearTok = jwt("uid-near", nowS() + 2);
  const n1 = await S.validateTokenDetailed(nearTok, 0);
  ok(n1.uid === "uid-near", "nearly-expired token validates while still valid");
  await wait(2600);
  ok(S.cachedUserId(nearTok) === null, "after exp passes, cachedUserId refuses the token");
  const n2 = await S.validateTokenDetailed(nearTok, 0);
  ok(n2.uid === null && n2.status === "invalid", "after exp passes, validateTokenDetailed goes live and is rejected");

  // 5) Cache refresh: stale-TTL entry revalidates live and re-caches.
  const refTok = jwt("uid-refresh", nowS() + 3600);
  await S.validateTokenDetailed(refTok, 0);
  const callsBefore = st.byTok.get(refTok) || 0;
  cache.set(refTok, { userId: "uid-refresh", exp: Date.now() - 1 }); // TTL lapsed, JWT still valid
  const r5 = await S.validateTokenDetailed(refTok, 0);
  ok(r5.uid === "uid-refresh" && (st.byTok.get(refTok) || 0) === callsBefore + 1, "lapsed-TTL entry revalidates live and succeeds");
  ok(cache.get(refTok).exp > Date.now() + 60000, "revalidation re-cached with a fresh TTL");

  // 6) trustedOwnerSeat: bound token works unexpired, refuses expired.
  const mkRoom = (tok, uid) => ({ phase: "playing", seats: [
    { userId: uid, verifiedAuth: { token: tok, uid }, bot: false, departed: false, connected: false, ws: null, token: "seat-tok", dcAt: Date.now() - 1000 },
    { userId: "other", bot: false, departed: false, connected: true, ws: {}, token: "t2", dcAt: 0 } ] });
  const boundGood = jwt("uid-owner", nowS() + 3600);
  ok(S.trustedOwnerSeat(mkRoom(boundGood, "uid-owner"), boundGood, Date.now(), 180000) === 0, "trusted owner seat: unexpired bound token recovers with no dispatch");
  const boundBad = jwt("uid-owner", nowS() - 5);
  ok(S.trustedOwnerSeat(mkRoom(boundBad, "uid-owner"), boundBad, Date.now(), 180000) === -1, "trusted owner seat: expired bound token is refused");

  // 7) Garbage / non-JWT tokens fail closed without a dispatch.
  const calls0 = st.calls;
  ok(S.cachedUserId("not-a-jwt-at-all-0123456789") === null, "cachedUserId: non-JWT token -> null");
  const r7 = await S.validateTokenDetailed("short", 0);
  ok(r7.status === "invalid" && st.calls === calls0, "validateTokenDetailed: short token -> invalid, no dispatch");

  console.log(`\ntest-v157-cacheexpiry: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
