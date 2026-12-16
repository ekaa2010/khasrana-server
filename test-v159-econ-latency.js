'use strict';
// V159: economy request path — fewer sequential DB round trips with identical authority/idempotency.
const assert = require('assert');
const { createGlue } = require('./economy-glue');
let pass = 0, fail = 0;
const ok = (c, m, d) => { if (c) { pass++; console.log('  ok  ' + m); } else { fail++; console.log('  FAIL ' + m + (d ? ' :: ' + d : '')); } };
const U1 = '11111111-1111-4111-8111-111111111111', U2 = '22222222-2222-4222-8222-222222222222';
function fakeEcon() {
  const calls = [], wallets = new Map(), ops = new Map();
  const e = {
    calls, wallets,
    async core(op, uid, k, payload) {
      calls.push('core:' + op);
      if (op === 'init') { if (!wallets.has(uid)) wallets.set(uid, { coins: 200, inv: {} }); return { ok: true }; }
      const w = wallets.get(uid); if (!w) throw Error('ECONOMY_DB_400_NO_WALLET');
      const key = uid + op + k; if (ops.has(key)) return ops.get(key);
      let r;
      if (op === 'buy') { const cost = 10 * payload.qty; if (w.coins < cost) throw Error('ECONOMY_DB_400_INSUFFICIENT_COINS'); w.coins -= cost; w.inv[payload.sku] = (w.inv[payload.sku] || 0) + payload.qty; r = { cost }; }
      else if (op === 'daily') { w.coins += 20; r = { coins: 20 }; }
      else if (op === 'consume') { if (!(w.inv[payload.sku] > 0)) throw Error('ECONOMY_DB_400_NO_STOCK'); w.inv[payload.sku]--; r = { remaining: w.inv[payload.sku] }; }
      ops.set(key, r); return r;
    },
    async init(uid) { await this.core('init', uid, 'init'); return this.snapshot(uid); },
    async snapshot(uid) { calls.push('snapshot'); const w = wallets.get(uid); return w ? { coins: w.coins, inventory: { ...w.inv } } : null; },
    buy(uid, sku, qty, ev) { return this.core('buy', uid, ev, { sku, qty }); },
    daily(uid) { return this.core('daily', uid, 'daily'); },
    consume(uid, sku, ev) { return this.core('consume', uid, ev, { sku }); },
    async health() { return { version: 153, fxCatalogVersion: 2, products: 18 }; },
  };
  return e;
}
(async () => {
  const econ = fakeEcon(); let validations = 0;
  const g = createGlue({ econ, fxStaging: true });
  const out = [];
  const send = (ws, m) => out.push(m);
  const tokens = { 'tok-u1': U1, 'tok-u2': U2 };
  const validate = async (t) => { validations++; if (!tokens[t]) throw Error('bad'); return tokens[t]; };
  const call = async (m) => { out.length = 0; await g.handleEcon({}, m, send, validate); return out[0]; };
  const ev = () => require('crypto').randomUUID();
  let n = econ.calls.length; let r = await call({ op: 'snapshot', authToken: 'tok-u1', req: 'a' });
  ok(r.ok && r.snapshot.coins === 200 && r.snapshot.fxCatalogVersion === 2, 'first snapshot creates the wallet and returns it');
  ok(econ.calls.length - n === 2, 'first snapshot = init + snapshot (2 DB calls, as before)', econ.calls.slice(n).join(','));
  n = econ.calls.length; r = await call({ op: 'snapshot', authToken: 'tok-u1', req: 'b' });
  ok(r.ok && econ.calls.length - n === 1, 'later snapshot = 1 DB call (V158: 2)', econ.calls.slice(n).join(','));
  const e1 = ev(); n = econ.calls.length; r = await call({ op: 'buy', sku: 'laugh', qty: 5, event: e1, fxCatalogVersion: 2, authToken: 'tok-u1', req: 'c' });
  ok(r.ok && r.snapshot.coins === 150 && r.snapshot.inventory.laugh === 5, 'buy returns the post-purchase snapshot');
  ok(econ.calls.length - n === 2, 'buy = buy + snapshot (2 DB calls; V158: init + snapshot + buy + snapshot = 4)', econ.calls.slice(n).join(','));
  r = await call({ op: 'buy', sku: 'laugh', qty: 5, event: e1, fxCatalogVersion: 2, authToken: 'tok-u1', req: 'd' });
  ok(r.ok && r.snapshot.coins === 150 && r.snapshot.inventory.laugh === 5, 'replaying the same purchase event charges nothing more (idempotent)');
  r = await call({ op: 'buy', sku: 'laugh', qty: 25, event: ev(), fxCatalogVersion: 2, authToken: 'tok-u1', req: 'e' });
  ok(!r.ok && r.error === 'INSUFFICIENT_COINS' && econ.wallets.get(U1).coins === 150, 'insufficient coins: refused, nothing charged');
  r = await call({ op: 'buy', sku: 'laugh', qty: 5, event: ev(), fxCatalogVersion: 1, authToken: 'tok-u1', req: 'f' });
  ok(!r.ok && r.error === 'FX_UPDATE_REQUIRED', 'stale catalog still refused');
  r = await call({ op: 'buy', sku: 'laugh', qty: 3, event: ev(), fxCatalogVersion: 2, authToken: 'tok-u1', req: 'g' });
  ok(!r.ok && r.error === 'BAD_BUY', 'bad quantity still refused');
  const v0 = validations; r = await call({ op: 'snapshot', authToken: 'nope', req: 'h' });
  ok(!r.ok && r.error === 'AUTH' && validations === v0 + 1, 'every message is still authenticated (bad token -> AUTH)');
  // a different user is initialised on first touch, never borrowing U1's state
  n = econ.calls.length; r = await call({ op: 'buy', sku: 'wave', qty: 1, event: ev(), fxCatalogVersion: 2, authToken: 'tok-u2', req: 'i' });
  ok(r.ok && r.snapshot.coins === 190 && econ.calls.slice(n)[0] === 'core:init', 'first operation of another user runs init first', econ.calls.slice(n).join(','));
  // wallet vanished under a cached uid -> NO_WALLET -> re-init + same event retried once
  econ.wallets.delete(U2); const e2 = ev(); n = econ.calls.length;
  r = await call({ op: 'buy', sku: 'wave', qty: 1, event: e2, fxCatalogVersion: 2, authToken: 'tok-u2', req: 'j' });
  ok(r.ok && econ.calls.slice(n).join(',') === 'core:buy,core:init,core:buy,snapshot', 'NO_WALLET: init then the SAME event retried once', econ.calls.slice(n).join(','));
  r = await call({ op: 'daily', authToken: 'tok-u1', req: 'k' });
  ok(r.ok && r.snapshot.coins === 170, 'daily reward path unchanged (+20)');
  const e3 = ev(); r = await call({ op: 'consume_local_fx', sku: 'laugh', event: e3, fxCatalogVersion: 2, authToken: 'tok-u1', req: 'l' });
  ok(r.ok && r.snapshot.inventory.laugh === 4, 'local FX consume returns the updated stock');
  // rate limit unchanged: 21st non-snapshot op inside a minute is refused
  const g2 = createGlue({ econ: fakeEcon(), fxStaging: true }); let last;
  for (let i = 0; i < 21; i++) { out.length = 0; await g2.handleEcon({}, { op: 'daily', authToken: 'tok-u1', req: 'r' + i }, send, validate); last = out[0]; }
  ok(!last.ok && last.error === 'RATE_LIMIT', 'per-user rate limit unchanged (20 ops / minute)');
  console.log('\ntest-v159-econ-latency: ' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('CRASH', e); process.exit(2); });
