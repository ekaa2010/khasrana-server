'use strict';
// V159 R2 F1: separate money/read budgets per account; retries of a known event never blocked by the money budget.
const { createGlue } = require('./economy-glue');
const crypto = require('crypto');
let pass = 0, fail = 0;
const ok = (c, m, d) => { if (c) { pass++; console.log('  ok  ' + m); } else { fail++; console.log('  FAIL ' + m + (d !== undefined ? ' :: ' + JSON.stringify(d) : '')); } };
const U1 = '11111111-1111-4111-8111-111111111111', U2 = '22222222-2222-4222-8222-222222222222';
function fakeEcon() {
  const wallets = new Map(), ops = new Map(), calls = [];
  return { calls, wallets,
    async core(op, uid, k, p) { calls.push(op); if (op === 'init') { if (!wallets.has(uid)) wallets.set(uid, { coins: 100000, inv: {} }); return {}; }
      const w = wallets.get(uid); const key = uid + op + k; if (ops.has(key)) return ops.get(key); let r;
      if (op === 'buy') { const c = 5 * p.qty; if (w.coins < c) throw Error('INSUFFICIENT_COINS'); w.coins -= c; w.inv[p.sku] = (w.inv[p.sku] || 0) + p.qty; r = { cost: c }; }
      else if (op === 'consume') { if (!(w.inv[p.sku] > 0)) throw Error('NO_STOCK'); w.inv[p.sku]--; r = {}; }
      else if (op === 'daily') { w.coins += 20; r = {}; }
      ops.set(key, r); return r; },
    async init(u) { await this.core('init', u, 'init'); return this.snapshot(u); },
    async snapshot(u) { calls.push('snapshot'); const w = wallets.get(u); return w && { coins: w.coins, inventory: { ...w.inv } }; },
    buy(u, s, q, e) { return this.core('buy', u, e, { sku: s, qty: q }); }, daily(u) { return this.core('daily', u, 'd'); },
    consume(u, s, e) { return this.core('consume', u, e, { sku: s }); }, async mission() { return {}; },
    async rpc() { calls.push('missions'); return {}; }, async health() { return { version: 153, fxCatalogVersion: 2, products: 18 }; } };
}
(async () => {
  let now = 1e12; const clock = () => now;
  const econ = fakeEcon(); const g = createGlue({ econ, fxStaging: true, clock });
  const tokens = { t1: U1, t2: U2 }; const validate = async (t) => { if (!tokens[t]) throw Error('x'); return tokens[t]; };
  const call = async (m, tok = 't1') => { let out; await g.handleEcon({}, { authToken: tok, req: 'r', fxCatalogVersion: 2, ...m }, (_, o) => { out = o; }, validate); return out; };
  const buy = (ev = crypto.randomUUID(), tok) => call({ op: 'buy', sku: 'laugh', qty: 1, event: ev }, tok);
  // normal store session: 20 purchases in one minute, each with the usual reads around it
  let okBuys = 0, refusedReads = 0;
  for (let i = 0; i < 20; i++) {
    const r1 = await call({ op: 'snapshot' }); if (!r1.ok) refusedReads++;
    if (i % 4 === 0) { const r2 = await call({ op: 'missions' }); if (!r2.ok) refusedReads++; }
    const b = await buy(); if (b.ok) okBuys++;
    now += 2500;
  }
  ok(okBuys === 20 && refusedReads === 0, '20 purchases in a minute succeed alongside 25 store reads (V158: refused from ~#10)', { okBuys, refusedReads });
  const lostEv = crypto.randomUUID();
  now += 100; let r = await buy(); ok(!r.ok && r.error === 'RATE_LIMIT', '21st NEW purchase inside the same minute is refused (money ceiling 20 unchanged)', r);
  ok(econ.wallets.get(U1).coins === 100000 - 100, 'refused purchase charged nothing', econ.wallets.get(U1).coins);
  // a retry of a purchase that already executed is answered even at the ceiling (reply-lost recovery)
  const g2econ = fakeEcon(); let now2 = 2e12; const g2 = createGlue({ econ: g2econ, fxStaging: true, clock: () => now2 });
  const call2 = async (m) => { let out; await g2.handleEcon({}, { authToken: 't1', req: 'r', fxCatalogVersion: 2, ...m }, (_, o) => { out = o; }, validate); return out; };
  const evA = crypto.randomUUID(); await call2({ op: 'buy', sku: 'laugh', qty: 1, event: evA });
  for (let i = 0; i < 19; i++) await call2({ op: 'buy', sku: 'laugh', qty: 1, event: crypto.randomUUID() });
  r = await call2({ op: 'buy', sku: 'laugh', qty: 1, event: evA });
  ok(r.ok && r.snapshot.coins === 100000 - 100 && r.snapshot.inventory.laugh === 20, 'at the ceiling, a retry of an already-executed event gets its result and charges nothing', r);
  r = await call2({ op: 'buy', sku: 'laugh', qty: 1, event: crypto.randomUUID() });
  ok(!r.ok && r.error === 'RATE_LIMIT', '...while a new event is still refused');
  // retries are bounded by the read budget (no free DB hammering)
  let refused = 0; for (let i = 0; i < 70; i++) { const x = await call2({ op: 'buy', sku: 'laugh', qty: 1, event: evA }); if (!x.ok && x.error === 'RATE_LIMIT') refused++; }
  ok(refused >= 10 && g2econ.wallets.get(U1).inv.laugh === 20, 'replay spam is capped by the read budget and never charges', { refused, inv: g2econ.wallets.get(U1).inv.laugh });
  // reads cannot starve money and vice versa
  const g3econ = fakeEcon(); let now3 = 3e12; const g3 = createGlue({ econ: g3econ, fxStaging: true, clock: () => now3 });
  const call3 = async (m, tok = 't1') => { let out; await g3.handleEcon({}, { authToken: tok, req: 'r', fxCatalogVersion: 2, ...m }, (_, o) => { out = o; }, validate); return out; };
  let reads = 0; for (let i = 0; i < 80; i++) { const x = await call3({ op: 'snapshot' }); if (x.ok) reads++; }
  ok(reads === 60, 'read budget is 60 per minute', reads);
  r = await call3({ op: 'buy', sku: 'laugh', qty: 1, event: crypto.randomUUID() });
  ok(r.ok, 'an exhausted read budget does not block a purchase', r);
  // account isolation
  r = await call3({ op: 'snapshot' }, 't2'); ok(r.ok, 'another account has its own budgets');
  // sliding window: not reset by a fixed-window boundary
  const g4econ = fakeEcon(); let now4 = 4e12 + 59000; const g4 = createGlue({ econ: g4econ, fxStaging: true, clock: () => now4 });
  const call4 = async (m) => { let out; await g4.handleEcon({}, { authToken: 't1', req: 'r', fxCatalogVersion: 2, ...m }, (_, o) => { out = o; }, validate); return out; };
  for (let i = 0; i < 20; i++) await call4({ op: 'buy', sku: 'laugh', qty: 1, event: crypto.randomUUID() });
  now4 += 2000; r = await call4({ op: 'buy', sku: 'laugh', qty: 1, event: crypto.randomUUID() });
  ok(!r.ok && r.error === 'RATE_LIMIT', 'no double burst across a minute boundary (sliding window)');
  now4 += 60000; r = await call4({ op: 'buy', sku: 'laugh', qty: 1, event: crypto.randomUUID() });
  ok(r.ok, 'budget returns after 60 s');
  // daily / consume_local_fx / mission are money ops
  const g5econ = fakeEcon(); const g5 = createGlue({ econ: g5econ, fxStaging: true, clock: () => 5e12 });
  const call5 = async (m) => { let out; await g5.handleEcon({}, { authToken: 't1', req: 'r', fxCatalogVersion: 2, ...m }, (_, o) => { out = o; }, validate); return out; };
  for (let i = 0; i < 10; i++) await call5({ op: 'buy', sku: 'laugh', qty: 25, event: crypto.randomUUID() });
  for (let i = 0; i < 10; i++) await call5({ op: 'consume_local_fx', sku: 'laugh', event: crypto.randomUUID() });
  r = await call5({ op: 'daily' }); ok(!r.ok && r.error === 'RATE_LIMIT', 'buy + consume_local_fx + daily share the 20 money budget');
  r = await call5({ op: 'snapshot' }); ok(r.ok, 'reads still answered when the money budget is full');
  // a bad token never consumes anyone's budget
  r = await call5({ op: 'snapshot', authToken: 'bad' }); ok(!r.ok && r.error === 'AUTH', 'authentication still required on every message');
  console.log('\ntest-v159r2-ratelimit: ' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('CRASH', e); process.exit(2); });
