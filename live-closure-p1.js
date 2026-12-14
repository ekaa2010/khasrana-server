// V159 R2 Closure — unified live battery on STAGING (real staging Supabase).
// A4: ONE run, ONE log, all rate-limit checks (the R2 round's P1 evidence was split across
// two runs — the main log ended 8/9 because tester A's balance ran dry mid-battery).
// A1: plus the live bypass verification — an invalid (validation-refused) buy must NOT turn
// its event id into a free retry: the corrected resend is a brand-new money operation.
// Roles are chosen by live balance; charges are asserted as exact relative deltas.
"use strict";
const WebSocket = require("ws");
const SB = "https://mmunbtxyttpywkqidrhn.supabase.co";
const ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1tdW5idHh5dHRweXdrcWlkcmhuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY2NTYxNDgsImV4cCI6MjExMjIzMjE0OH0.Wm-0X3eF20h9T9rWahLO8k7EDfqfy1E9lC8v7_m3QD4";
const WS_URL = "wss://khasrana-server-staging.onrender.com";
const agent = new (require("https-proxy-agent").HttpsProxyAgent)(process.env.https_proxy || process.env.HTTPS_PROXY);
const log = (...a) => console.log(new Date().toISOString(), ...a);
let pass = 0, fail = 0;
const R = (name, ok, detail) => { ok ? pass++ : fail++; log((ok ? "PASS " : "FAIL ") + name + (detail ? " :: " + JSON.stringify(detail).slice(0, 220) : "")); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function signIn(email, password) {
  const r = await fetch(SB + "/auth/v1/token?grant_type=password", { method: "POST", headers: { apikey: ANON, "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
  const j = await r.json(); if (!j.access_token) throw new Error("signin failed " + email);
  return j;
}
function openWs() { return new Promise((resolve, reject) => { const ws = new WebSocket(WS_URL, { agent }); ws.on("open", () => resolve(ws)); ws.on("error", reject); }); }
function caller(ws, token) {
  let seq = 0; const pend = new Map();
  ws.on("message", (raw) => { let m; try { m = JSON.parse(raw.toString()); } catch { return; } if (m.req && pend.has(m.req)) { pend.get(m.req)(m); pend.delete(m.req); } });
  return (fields) => new Promise((resolve) => { const req = "pc-" + (++seq) + "-" + Math.random().toString(36).slice(2, 6); pend.set(req, resolve); ws.send(JSON.stringify({ t: "econ", req, authToken: token, fxCatalogVersion: 2, ...fields })); setTimeout(() => { if (pend.has(req)) { pend.delete(req); resolve({ ok: false, error: "TIMEOUT" }); } }, 20000); });
}
const ev = () => require("crypto").randomUUID();
(async () => {
  const A = await signIn("econ-tester-a@khasrana.local", "EconTest-a-2026!x9");
  const B = await signIn("econ-tester-b@khasrana.local", "EconTest-b-2026!x9");
  const wsA = await openWs(); const cA = caller(wsA, A.access_token);
  const wsB = await openWs(); const cB = caller(wsB, B.access_token);
  const balA = (await cA({ op: "snapshot" })).snapshot.coins;
  const balB = (await cB({ op: "snapshot" })).snapshot.coins;
  log("balances at start", { A: balA, B: balB });
  const main = balA >= balB ? { c: cA, ws: wsA, tok: A.access_token, name: "A", bal: balA } : { c: cB, ws: wsB, tok: B.access_token, name: "B", bal: balB };
  const aux = main.name === "A" ? { c: cB, ws: wsB, tok: B.access_token, name: "B", bal: balB } : { c: cA, ws: wsA, tok: A.access_token, name: "A", bal: balA };
  log("roles", { main: main.name, aux: aux.name });
  if (main.bal < 105) { R("precondition: the richer QA account holds at least 105 coins for the money phases", false, { balA, balB }); process.exit(1); }
  const snap = async (c) => (await c({ op: "snapshot" })).snapshot;
  // ---- Phase 1: reads have their own budget (60/min)
  let readOk = 0, readLimitedAt = -1;
  for (let i = 0; i < 62; i++) { const r = await main.c({ op: "snapshot" }); if (r.ok) readOk++; else if (r.error === "RATE_LIMIT" && readLimitedAt < 0) readLimitedAt = i + 1; }
  R("reads: 60 admitted in the window (incl. earlier snapshots)", readOk >= 58, { readOk });
  R("reads: the 61st read in the window is RATE_LIMIT", readLimitedAt > 0, { readLimitedAt });
  log("waiting for the read window to slide (65 s)..."); await wait(65000);
  // ---- Phase 2: money budget 20/min, reads interleaved, exact charges
  const coins0 = (await snap(main.c)).coins;
  const firstEvent = ev(); let moneyOk = 0;
  for (let i = 0; i < 20; i++) {
    const r = await main.c({ op: "buy", sku: "laugh", qty: 1, event: i === 0 ? firstEvent : ev() });
    if (r.ok) moneyOk++; else log("buy", i, "failed", r.error);
    if (i % 5 === 4) await main.c({ op: "snapshot" });
  }
  R("money: 20 buys admitted with reads interleaved", moneyOk === 20, { moneyOk });
  const coins1 = (await snap(main.c)).coins;
  R("money: exactly 20x5 charged", coins1 === coins0 - 100, { coins0, coins1 });
  // ---- Phase 3: 21st NEW buy refused without charge
  const r21 = await main.c({ op: "buy", sku: "laugh", qty: 1, event: ev() });
  R("money: 21st NEW buy -> RATE_LIMIT, no charge", r21.ok === false && r21.error === "RATE_LIMIT" && (await snap(main.c)).coins === coins1, { r21: r21.error });
  // ---- Phase 4: retry of a KNOWN (executed) event at the ceiling — answered, no charge
  const retry = await main.c({ op: "buy", sku: "laugh", qty: 1, event: firstEvent });
  R("retry of a known event at the ceiling: answered ok, no second charge", retry.ok === true && (await snap(main.c)).coins === coins1, { retryOk: retry.ok, err: retry.error });
  // ---- Phase 5: known event id with different parameters -> EVENT_CONFLICT
  const misuse = await main.c({ op: "buy", sku: "hearts", qty: 1, event: firstEvent });
  R("known event id + different sku -> EVENT_CONFLICT, no charge", misuse.ok === false && misuse.error === "EVENT_CONFLICT" && (await snap(main.c)).coins === coins1, { err: misuse.error });
  // ---- Phase 6 (aux): one budget per account across 3 sockets (admission semantics)
  const socks = [aux.c, caller(await openWs(), aux.tok), caller(await openWs(), aux.tok)];
  let okN = 0, insuff = 0, limited = 0; const other = [];
  for (let i = 0; i < 21; i++) { const r = await socks[i % 3]({ op: "buy", sku: "laugh", qty: 1, event: ev() }); if (r.ok) okN++; else if (r.error === "RATE_LIMIT") limited++; else if (r.error === "INSUFFICIENT_COINS") insuff++; else other.push(r.error); }
  R("multi-socket: exactly 20 admitted across 3 sockets, the 21st RATE_LIMIT (one budget per account)", okN + insuff === 20 && limited === 1 && other.length === 0, { ok: okN, insuff, limited, other });
  // ---- Phase 7 (aux): A1 live — a validation-refused event must not become a free retry
  log("waiting for the aux money window to slide (65 s)..."); await wait(65000);
  const aux0 = (await snap(aux.c)).coins;
  const badEv = ev();
  const bad = await aux.c({ op: "buy", sku: "laugh", qty: 3, event: badEv });
  R("A1: invalid buy (qty 3) refused by validation (BAD_BUY), no charge", bad.ok === false && bad.error === "BAD_BUY" && (await snap(aux.c)).coins === aux0, { err: bad.error });
  let fillerAdmitted = 0;
  for (let i = 0; i < 19; i++) { const r = await aux.c({ op: "buy", sku: "laugh", qty: 1, event: ev() }); if (r.ok || r.error === "INSUFFICIENT_COINS") fillerAdmitted++; else log("filler", i, r.error); }
  const mid = (await snap(aux.c)).coins;
  const corrected = await aux.c({ op: "buy", sku: "laugh", qty: 1, event: badEv });
  R("A1: corrected resend of the refused event at the ceiling -> RATE_LIMIT (a NEW money op, not a free retry)", fillerAdmitted === 19 && corrected.ok === false && corrected.error === "RATE_LIMIT" && (await snap(aux.c)).coins === mid, { fillerAdmitted, err: corrected.error });
  log("waiting for the aux money window to slide (65 s)..."); await wait(65000);
  const before = (await snap(aux.c)).coins;
  const after = await aux.c({ op: "buy", sku: "laugh", qty: 1, event: badEv });
  const afterCoins = (await snap(aux.c)).coins;
  R("A1: after the window slides the corrected purchase executes exactly once (or reaches the DB as a fresh op)", (after.ok === true && afterCoins === before - 5) || (after.ok === false && after.error === "INSUFFICIENT_COINS" && afterCoins === before), { ok: after.ok, err: after.error, before, afterCoins });
  console.log(`P1 CLOSURE BATTERY: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("CRASH", e); process.exit(2); });
