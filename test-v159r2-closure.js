'use strict';
// V159 R2 Closure (A1): rate-limit bypass negative regressions.
// The R2 glue registered an event id as "known" when the limiter admitted the request — BEFORE
// validation or execution. An invalid or refused request therefore turned its event id into an
// unrestricted read-billed retry: correct the request, resend the same id, and the purchase
// executed without touching the 20/min money budget. These tests pin the corrected state machine:
// an event exists only once its database call is made; definitive refusals erase it; only
// in-flight or executed events earn read-billed retries (answered idempotently by the database).
const { createGlue } = require('./economy-glue');
const crypto = require('crypto');
let pass = 0, fail = 0;
const ok = (c, m, d) => { if (c) { pass++; console.log('  ok  ' + m); } else { fail++; console.log('  FAIL ' + m + (d !== undefined ? ' :: ' + JSON.stringify(d) : '')); } };
const U1 = '11111111-1111-4111-8111-111111111111', U2 = '22222222-2222-4222-8222-222222222222';
function fakeEcon() {
  const wallets = new Map(), ops = new Map(), calls = [];
  return { calls, wallets,
    async core(op, uid, k, p) { calls.push(op); if (op === 'init') { if (!wallets.has(uid)) wallets.set(uid, { coins: 100000, inv: {} }); return {}; }
      const w = wallets.get(uid); const key = uid + op + k;
      if (ops.has(key)) { const rec = ops.get(key); if (op === 'buy' && (rec.sku !== p.sku || rec.qty !== p.qty)) throw Error('EVENT_CONFLICT'); return rec.r; }
      let r;
      if (op === 'buy') { const c = 5 * p.qty; if (w.coins < c) throw Error('INSUFFICIENT_COINS'); w.coins -= c; w.inv[p.sku] = (w.inv[p.sku] || 0) + p.qty; r = { cost: c }; }
      else if (op === 'consume') { if (!(w.inv[p.sku] > 0)) throw Error('NO_STOCK'); w.inv[p.sku]--; r = {}; }
      else if (op === 'daily') { w.coins += 20; r = {}; }
      ops.set(key, { r, sku: p && p.sku, qty: p && p.qty }); return r; },
    async init(u) { await this.core('init', u, 'init'); return this.snapshot(u); },
    async snapshot(u) { const w = wallets.get(u); return w && { coins: w.coins, inventory: { ...w.inv } }; },
    buy(u, s, q, e) { return this.core('buy', u, e, { sku: s, qty: q }); }, daily(u) { return this.core('daily', u, 'd'); },
    consume(u, s, e) { return this.core('consume', u, e, { sku: s }); }, async mission() { return {}; },
    async rpc() { return {}; }, async health() { return { version: 153, fxCatalogVersion: 2, products: 18 }; } };
}
function rig(econ, clock) {
  const g = createGlue({ econ, fxStaging: true, clock });
  const tokens = { t1: U1, t2: U2 }; const validate = async (t) => { if (!tokens[t]) throw Error('x'); return tokens[t]; };
  const call = async (m, tok = 't1') => { let out; await g.handleEcon({}, { authToken: tok, req: 'r', fxCatalogVersion: 2, ...m }, (_, o) => { out = o; }, validate); return out; };
  return { g, call, buy: (ev, qty = 1, tok) => call({ op: 'buy', sku: 'laugh', qty, event: ev }, tok) };
}
(async () => {
  // ---- T1: ChatGPT's vector — invalid registration, then a corrected resend of the same event id.
  {
    let now = 1e12; const econ = fakeEcon(); const { call, buy } = rig(econ, () => now);
    const ev = crypto.randomUUID();
    let r = await buy(ev, 3); // qty 3 is not buyable -> BAD_BUY, after limiter admission
    ok(!r.ok && r.error === 'BAD_BUY', 'T1 invalid buy refused by validation (BAD_BUY)', r);
    for (let i = 0; i < 19; i++) await buy(crypto.randomUUID()); // fill the money window: 1 (invalid) + 19 = 20
    r = await buy(ev, 1); // the corrected resend of the SAME event id
    ok(!r.ok && r.error === 'RATE_LIMIT' && econ.wallets.get(U1).inv.laugh === 19,
      'T1 corrected resend of a validation-refused event is a NEW money op: refused at the ceiling, no execution', { r, inv: econ.wallets.get(U1).inv.laugh });
    now += 61000;
    r = await buy(ev, 1);
    ok(r.ok && econ.wallets.get(U1).inv.laugh === 20, 'T1 after the window slides the corrected purchase executes exactly once', { r: r.ok, inv: econ.wallets.get(U1).inv.laugh });
  }
  // ---- T2: the full interleave — 40 (invalid, corrected) pairs in one minute execute NOTHING extra.
  {
    let now = 2e12; const econ = fakeEcon(); const { buy } = rig(econ, () => now);
    let executions = 0;
    for (let i = 0; i < 40; i++) {
      const ev = crypto.randomUUID();
      await buy(ev, 3);                    // invalid attempt
      const r = await buy(ev, 1);          // corrected resend, same id
      if (r.ok) executions++;
    }
    ok(executions === 10 && econ.calls.filter((c) => c === 'buy').length === 10,
      'T2 40 invalid+corrected pairs in one minute: executions bounded by the money budget itself (each executed pair spent 2 of the 20 money slots — zero read-billed executions; the pre-fix glue executed 20)', { executions, buyCalls: econ.calls.filter((c) => c === 'buy').length });
    // and the plain ceiling still holds for 40 distinct valid buys
    let okBuys = 0, limited = 0;
    for (let i = 0; i < 40; i++) { const r = await buy(crypto.randomUUID()); if (r.ok) okBuys++; else if (r.error === 'RATE_LIMIT') limited++; }
    ok(okBuys === 0 && limited === 40, 'T2 the same minute stays closed to new purchases (window already spent by the invalid attempts)', { okBuys, limited });
  }
  // ---- T3: a database-refused event (INSUFFICIENT_COINS) does not become a free retry either.
  {
    let now = 3e12; const econ = fakeEcon(); const { buy } = rig(econ, () => now);
    await buy(crypto.randomUUID()); // creates the wallet
    econ.wallets.get(U1).coins = 3; // cannot afford laugh (5)
    const ev = crypto.randomUUID();
    let r = await buy(ev);
    ok(!r.ok && r.error === 'INSUFFICIENT_COINS', 'T3 unaffordable buy refused by the database', r);
    econ.wallets.get(U1).coins = 100000; // the player earns coins
    for (let i = 0; i < 19; i++) await buy(crypto.randomUUID()); // window: refusal (1) + 19 = 20
    r = await buy(ev);
    ok(!r.ok && r.error === 'RATE_LIMIT', 'T3 resend of a database-refused event is a NEW money op: refused at the ceiling', r);
    now += 61000;
    r = await buy(ev);
    ok(r.ok && econ.wallets.get(U1).inv.laugh === 20, 'T3 after the window slides the resend executes exactly once', { ok: r.ok, inv: econ.wallets.get(U1).inv.laugh });
  }
  // ---- T4: an executed event stays recoverable at the ceiling, without a second charge (unchanged R2 promise).
  {
    let now = 4e12; const econ = fakeEcon(); const { buy } = rig(econ, () => now);
    const ev = crypto.randomUUID();
    let r = await buy(ev); ok(r.ok, 'T4 original purchase executes', r);
    for (let i = 0; i < 19; i++) await buy(crypto.randomUUID());
    const coinsBefore = econ.wallets.get(U1).coins;
    r = await buy(ev);
    ok(r.ok && econ.wallets.get(U1).coins === coinsBefore && econ.wallets.get(U1).inv.laugh === 20,
      'T4 retry of an EXECUTED event at the ceiling: answered, no second charge', { ok: r.ok, coins: econ.wallets.get(U1).coins });
    r = await buy(ev, 5);
    ok(!r.ok && r.error === 'EVENT_CONFLICT', 'T4 the executed event with different parameters is a conflict, never a second purchase', r);
  }
  // ---- T5: ambiguous database failure (reply lost AFTER execution) keeps one-charge recovery.
  {
    let now = 5e12; const econ = fakeEcon(); const { buy } = rig(econ, () => now);
    const ev = crypto.randomUUID();
    const origBuy = econ.buy.bind(econ); let dropped = false;
    econ.buy = async (u, s, q, e) => { const r = await origBuy(u, s, q, e); if (!dropped) { dropped = true; throw Error('socket hang up'); } return r; };
    let r = await buy(ev);
    ok(!r.ok && r.error === 'ECONOMY_TEMPORARY', 'T5 first attempt: database executed but the reply was lost (ambiguous)', r);
    r = await buy(ev);
    ok(r.ok && econ.wallets.get(U1).inv.laugh === 1 && econ.wallets.get(U1).coins === 100000 - 5,
      'T5 retry after an ambiguous failure: answered from the database record, charged exactly once', { ok: r.ok, inv: econ.wallets.get(U1).inv.laugh, coins: econ.wallets.get(U1).coins });
  }
  // ---- T6: account isolation of the event registry.
  {
    let now = 6e12; const econ = fakeEcon(); const { buy } = rig(econ, () => now);
    const ev = crypto.randomUUID();
    let r = await buy(ev, 1, 't1'); ok(r.ok, 'T6 account 1 executes its event', r);
    r = await buy(ev, 1, 't2');
    ok(r.ok && econ.wallets.get(U2).inv.laugh === 1 && econ.wallets.get(U2).coins === 100000 - 5,
      'T6 the same event id under another account is that account\'s own purchase (isolation kept)', { ok: r.ok, coins: econ.wallets.get(U2).coins });
  }
  console.log('\ntest-v159r2-closure: ' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('CRASH', e); process.exit(2); });
