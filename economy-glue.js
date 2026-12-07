'use strict';
/* KHASRANA ECONOMY V1 — server glue (STAGING).
 * Authoritative economy via the package's Supabase adapter (service-role
 * RPCs). Rules of engagement for this phase:
 *  - ROYAL and PAYMENTS and TOURNAMENTS are NOT wired here at all
 *    (feature-flagged off upstream; royalEnabled stays false).
 *  - Match settlement is SERVER-INTERNAL only (called from
 *    recordFinishedMatch). It is never reachable from a client message.
 *  - Client econ ops arrive on {t:"econ"} and are bound to the UID from
 *    validateToken(authToken) — a client-supplied uid is never read.
 *  - Every mutating call carries a stable event id; failed calls land in
 *    a file outbox and retry with the SAME id (the RPCs are idempotent),
 *    so a crash/retry can never double-pay or double-charge.
 */
const fs = require('fs');
const path = require('path');
const { SupabaseEconomy } = require('./economy-adapter');

const ENABLED = process.env.ECONOMY_ENABLED === '1';
const OUTBOX_FILE = path.join(__dirname, 'data', 'econ-outbox.jsonl');
const FX_SKU = { dragon: 'dragon', wave: 'wave', tomato: 'tomato', bomb: 'bomb', chickenfly: 'chicken', freeze: 'freeze', punch: 'punch', hearts: 'hearts' };

let econ = null;
function init(sbUrl, serviceKey) {
  if (!ENABLED) { console.log('[econ] disabled (ECONOMY_ENABLED!=1)'); return null; }
  if (!serviceKey) { console.warn('[econ] SUPABASE_SERVICE_KEY missing — economy disabled'); return null; }
  econ = new SupabaseEconomy({ url: sbUrl, key: serviceKey, royalEnabled: false });
  console.log('[econ] enabled (royal/payments/tournaments OFF)');
  setInterval(flushOutbox, 30000).unref();
  return econ;
}
function available() { return !!econ; }

/* ---------------- outbox (durable retry, same event id) ---------------- */
function outboxPush(entry) {
  try { fs.appendFileSync(OUTBOX_FILE, JSON.stringify({ ...entry, at: Date.now() }) + '\n'); }
  catch (e) { console.warn('[econ] outbox write failed', e.message); }
}
async function runEntry(e) {
  if (e.kind === 'freeFinish') return econ.freeFinish(e.payload);
  if (e.kind === 'consume') return econ.consume(e.payload.uid, e.payload.sku, e.payload.event);
  throw new Error('bad outbox kind');
}
async function flushOutbox() {
  if (!econ) return;
  let lines = [];
  try { lines = fs.readFileSync(OUTBOX_FILE, 'utf8').split('\n').filter(Boolean); } catch { return; }
  if (!lines.length) return;
  const keep = [];
  for (const line of lines) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    try { await runEntry(e); }
    catch (err) { e.tries = (e.tries || 0) + 1; if (e.tries < 40) keep.push(JSON.stringify(e)); else console.warn('[econ] outbox entry dropped after 40 tries', e.kind); }
  }
  try { fs.writeFileSync(OUTBOX_FILE, keep.length ? keep.join('\n') + '\n' : ''); } catch { /* noop */ }
}
async function withOutbox(kind, payload, fn) {
  try { return await fn(); }
  catch (e) { outboxPush({ kind, payload }); throw e; }
}

/* ---------------- free online match settlement ----------------
 * Mirrors recordingPlan's outcome classes:
 *  - participants: account-bound human seats that finished, plus
 *    departed seats at >=75% progress (recorded as losses in ranked).
 *  - forfeits: the departed among them (economy pays them nothing).
 *  - departed <75% and bot/guest seats are excluded entirely.
 *  - fewer than 2 account participants -> no settlement (fail closed).
 *  - winner: the plan's unique winner seat's uid, else null (top tie).
 */
const DEPARTURE_LOSS_THRESHOLD = 0.75;
function settleFreeMatch(room, totals, plan) {
  if (!econ || !room.matchKey) return;
  const ids = [], forfeits = [];
  let winner = null;
  room.seats.forEach((s, i) => {
    if (!s || !s.userId || s.bot) return;
    if (!s.departed) { ids.push(s.userId); }
    else {
      const p = typeof s.departedProgress === 'number' ? s.departedProgress : 0;
      if (p >= DEPARTURE_LOSS_THRESHOLD) { ids.push(s.userId); forfeits.push(s.userId); }
    }
    if (plan.winnerSeat === i) winner = s.userId || null;
  });
  if (ids.length < 2) return;
  if (plan.winnerSeat >= 0 && !winner) return; // winner seat has no account: fail closed
  const payload = { id: room.matchKey, players: ids, winner, forfeits };
  withOutbox('freeFinish', payload, () => econ.freeFinish(payload))
    .then((r) => console.log('[econ] freeFinish', room.matchKey, JSON.stringify(r)))
    .catch((e) => console.warn('[econ] freeFinish queued:', e.message));
}

/* ---------------- client econ ops (token-bound) ---------------- */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function handleEcon(ws, m, send, validateToken) {
  const reply = (obj) => send(ws, { t: 'econ', req: typeof m.req === 'string' ? m.req : '', ...obj });
  if (!econ) return reply({ ok: false, error: 'ECONOMY_OFF' });
  const uid = await validateToken(typeof m.authToken === 'string' ? m.authToken : '');
  if (!uid) return reply({ ok: false, error: 'AUTH' });
  try {
    switch (m.op) {
      case 'snapshot': {
        await econ.init(uid); // idempotent: creates wallet + welcome gift once
        return reply({ ok: true, snapshot: await econ.snapshot(uid) });
      }
      case 'daily': {
        const r = await econ.daily(uid);
        return reply({ ok: true, result: r, snapshot: await econ.snapshot(uid) });
      }
      case 'tutorial': {
        const r = await econ.tutorial(uid);
        return reply({ ok: true, result: r, snapshot: await econ.snapshot(uid) });
      }
      case 'missions': {
        const r = await econ.rpc('kh_econ_missions', { u: uid });
        return reply({ ok: true, missions: r });
      }
      case 'mission': {
        if (!['daily_play3', 'daily_win2', 'weekly_play20'].includes(m.mission)) return reply({ ok: false, error: 'BAD_MISSION' });
        const r = await econ.mission(uid, m.mission);
        return reply({ ok: true, result: r, snapshot: await econ.snapshot(uid) });
      }
      case 'buy': {
        if (typeof m.event !== 'string' || !UUID_RE.test(m.event)) return reply({ ok: false, error: 'BAD_EVENT' });
        if (typeof m.sku !== 'string' || ![1, 5, 10, 25].includes(m.qty)) return reply({ ok: false, error: 'BAD_BUY' });
        const r = await econ.buy(uid, m.sku, m.qty, 'buy:' + m.event);
        return reply({ ok: true, result: r, snapshot: await econ.snapshot(uid) });
      }
      default:
        return reply({ ok: false, error: 'BAD_OP' });
    }
  } catch (e) {
    return reply({ ok: false, error: String(e.message || e).slice(0, 80) });
  }
}

/* ---------------- fx consumables ----------------
 * A crazy-reaction send from an account seat consumes 1 unit of the
 * mapped SKU. Returns true if the send may be relayed.
 */
async function consumeFx(uid, fxName) {
  const sku = FX_SKU[fxName];
  if (!econ || !sku || !uid) return true; // economy off / unmapped / guest: legacy behaviour
  const event = 'fx:' + uid + ':' + Date.now() + ':' + Math.random().toString(36).slice(2, 10);
  try { await econ.consume(uid, sku, event); return true; }
  catch (e) {
    const msg = String(e.message || '');
    if (msg.includes('ECONOMY_DB_400')) return false; // business rejection (NO_STOCK / NOT_CONSUMABLE)
    if (msg.includes('ECONOMY_DB')) { // transient DB/network failure: fail open once, queue the consume
      outboxPush({ kind: 'consume', payload: { uid, sku, event } });
      return true;
    }
    return false;
  }
}

module.exports = { init, available, settleFreeMatch, handleEcon, consumeFx, FX_SKU };
