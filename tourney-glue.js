'use strict';
/* KHASRANA MASTER — tournament + royal-queue glue (STAGING ONLY).
 * Server-authoritative state machine. Money moves only through the
 * idempotent kh_econ_move / kh_econ_match RPCs with the service key.
 * Fees are EARNED coins only. State persists to a JSON file next to the
 * economy outbox so a restart does not lose open tournaments. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CREATE_FEE = { 4: 150, 8: 250, 16: 400, 32: 600, 64: 1000 };
const OFFICIAL = [
  { kind: 'daily',   kindName: 'رسمية يومية',   size: 8, entryFee: 20 },
  { kind: 'weekly',  kindName: 'رسمية أسبوعية', size: 8, entryFee: 50 },
  { kind: 'monthly', kindName: 'رسمية شهرية',   size: 8, entryFee: 100 },
  { kind: 'prince',  kindName: 'كأس الأمير',    size: 8, entryFee: 200 },
  { kind: 'free',    kindName: 'مجانية رسمية',  size: 8, entryFee: 0 }
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createTourneyGlue(opts) {
  const { sbUrl, serviceKey, stateDir, rooms, makeRoom, logger = console } = opts || {};
  const enabled = false; // Paid tournaments/royal are intentionally locked for this official release.
  const stateFile = stateDir ? path.join(stateDir, 'tourney-state.json') : null;
  let T = new Map();       // id -> tournament
  let royalQ = new Map();  // stake -> [{uid, name, at}]
  let royalPairs = new Map(); // uid -> {code, stake, matchId, other}
  let royalRooms = new Map(); // roomCode -> {matchId, stake, players:[uid,uid], settled}
  let tnyRooms = new Map();   // roomCode -> {tid, matchId}

  function persist() {
    if (!stateFile) return;
    try {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const data = { tournaments: [...T.values()], royalRooms: [...royalRooms.entries()], tnyRooms: [...tnyRooms.entries()] };
      const tmp = stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, stateFile);
    } catch (e) { logger.warn('[tny] persist failed', e.message); }
  }
  function load() {
    try {
      const d = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      (d.tournaments || []).forEach(t => T.set(t.id, t));
      royalRooms = new Map(d.royalRooms || []);
      tnyRooms = new Map(d.tnyRooms || []);
    } catch { /* fresh */ }
  }
  async function rpc(fn, body) {
    const r = await fetch(sbUrl + '/rest/v1/rpc/' + fn, {
      method: 'POST',
      headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch { }
    if (!r.ok) throw new Error((j && (j.message || j.code)) || ('HTTP ' + r.status));
    return j;
  }
  const move = (uid, key, amount, reason) => rpc('kh_econ_move', { u: uid, k: key, amount, reason });
  const snapshot = (uid) => rpc('kh_econ_snapshot', { u: uid });
  async function userName(uid) {
    try {
      const r = await fetch(sbUrl + '/rest/v1/profiles?select=username&id=eq.' + uid, { headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey } });
      const j = await r.json();
      return (Array.isArray(j) && j[0] && j[0].username) || 'لاعب';
    } catch { return 'لاعب'; }
  }
  function pub(t) {
    return {
      id: t.id, code: t.code, name: t.name, kind: t.kind, kindName: t.kindName, size: t.size,
      entryFee: t.entryFee, organizer: t.organizer, status: t.status, entrants: t.entrants,
      rounds: t.rounds || [], champion: t.champion || null, runnerUp: t.runnerUp || null,
      createdAt: t.createdAt
    };
  }
  function seedOfficials() {
    for (const o of OFFICIAL) {
      const open = [...T.values()].some(t => t.official === o.kind && ['open', 'waiting', 'drawn', 'running'].includes(t.status));
      if (!open) {
        const t = {
          id: 'off-' + o.kind + '-' + crypto.randomUUID().slice(0, 8), code: 'OFF' + o.kind.slice(0, 3).toUpperCase(),
          name: 'بطولة ' + o.kindName, kind: o.kind, kindName: o.kindName, size: o.size, entryFee: o.entryFee,
          organizer: null, official: o.kind, status: 'open', entrants: [], rounds: [], createdAt: Date.now()
        };
        T.set(t.id, t);
      }
    }
    persist();
  }
  function err(code) { const e = new Error(code); e.code = code; return e; }
  function errCode(e) {
    const m = String((e && (e.code || e.message)) || e);
    for (const c of ['INSUFFICIENT_COINS', 'ALREADY_JOINED', 'FULL', 'NOT_OPEN', 'NOT_ORGANIZER', 'TOO_FEW', 'ALREADY_DRAWN', 'NOT_IN', 'BAD_SIZE', 'ECONOMY_OFF', 'EVENT_CONFLICT'])
      if (m.includes(c)) return c;
    return 'TOURNEY_TEMPORARY';
  }

  async function opCreate(uid, m) {
    const size = [4, 8, 16, 32, 64].includes(m.size) ? m.size : 0;
    if (!size) throw err('BAD_SIZE');
    const kind = m.kind === 'free' ? 'free' : 'custom';
    const fee = kind === 'free' ? 0 : CREATE_FEE[size];
    const id = 'tny-' + crypto.randomUUID();
    if (fee) await move(uid, 'tny-create:' + id, -fee, 'tournament_create');
    const t = {
      id, code: crypto.randomBytes(3).toString('hex').toUpperCase(), name: String(m.name || 'بطولة خاصة').slice(0, 40),
      kind, kindName: kind === 'free' ? 'مجانية' : 'خاصة', size, entryFee: 0, organizer: uid,
      status: 'open', entrants: [{ uid, name: await userName(uid), ready: false }], rounds: [], createdAt: Date.now(), createFee: fee
    };
    T.set(id, t); persist();
    return { tournament: pub(t), snapshot: await snapshot(uid).catch(() => null) };
  }
  async function opJoin(uid, m) {
    const t = T.get(m.id); if (!t) throw err('NOT_OPEN');
    if (!['open', 'waiting'].includes(t.status)) throw err('NOT_OPEN');
    if (t.entrants.some(e => e.uid === uid)) throw err('ALREADY_JOINED');
    if (t.entrants.length >= t.size) throw err('FULL');
    if (t.entryFee) await move(uid, 'tny-join:' + t.id + ':' + uid, -t.entryFee, 'tournament_entry');
    t.entrants.push({ uid, name: await userName(uid), ready: false });
    if (t.entrants.length >= t.size) { t.status = 'waiting'; buildRounds(t); }
    persist();
    return { tournament: pub(t), snapshot: await snapshot(uid).catch(() => null) };
  }
  async function opLeave(uid, m) {
    const t = T.get(m.id); if (!t) throw err('NOT_IN');
    const i = t.entrants.findIndex(e => e.uid === uid);
    if (i < 0) throw err('NOT_IN');
    if (!['open', 'waiting'].includes(t.status)) throw err('ALREADY_DRAWN');
    t.entrants.splice(i, 1);
    if (t.entryFee) await move(uid, 'tny-refund:' + t.id + ':' + uid, t.entryFee, 'tournament_refund');
    if (t.organizer === uid && t.entrants.length === 0) { t.status = 'cancelled'; if (t.createFee) await move(uid, 'tny-create-refund:' + t.id, t.createFee, 'tournament_refund'); }
    persist();
    return { tournament: pub(t), snapshot: await snapshot(uid).catch(() => null) };
  }
  async function opCancel(uid, m) {
    const t = T.get(m.id); if (!t) throw err('NOT_IN');
    if (t.organizer !== uid) throw err('NOT_ORGANIZER');
    if (!['open', 'waiting'].includes(t.status)) throw err('ALREADY_DRAWN');
    for (const e of t.entrants) if (t.entryFee) await move(e.uid, 'tny-refund:' + t.id + ':' + e.uid, t.entryFee, 'tournament_refund').catch(() => {});
    if (t.createFee) await move(uid, 'tny-create-refund:' + t.id, t.createFee, 'tournament_refund').catch(() => {});
    t.status = 'cancelled'; persist();
    return { tournament: pub(t), snapshot: await snapshot(uid).catch(() => null) };
  }
  function opReady(uid, m) {
    const t = T.get(m.id); if (!t) throw err('NOT_IN');
    const e = t.entrants.find(x => x.uid === uid); if (!e) throw err('NOT_IN');
    e.ready = true; persist();
    return { tournament: pub(t) };
  }
  function buildRounds(t) {
    const arr = [...t.entrants];
    for (let i = arr.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    while (arr.length < t.size) arr.push(null);
    const round = [];
    for (let i = 0; i < arr.length; i += 2) {
      const a = arr[i], b = arr[i + 1];
      const match = {
        id: t.id + '-r1-' + (i / 2), a: a ? a.uid : null, b: b ? b.uid : null,
        aName: a ? a.name : null, bName: b ? b.name : null, winner: null, winnerName: null, roomCode: null
      };
      if (a && !b) { match.winner = a.uid; match.winnerName = a.name; }
      if (!a && b) { match.winner = b.uid; match.winnerName = b.name; }
      if (a || b) round.push(match);
    }
    t.rounds = [round];
    maybeAdvance(t);
  }
  function maybeAdvance(t) {
    let cur = t.rounds[t.rounds.length - 1];
    while (cur.every(x => x.winner)) {
      if (cur.length === 1) {
        const final = cur[0];
        t.champion = { uid: final.winner, name: final.winnerName };
        const loserUid = final.winner === final.a ? final.b : final.a;
        const loserName = final.winner === final.a ? final.bName : final.aName;
        t.runnerUp = loserUid ? { uid: loserUid, name: loserName } : null;
        t.status = 'finished'; t.finishedAt = Date.now();
        void awardPrizes(t);
        seedOfficials();
        return;
      }
      const next = [];
      for (let i = 0; i < cur.length; i += 2) {
        const w1 = cur[i], w2 = cur[i + 1];
        next.push({
          id: t.id + '-r' + (t.rounds.length + 1) + '-' + (i / 2),
          a: w1.winner, b: w2 ? w2.winner : null, aName: w1.winnerName, bName: w2 ? w2.winnerName : null,
          winner: w2 ? null : w1.winner, winnerName: w2 ? null : w1.winnerName, roomCode: null
        });
      }
      t.rounds.push(next);
      cur = next;
    }
    if (t.status === 'drawn') t.status = 'running';
  }
  async function awardPrizes(t) {
    try {
      const paid = t.entrants.length * (t.entryFee || 0);
      if (!paid || !t.champion) return;
      const net = Math.floor(paid * 0.9);
      const champPrize = Math.floor(net * 0.65);
      const runnerPrize = net - champPrize;
      t.champion.prize = champPrize;
      await move(t.champion.uid, 'tny-prize:' + t.id + ':champ', champPrize, 'tournament_prize');
      if (t.runnerUp && runnerPrize > 0) { t.runnerUp.prize = runnerPrize; await move(t.runnerUp.uid, 'tny-prize:' + t.id + ':runner', runnerPrize, 'tournament_prize'); }
      persist();
    } catch (e) { logger.warn('[tny] prize failed', e.message); }
  }
  function opDraw(uid, m) {
    const t = T.get(m.id); if (!t) throw err('NOT_IN');
    if (t.organizer !== uid && !(t.organizer === null && t.entrants.some(e => e.uid === uid))) throw err('NOT_ORGANIZER');
    if (!['open', 'waiting'].includes(t.status)) throw err('ALREADY_DRAWN');
    if (t.entrants.length < 2) throw err('TOO_FEW');
    buildRounds(t);
    t.status = t.status === 'drawn' ? 'drawn' : 'running';
    if (t.rounds.length && t.rounds[0].every(x => x.winner) && t.status !== 'finished') t.status = 'drawn';
    persist();
    return { tournament: pub(t) };
  }
  async function opMatchRoom(uid, m) {
    const t = T.get(m.id); if (!t) throw err('NOT_IN');
    let match = null;
    for (const rd of t.rounds || []) for (const x of rd) if (x.id === m.matchId) match = x;
    if (!match || (match.a !== uid && match.b !== uid)) throw err('NOT_IN');
    if (!match.roomCode) {
      const room = makeRoom({ size: 2, listed: false, target: 50 });
      match.roomCode = room.code;
      tnyRooms.set(room.code, { tid: t.id, matchId: match.id });
      persist();
    }
    return { code: match.roomCode };
  }

  /* ----- royal queue ----- */
  async function opRoyalQueue(uid, m) {
    const stake = [50, 200, 500, 1000].includes(m.stake) ? m.stake : 0;
    if (!stake) throw err('BAD_SIZE');
    const snap = await snapshot(uid);
    const tiers = { 50: [3, 0], 200: [0, 10], 500: [0, 30], 1000: [0, 100] };
    const need = tiers[stake];
    if ((snap.played || 0) < need[0] || (snap.wins || 0) < need[1]) throw err('TIER_LOCKED');
    if (royalPairs.has(uid)) { const p = royalPairs.get(uid); return { status: 'matched', code: p.code }; }
    const q = royalQ.get(stake) || [];
    const other = q.find(x => x.uid !== uid);
    if (!other) {
      if (!q.some(x => x.uid === uid)) q.push({ uid, name: await userName(uid), at: Date.now() });
      royalQ.set(stake, q);
      return { status: 'queued' };
    }
    royalQ.set(stake, q.filter(x => x.uid !== other.uid));
    const matchId = 'royal-' + crypto.randomUUID();
    await rpc('kh_econ_match', { op: 'reserve', m: matchId, participants: [uid, other.uid], stake, winner: null, forfeits: [], voided: false });
    const room = makeRoom({ size: 2, listed: false, target: 50 });
    royalRooms.set(room.code, { matchId, stake, players: [uid, other.uid], settled: false });
    royalPairs.set(uid, { code: room.code, stake, matchId });
    royalPairs.set(other.uid, { code: room.code, stake, matchId });
    persist();
    return { status: 'matched', code: room.code };
  }
  function opRoyalStatus(uid) {
    const p = royalPairs.get(uid);
    if (p) return { status: 'matched', code: p.code };
    return { status: 'idle' };
  }
  function opRoyalCancel(uid) {
    for (const [stake, q] of royalQ) royalQ.set(stake, q.filter(x => x.uid !== uid));
    return { status: 'idle' };
  }

  /* ----- match-end hooks (called from server.js) ----- */
  function onMatchEnd(room, totals, plan) {
    try {
      if (!room || !room.code) return;
      const rr = royalRooms.get(room.code);
      if (rr && !rr.settled) {
        rr.settled = true;
        const winnerSeat = plan && Number.isInteger(plan.winnerSeat) ? plan.winnerSeat : -2;
        const winnerUid = winnerSeat >= 0 && room.seats[winnerSeat] ? room.seats[winnerSeat].userId : null;
        rpc('kh_econ_match', { op: 'settle', m: rr.matchId, participants: null, stake: 0, winner: winnerUid || null, forfeits: [], voided: !winnerUid })
          .catch(e => { rr.settled = false; logger.warn('[tny] royal settle failed', e.message); });
        rr.players.forEach(u => royalPairs.delete(u));
        persist();
        return;
      }
      const tr = tnyRooms.get(room.code);
      if (tr) {
        const t = T.get(tr.tid); if (!t) return;
        for (const rd of t.rounds) for (const match of rd) {
          if (match.id === tr.matchId && !match.winner) {
            const winnerSeat = plan && Number.isInteger(plan.winnerSeat) ? plan.winnerSeat : -1;
            const wUid = winnerSeat >= 0 && room.seats[winnerSeat] ? room.seats[winnerSeat].userId : null;
            if (wUid && (wUid === match.a || wUid === match.b)) {
              match.winner = wUid; match.winnerName = wUid === match.a ? match.aName : match.bName;
              maybeAdvance(t);
            }
          }
        }
        tnyRooms.delete(room.code);
        persist();
      }
    } catch (e) { logger.warn('[tny] onMatchEnd failed', e.message); }
  }
  // Void royal reserves whose rooms vanished without a natural finish.
  setInterval(() => {
    if (!enabled || !rooms) return;
    for (const [code, rr] of royalRooms) {
      if (!rr.settled && !rooms.has(code) && Date.now() - (rr.at || 0) > 60000) {
        rr.settled = true;
        rpc('kh_econ_match', { op: 'settle', m: rr.matchId, participants: null, stake: 0, winner: null, forfeits: [], voided: true }).catch(() => { rr.settled = false; });
        rr.players.forEach(u => royalPairs.delete(u));
        persist();
      }
    }
  }, 30000);

  async function handle(ws, m, send, validateToken) {
    const reply = (o) => send(ws, { t: 'tny', req: typeof m.req === 'string' ? m.req.slice(0, 96) : '', ...o });
    if (!enabled && m.op!=='leaderboard') return reply({ ok: false, error: 'ECONOMY_OFF' });
    if (!sbUrl||!serviceKey) return reply({ ok: false, error: 'ECONOMY_OFF' });
    const token = String((m && m.authToken) || '').slice(0, 2000);
    let uid;
    try { uid = await validateToken(token); } catch { return reply({ ok: false, error: 'AUTH' }); }
    if (!uid || !UUID.test(uid)) return reply({ ok: false, error: 'AUTH' });
    try {
      switch (m.op) {
        case 'list': return reply({ ok: true, tournaments: [...T.values()].filter(t => ['open', 'waiting', 'drawn', 'running'].includes(t.status)).map(pub) });
        case 'detail': { const t = T.get(m.id); return t ? reply({ ok: true, tournament: pub(t) }) : reply({ ok: false, error: 'NOT_IN' }); }
        case 'create': return reply({ ok: true, ...(await opCreate(uid, m)) });
        case 'join': return reply({ ok: true, ...(await opJoin(uid, m)) });
        case 'leave': return reply({ ok: true, ...(await opLeave(uid, m)) });
        case 'cancel': return reply({ ok: true, ...(await opCancel(uid, m)) });
        case 'ready': return reply({ ok: true, ...opReady(uid, m) });
        case 'draw': return reply({ ok: true, ...opDraw(uid, m) });
        case 'match_room': return reply({ ok: true, ...(await opMatchRoom(uid, m)) });
        case 'history': return reply({ ok: true, tournaments: [...T.values()].filter(t => t.organizer === uid || t.entrants.some(e => e.uid === uid)).map(pub) });
        case 'hall': return reply({ ok: true, champions: [...T.values()].filter(t => t.status === 'finished' && t.champion).map(t => ({ name: t.champion.name, tournament: t.name })) });
        case 'leaderboard': {
          const rr = await fetch(sbUrl + '/rest/v1/ranked_stats?select=user_id,played,wins&order=wins.desc&limit=50', { headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey } });
          const rows = await rr.json();
          const names = {};
          if (Array.isArray(rows) && rows.length) {
            const ids = rows.map(r => r.user_id).join(',');
            const pr = await fetch(sbUrl + '/rest/v1/profiles?select=id,username&id=in.(' + ids + ')', { headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey } });
            const profs = await pr.json();
            if (Array.isArray(profs)) profs.forEach(p => { names[p.id] = p.username; });
          }
          const withPoints = (Array.isArray(rows) ? rows : []).map(r => ({ ...r, points: (r.played || 0) + 3 * (r.wins || 0), username: names[r.user_id] || 'لاعب' })).sort((a, b) => b.points - a.points);
          return reply({ ok: true, rows: withPoints });
        }
        case 'royal_queue': return reply({ ok: true, ...(await opRoyalQueue(uid, m)) });
        case 'royal_status': return reply({ ok: true, ...opRoyalStatus(uid) });
        case 'royal_cancel': return reply({ ok: true, ...opRoyalCancel(uid) });
        default: return reply({ ok: false, error: 'BAD_OP' });
      }
    } catch (e) { return reply({ ok: false, error: errCode(e) }); }
  }

  if (enabled) { load(); seedOfficials(); }
  return { handle, onMatchEnd, enabled };
}

module.exports = { createTourneyGlue };
