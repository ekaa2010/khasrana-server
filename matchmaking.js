'use strict';
/* V160 — البحث عن خصم (matchmaking) + المصنّف (ranked 1v1).
 * Modes: quick (anyone, guests allowed, keyed by socket) and ranked (verified accounts only, keyed by uid).
 * Flow: join -> queued -> found (both must accept within ACCEPT_MS) -> go {code, ticket} -> the client joins the
 * room with the normal "join" message + mmTicket -> the server starts the match when both seats are filled.
 * Rating: Elo kept in Supabase (public.ranked_ratings) and applied ONLY through the service-role RPC
 * kh_rating_apply (idempotent per match_key; caps rated games between the same pair per day). Ranked stays OFF
 * (MM_RANKED_ENABLED!=='1') until that SQL is approved and applied; quick works without any DB change.
 * Nothing here changes game rules, the 75% departure rule, the 180 s grace, prices or rewards. */
const crypto = require('crypto');
const ACCEPT_MS = Number(process.env.MM_ACCEPT_MS) || 10000, BOT_OFFER_MS = Number(process.env.MM_BOT_OFFER_MS) || 45000;   // env overrides are for the test suite only
const WINDOW0 = 100, WINDOW_STEP = 50, WINDOW_EVERY_MS = 5000, WINDOW_MAX = 400;
const DECLINE_COOLDOWN = [0, 60000, 300000];   // 1st decline: none, 2nd: 1 min, 3rd+: 5 min
function division(r) {
  r = Number(r) || 1000;
  const D = [[0, 'برونزي'], [900, 'فضي'], [1100, 'ذهبي'], [1300, 'بلاتيني'], [1500, 'ماسي'], [1700, 'أسطوري']];
  let i = 0; for (let k = 0; k < D.length; k++) if (r >= D[k][0]) i = k;
  if (i === D.length - 1) return { name: D[i][1], tier: '', key: i };
  const lo = i === 0 ? 700 : D[i][0], hi = D[i + 1][0], step = (hi - lo) / 3;
  const t = r < lo ? 0 : Math.min(2, Math.floor((r - lo) / step));
  return { name: D[i][1], tier: ['I', 'II', 'III'][t], key: i };
}
function createMatchmaker(o) {
  const { rooms, newCode, newToken, cleanName, cleanAvatar, cleanTurnTime, cleanTheme, validateToken, send, sbUrl, serviceKey, startMatch, matchStartBlocked, clock = Date.now } = o;
  const rankedEnabled = () => process.env.MM_RANKED_ENABLED === '1' && !!serviceKey && !!sbUrl;
  const queues = { quick: [], ranked: [] };      // entries: {id, ws, uid, name, avatar, rating, at, ip}
  const byWs = new Map();                          // ws -> entry (queued or in a pending match)
  const pending = new Map();                       // matchId -> {mode, a, b, acc:Set, timer, expiresAt}
  const declines = new Map();                      // key -> {n, until}
  const ratingCache = new Map();                   // uid -> {rating, games, at}
  let ticker = null, rpcMissingWarned = false;
  const stats = { found: 0, started: 0, declined: 0, timeouts: 0, waits: [] };
  function keyOf(e) { return e.uid ? 'u:' + e.uid : 'w:' + e.id; }
  function out(ws, m) { try { send(ws, Object.assign({ t: 'mm' }, m)); } catch { } }
  async function sbFetch(path, init) {
    return fetch(sbUrl + path, Object.assign({ headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json', Prefer: 'return=representation' } }, init || {}));
  }
  async function ratingOf(uid) {
    const c = ratingCache.get(uid); if (c && clock() - c.at < 60000) return c;
    let rating = 1000, games = 0;
    try { const r = await sbFetch('/rest/v1/ranked_ratings?user_id=eq.' + encodeURIComponent(uid) + '&select=rating,games'); if (r.ok) { const a = await r.json(); if (a[0]) { rating = a[0].rating; games = a[0].games; } } } catch { }
    const v = { rating, games, at: clock() }; ratingCache.set(uid, v); return v;
  }
  function removeFromQueues(e) { for (const k of Object.keys(queues)) queues[k] = queues[k].filter((x) => x !== e); }
  function leave(ws, why) {
    const e = byWs.get(ws); if (!e) return false;
    removeFromQueues(e); byWs.delete(ws);
    if (e.matchId && pending.has(e.matchId)) cancelPending(e.matchId, e, why || 'cancelled');
    return true;
  }
  function cancelPending(matchId, culprit, why) {
    const p = pending.get(matchId); if (!p) return; pending.delete(matchId); clearTimeout(p.timer);
    for (const e of [p.a, p.b]) {
      e.matchId = null;
      if (e === culprit || !p.acc.has(e) && why === 'timeout') {           // the one who declined / did not answer leaves
        byWs.delete(e.ws);
        const k = keyOf(e), d = declines.get(k) || { n: 0, until: 0 }; d.n++; d.until = clock() + DECLINE_COOLDOWN[Math.min(d.n - 1, 2)]; declines.set(k, d);
        out(e.ws, { status: why === 'timeout' ? 'expired' : 'cancelled', mode: p.mode });
      } else if (e.ws.readyState === 1 && byWs.get(e.ws) === e) {      // the other one goes back to the FRONT of the queue
        e.at = Math.min(e.at, clock()); queues[p.mode].unshift(e);
        out(e.ws, { status: 'requeued', mode: p.mode, reason: why === 'timeout' ? 'opponent-timeout' : 'opponent-declined' });
      }
    }
    if (why === 'timeout') stats.timeouts++; else stats.declined++;
  }
  async function join(ws, m, ip) {
    const mode = m.mode === 'ranked' ? 'ranked' : 'quick';
    if (mode === 'ranked' && !rankedEnabled()) return out(ws, { status: 'error', code: 'ranked-off', error: 'المصنّف هيفتح قريب — جرّب السريع دلوقتي' });
    if (byWs.has(ws)) leave(ws, 'cancelled');
    let uid = null;
    if (m.authToken) { try { uid = await validateToken(String(m.authToken).slice(0, 2000)); } catch { uid = null; } }
    if (mode === 'ranked' && !uid) return out(ws, { status: 'error', code: 'need-account', error: 'المصنّف للحسابات المسجلة بس — سجّل دخولك الأول' });
    if (ws.readyState !== 1) return;
    const e = { id: newToken(), ws, uid, ip, name: cleanName(m.name), avatar: cleanAvatar(m.avatar), photoUrl: typeof m.photoUrl === 'string' ? m.photoUrl.slice(0, 400) : null, at: clock(), rating: 1000, games: 0, mode, authToken: m.authToken ? String(m.authToken).slice(0, 2000) : null };
    const d = declines.get(keyOf(e)); if (d && d.until > clock()) return out(ws, { status: 'error', code: 'cooldown', error: 'استنى ' + Math.ceil((d.until - clock()) / 1000) + ' ثانية قبل ما تدوّر تاني', retryIn: d.until - clock() });
    // one entry per account: a second tab replaces the first
    if (uid) for (const [w, x] of byWs) if (x.uid === uid && w !== ws) { leave(w, 'replaced'); out(w, { status: 'cancelled', reason: 'other-device' }); }
    if (mode === 'ranked') { const r = await ratingOf(uid); e.rating = r.rating; e.games = r.games; }
    if (ws.readyState !== 1) return;
    queues[mode].push(e); byWs.set(ws, e);
    out(ws, { status: 'queued', mode, rating: mode === 'ranked' ? e.rating : null, division: mode === 'ranked' ? division(e.rating) : null, waitHint: estimate(mode) });
    tick();
  }
  function estimate(mode) { const w = stats.waits.slice(-50); if (!w.length) return null; const s = w.slice().sort((a, b) => a - b); return Math.round(s[Math.floor(s.length / 2)] / 1000); }
  function windowFor(e, now) { return Math.min(WINDOW_MAX, WINDOW0 + Math.floor((now - e.at) / WINDOW_EVERY_MS) * WINDOW_STEP); }
  function compatible(a, b, now, mode) {
    if (a.uid && b.uid && a.uid === b.uid) return false;
    if (mode === 'quick') return true;
    if (a.ip && a.ip === b.ip && a.ip !== 'unknown' && process.env.MM_SAME_IP_OK !== '1') return false;   // same network: no rated pairing (MM_SAME_IP_OK is for the test suite only)
    const gap = Math.abs(a.rating - b.rating);
    return gap <= windowFor(a, now) && gap <= windowFor(b, now);
  }
  function tick() {
    const now = clock();
    for (const mode of ['quick', 'ranked']) {
      const q = queues[mode].filter((e) => e.ws.readyState === 1); queues[mode] = q;
      const used = new Set();
      for (let i = 0; i < q.length; i++) {
        const a = q[i]; if (used.has(a)) continue;
        let best = null;
        for (let j = i + 1; j < q.length; j++) { const b = q[j]; if (used.has(b) || !compatible(a, b, now, mode)) continue; if (!best || Math.abs(b.rating - a.rating) < Math.abs(best.rating - a.rating)) best = b; if (mode === 'quick') break; }
        if (best) { used.add(a); used.add(best); propose(mode, a, best); }
      }
      queues[mode] = queues[mode].filter((e) => !used.has(e));
      for (const e of queues[mode]) if (!e.botOffered && now - e.at >= BOT_OFFER_MS) { e.botOffered = true; out(e.ws, { status: 'offer-bot', mode }); }
    }
  }
  function card(e, mode) { return { name: e.name, avatar: e.avatar, photoUrl: e.photoUrl, rating: mode === 'ranked' ? e.rating : null, division: mode === 'ranked' ? division(e.rating) : null }; }
  function propose(mode, a, b) {
    const matchId = crypto.randomUUID(), expiresAt = clock() + ACCEPT_MS;
    const p = { mode, a, b, acc: new Set(), expiresAt, timer: setTimeout(() => cancelPending(matchId, null, 'timeout'), ACCEPT_MS) };
    pending.set(matchId, p); a.matchId = b.matchId = matchId; stats.found++;
    out(a.ws, { status: 'found', mode, matchId, expiresInMs: ACCEPT_MS, me: card(a, mode), opponent: card(b, mode) });
    out(b.ws, { status: 'found', mode, matchId, expiresInMs: ACCEPT_MS, me: card(b, mode), opponent: card(a, mode) });
  }
  function accept(ws, m) {
    const e = byWs.get(ws); if (!e || !e.matchId || e.matchId !== m.matchId) return out(ws, { status: 'error', code: 'no-match', error: 'المباراة دي مش متاحة' });
    const p = pending.get(e.matchId); if (!p) return;
    p.acc.add(e); out(ws, { status: 'accepted', matchId: e.matchId, waiting: p.acc.size < 2 });
    const other = p.a === e ? p.b : p.a; out(other.ws, { status: 'opponent-ready', matchId: e.matchId });
    if (p.acc.size === 2) begin(e.matchId);
  }
  function decline(ws, m) { const e = byWs.get(ws); if (e && e.matchId && e.matchId === m.matchId) cancelPending(e.matchId, e, 'declined'); }
  function begin(matchId) {
    const p = pending.get(matchId); if (!p) return; pending.delete(matchId); clearTimeout(p.timer);
    if (matchStartBlocked && matchStartBlocked()) { for (const e of [p.a, p.b]) { byWs.delete(e.ws); out(e.ws, { status: 'error', code: 'records-down', error: 'السيرفر بيتصلّح دلوقتي — جرّب كمان شوية' }); } return; }
    const ranked = p.mode === 'ranked';
    const room = {
      code: newCode(), size: 2, hostSeat: 0, phase: 'lobby', listed: false, botDifficulty: 'medium', botTimer: null, autoAdvanceTimer: null, theme: cleanTheme(undefined),
      target: 100, turnTime: cleanTurnTime(undefined), turnTimer: null, turnDeadline: null, turnEpoch: 0,
      seats: Array.from({ length: 2 }, () => ({ name: null, token: null, memberId: null, ws: null, connected: false, bot: false, dcAt: null, graceTimer: null })),
      state: null, summary: null, matchKey: null, rematch: null, rematchTimer: null, lastEvent: null, createdAt: clock(), lastActivity: clock(),
      mm: { mode: p.mode, ranked, matchId, tickets: new Map(), uids: [p.a.uid, p.b.uid], ips: [p.a.ip, p.b.ip], firstMatchKey: null, rated: false },
    };
    rooms.set(room.code, room);
    for (const e of [p.a, p.b]) {
      const ticket = newToken(); room.mm.tickets.set(ticket, { uid: e.uid, used: false });
      byWs.delete(e.ws); stats.waits.push(clock() - e.at); if (stats.waits.length > 200) stats.waits.shift();
      out(e.ws, { status: 'go', mode: p.mode, matchId, code: room.code, ticket });
    }
    stats.started++;
    setTimeout(() => {   // nobody came: tear the room down quietly
      if (rooms.get(room.code) === room && room.phase === 'lobby') rooms.delete(room.code);
    }, 30000);
  }
  // join-handler gate for matchmaking rooms
  function admit(room, m) {
    if (!room.mm) return null;
    const t = typeof m.mmTicket === 'string' ? room.mm.tickets.get(m.mmTicket) : null;
    if (!t || t.used) return 'الغرفة دي خاصة بمباراة بحث عن خصم.';
    t.used = true; return null;
  }
  function afterJoin(room) {
    if (!room.mm || room.phase !== 'lobby') return;
    if (room.seats.every((s) => s.name)) setTimeout(() => { if (rooms.get(room.code) === room && room.phase === 'lobby' && room.seats.every((s) => s.name)) startMatch(room); }, 900);
  }
  async function onMatchEnd(room, results) {
    if (!room.mm || !room.mm.ranked || room.mm.rated) return;
    if (!room.mm.firstMatchKey) room.mm.firstMatchKey = room.matchKey;
    if (room.matchKey !== room.mm.firstMatchKey) return;        // rematches inside a ranked room are unrated
    room.mm.rated = true;
    const a = room.seats[0], b = room.seats[1];
    if (!a || !b || !a.userId || !b.userId || a.userId === b.userId) return;
    if (a.userId !== room.mm.uids[0] && a.userId !== room.mm.uids[1]) return;
    if (results.some((r) => r === 'skip')) return;              // departure before 75%: not recorded anywhere, not rated either
    const resA = results[0] === 'win' ? 'win' : results[0] === 'loss' ? 'loss' : 'tie';
    let r;
    try { r = await sbFetch('/rest/v1/rpc/kh_rating_apply', { method: 'POST', body: JSON.stringify({ p_match_key: room.matchKey, p_a: a.userId, p_b: b.userId, p_result_a: resA }) }); }
    catch (e) { console.error('[mm] rating apply unreachable for ' + room.matchKey + ': ' + (e && e.message)); return; }
    if (!r.ok) { if (r.status === 404 && !rpcMissingWarned) { rpcMissingWarned = true; console.warn('[mm] kh_rating_apply missing — apply migrations/v160-ranked-rating.sql'); } else console.error('[mm] rating apply failed HTTP ' + r.status); return; }
    let j = null; try { j = await r.json(); } catch { }
    if (!j) return;
    [[a, j.a], [b, j.b]].forEach(([s, v]) => {
      if (!v) return; ratingCache.set(s.userId, { rating: v.after, games: v.games || 0, at: clock() });
      if (s.ws && s.ws.readyState === 1) out(s.ws, { status: 'rating', before: v.before, after: v.after, delta: v.delta, rated: !!j.rated, division: division(v.after) });
    });
  }
  async function me(ws, m) {
    let uid = null; if (m.authToken) { try { uid = await validateToken(String(m.authToken).slice(0, 2000)); } catch { } }
    if (!uid) return out(ws, { status: 'me', ranked: rankedEnabled(), rating: null });
    const r = rankedEnabled() ? await ratingOf(uid) : { rating: null, games: 0 };
    out(ws, { status: 'me', ranked: rankedEnabled(), rating: r.rating, games: r.games, division: r.rating != null ? division(r.rating) : null });
  }
  function handle(ws, m, ip) {
    switch (m.op) {
      case 'join': return join(ws, m, ip);
      case 'cancel': leave(ws, 'cancelled'); return out(ws, { status: 'cancelled' });
      case 'accept': return accept(ws, m);
      case 'decline': return decline(ws, m);
      case 'me': return me(ws, m);
      default: return out(ws, { status: 'error', code: 'bad-op' });
    }
  }
  function onClose(ws) { leave(ws, 'declined'); }
  ticker = setInterval(tick, 1000); if (ticker.unref) ticker.unref();
  return { handle, onClose, admit, afterJoin, onMatchEnd, division, _state: () => ({ queues, pending, stats }), stop: () => clearInterval(ticker) };
}
module.exports = { createMatchmaker, division };
