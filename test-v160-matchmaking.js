'use strict';
// V160 — البحث عن خصم: real server process + real WebSocket clients + stub Supabase (auth, ratings, RPC).
const http = require('http');
const { spawnServer, client, pump: pump0 } = require('./v158-harness');
// plays every turn AND presses «next round» at every round end (the real players' flow)
async function pump(cs, untilF, ms) { const t0 = Date.now(); const pressed = new Set();
  while (Date.now() - t0 < ms) { if (untilF()) return true;
    for (const c of cs) if (c.state && c.state.phase === 'roundOver' && !pressed.has(c.name + c.state.round)) { pressed.add(c.name + c.state.round); c.send({ t: 'nextRound', round: c.state.round }); }
    await pump0(cs, () => true, 1); await pump0(cs, untilF, 60); }
  return untilF(); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, m, d) => { if (c) { pass++; console.log('  ok  ' + m); } else { fail++; console.log('  FAIL ' + m + (d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 300) : '')); } };
const U = { A: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', C: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', D: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
const RATING = { [U.A]: 1000, [U.B]: 1600, [U.C]: 1050, [U.D]: 1000 };
const rpcCalls = [];
const jwt = (uid) => { const e = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'); return e({ alg: 'HS256', typ: 'JWT' }) + '.' + e({ sub: uid, exp: Math.floor(Date.now() / 1000) + 3600 }) + '.c2lnbmF0dXJl'; };
const TOK = { A: jwt(U.A), B: jwt(U.B), C: jwt(U.C), D: jwt(U.D) };
const stub = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => b += d); req.on('end', () => {
    const url = req.url, j = (o, c) => { res.writeHead(c || 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.startsWith('/auth/v1/user')) { const t = String(req.headers.authorization || '').replace('Bearer ', ''); let uid = null; try { uid = JSON.parse(Buffer.from(t.split('.')[1], 'base64url')).sub; } catch { } return uid ? j({ id: uid }) : j({}, 401); }
    if (url.startsWith('/rest/v1/ranked_ratings')) { const m = /user_id=eq\.([0-9a-f-]+)/.exec(url); const r = m && RATING[m[1]]; return j(r ? [{ rating: r, games: 7 }] : []); }
    if (url.startsWith('/rest/v1/rpc/kh_rating_apply')) { const p = JSON.parse(b); rpcCalls.push(p); return j({ rated: true, a: { before: 1000, after: p.p_result_a === 'win' ? 1012 : 988, delta: p.p_result_a === 'win' ? 12 : -12 }, b: { before: 1050, after: p.p_result_a === 'win' ? 1038 : 1062, delta: p.p_result_a === 'win' ? -12 : 12 } }); }
    return j({});
  });
});
function mmClient(c) { c.mm = []; c.ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'mm') c.mm.push(m); }); return c; }
const last = (c, st) => [...c.mm].reverse().find((m) => !st || m.status === st);
async function until(f, ms) { const t0 = Date.now(); while (Date.now() - t0 < (ms || 4000)) { if (f()) return true; await wait(30); } return f(); }
// The real client flow: mm socket -> "go" -> a fresh game socket joins with the ticket.
async function goJoin(S, c, name, token) { const g = await client(S.url, name); g.send({ t: 'join', code: last(c, 'go').code, name, mmTicket: last(c, 'go').ticket, authToken: token }); return g; }
(async () => {
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const SB = 'http://127.0.0.1:' + stub.address().port;
  // ---------- quick mode, no DB needed ----------
  let S = await spawnServer({ MM_ACCEPT_MS: '1500', MM_BOT_OFFER_MS: '1500' });
  try {
    const A = mmClient(await client(S.url, 'A')), B = mmClient(await client(S.url, 'B'));
    A.send({ t: 'mm', op: 'join', mode: 'quick', name: 'لاعب أ' }); await until(() => last(A, 'queued'));
    ok(!!last(A, 'queued'), 'quick: join -> queued');
    B.send({ t: 'mm', op: 'join', mode: 'quick', name: 'لاعب ب' });
    await until(() => last(A, 'found') && last(B, 'found'));
    const fa = last(A, 'found'), fb = last(B, 'found');
    ok(fa && fb && fa.matchId === fb.matchId && fa.opponent.name === 'لاعب ب' && fb.opponent.name === 'لاعب أ', 'quick: two players found each other (names shown both ways)', [fa, fb]);
    A.send({ t: 'mm', op: 'accept', matchId: fa.matchId }); await until(() => last(B, 'opponent-ready'));
    ok(!!last(B, 'opponent-ready') && !last(A, 'go'), 'quick: one accept -> the other is told, no room yet');
    B.send({ t: 'mm', op: 'accept', matchId: fb.matchId }); await until(() => last(A, 'go') && last(B, 'go'));
    const ga = last(A, 'go'), gb = last(B, 'go');
    ok(ga && gb && ga.code === gb.code && ga.ticket !== gb.ticket, 'quick: both accepted -> same room code, different tickets');
    const X = await client(S.url, 'X'); X.send({ t: 'join', code: ga.code, name: 'غريب' }); await until(() => X.errors.length);
    ok(X.errors.length && X.errors[0].code === 'no-room' && X.seat < 0, 'a stranger with the code but no ticket cannot enter', X.errors);
    const GA = await goJoin(S, A, 'لاعب أ'), GB = await goJoin(S, B, 'لاعب ب');
    await until(() => GA.state && GB.state && GA.state.phase === 'playing', 5000);
    ok(GA.state && GA.state.phase === 'playing' && GA.state.target === 100, 'quick: the match starts by itself once both seats are filled (target 100)', GA.state && { phase: GA.state.phase, target: GA.state.target });
    const R = await client(S.url, 'R'); R.send({ t: 'join', code: ga.code, name: 'تاني', mmTicket: ga.ticket }); await until(() => R.errors.length);
    ok(R.errors.length > 0 && R.seat < 0, 'a used ticket cannot be reused', R.errors);
    GA.send({ t: 'mm', op: 'join', mode: 'quick', name: 'x' }); await until(() => GA.errors.length);
    ok(GA.errors.some((e) => e.code === 'already-in-room'), 'a player already in a room cannot queue');
    // decline -> the other goes back to the queue; timeout -> the silent one is dropped
    const C = mmClient(await client(S.url, 'C')), D = mmClient(await client(S.url, 'D'));
    C.send({ t: 'mm', op: 'join', mode: 'quick', name: 'ج' }); D.send({ t: 'mm', op: 'join', mode: 'quick', name: 'د' });
    await until(() => last(C, 'found') && last(D, 'found'));
    C.send({ t: 'mm', op: 'decline', matchId: last(C, 'found').matchId }); await until(() => last(D, 'requeued') && last(C, 'cancelled'));
    ok(!!last(D, 'requeued') && !!last(C, 'cancelled'), 'decline: decliner leaves, the other is requeued at the front');
    const E = mmClient(await client(S.url, 'E')); E.send({ t: 'mm', op: 'join', mode: 'quick', name: 'هـ' });
    await until(() => last(E, 'found') && D.mm.filter((m) => m.status === 'found').length === 2);
    const fd = last(D, 'found'); D.send({ t: 'mm', op: 'accept', matchId: fd.matchId });
    await until(() => last(E, 'expired') && last(D, 'requeued') && D.mm.filter((m) => m.status === 'requeued').length === 2, 4000);
    ok(!!last(E, 'expired') && D.mm.filter((m) => m.status === 'requeued').length === 2, 'accept timeout: the silent player is dropped, the ready one requeued');
    await until(() => last(D, 'offer-bot'), 4000);
    ok(!!last(D, 'offer-bot'), 'nobody else around: after the wait the player is offered a match against the computer');
    D.send({ t: 'mm', op: 'cancel' }); await until(() => last(D, 'cancelled') && D.mm.filter((m) => m.status === 'cancelled').length >= 1);
    const F = mmClient(await client(S.url, 'F')); F.send({ t: 'mm', op: 'join', mode: 'quick', name: 'و' }); await wait(1500);
    ok(!last(F, 'found'), 'cancel: a cancelled player is never matched');
    const G = mmClient(await client(S.url, 'G')); G.send({ t: 'mm', op: 'join', mode: 'quick', name: 'ز' }); await wait(200); G.ws.terminate(); await wait(300);
    const H = mmClient(await client(S.url, 'H')); H.send({ t: 'mm', op: 'join', mode: 'quick', name: 'ح' });
    await until(() => last(H, 'found'), 2500);
    ok(last(H, 'found') && last(H, 'found').opponent.name === 'و', 'a closed socket leaves the queue (H is matched with F, not with the dead G)', last(H, 'found'));
    const K = mmClient(await client(S.url, 'K')); K.send({ t: 'mm', op: 'join', mode: 'ranked', name: 'ك' }); await until(() => last(K, 'error'));
    ok(last(K, 'error') && last(K, 'error').code === 'ranked-off', 'ranked stays OFF until the SQL is applied (MM_RANKED_ENABLED)', last(K, 'error'));
    for (const c of [A, B, X, GA, GB, R, C, D, E, F, H, K]) try { c.ws.terminate(); } catch { }
  } finally { S.stop(); }
  // ---------- ranked ----------
  S = await spawnServer({ MM_RANKED_ENABLED: '1', MM_SAME_IP_OK: '1', KHASRANA_SB_URL: SB, SUPABASE_SERVICE_KEY: 'service-test', MM_ACCEPT_MS: '3000' });
  try {
    const guest = mmClient(await client(S.url, 'guest')); guest.send({ t: 'mm', op: 'join', mode: 'ranked', name: 'ضيف' }); await until(() => last(guest, 'error'));
    ok(last(guest, 'error') && last(guest, 'error').code === 'need-account', 'ranked: a guest is refused with a clear message');
    const A = mmClient(await client(S.url, 'A')), B = mmClient(await client(S.url, 'B'));
    A.send({ t: 'mm', op: 'join', mode: 'ranked', name: 'أ', authToken: TOK.A }); B.send({ t: 'mm', op: 'join', mode: 'ranked', name: 'ب', authToken: TOK.B });
    await until(() => last(A, 'queued') && last(B, 'queued'));
    ok(last(A, 'queued').rating === 1000 && last(A, 'queued').division.name === 'فضي' && last(B, 'queued').rating === 1600, 'ranked: queued with the server-read rating and division', [last(A, 'queued'), last(B, 'queued')]);
    await wait(1500); ok(!last(A, 'found'), 'ranked: 1000 vs 1600 are NOT paired (gap above the window)');
    const A2 = mmClient(await client(S.url, 'A2')); A2.send({ t: 'mm', op: 'join', mode: 'ranked', name: 'أ', authToken: TOK.A });
    await until(() => last(A, 'cancelled'));
    ok(last(A, 'cancelled') && last(A, 'cancelled').reason === 'other-device', 'ranked: the same account in a second tab replaces the first (one queue entry per account)');
    const C = mmClient(await client(S.url, 'C')); C.send({ t: 'mm', op: 'join', mode: 'ranked', name: 'ج', authToken: TOK.C });
    await until(() => last(A2, 'found') && last(C, 'found'));
    ok(last(A2, 'found') && last(A2, 'found').opponent.rating === 1050 && last(C, 'found').opponent.rating === 1000, 'ranked: 1000 and 1050 are paired, each sees the other\'s rating');
    A2.send({ t: 'mm', op: 'accept', matchId: last(A2, 'found').matchId }); C.send({ t: 'mm', op: 'accept', matchId: last(C, 'found').matchId });
    await until(() => last(A2, 'go') && last(C, 'go'));
    const GA = await goJoin(S, A2, 'أ', TOK.A), GC = await goJoin(S, C, 'ج', TOK.C);
    GA.ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.t === 'mm') (GA.mm = GA.mm || []).push(m); });
    GC.ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.t === 'mm') (GC.mm = GC.mm || []).push(m); });
    await until(() => GA.state && GA.state.phase === 'playing', 5000); await wait(400);
    const done = await pump([GA, GC], () => GA.state && GA.state.phase === 'matchOver', 150000);
    ok(done, 'ranked: the match is played to the end');
    await until(() => rpcCalls.length === 1 && GA.mm && GC.mm && GA.mm.length && GC.mm.length, 4000);
    const totals = GA.state.players.map((p) => p.total), aSeat = GA.seat;
    const expectA = totals[aSeat] < totals[1 - aSeat] ? 'win' : totals[aSeat] > totals[1 - aSeat] ? 'loss' : 'tie';
    const call = rpcCalls[0] || {}, aIsP_a = call.p_a === U.A;
    const got = aIsP_a ? call.p_result_a : ({ win: 'loss', loss: 'win', tie: 'tie' })[call.p_result_a];
    ok(rpcCalls.length === 1 && got === expectA, 'ranked: rating applied once, lowest total wins (' + JSON.stringify(totals) + ')', { call, expectA });
    ok(GA.mm && GA.mm[0] && GA.mm[0].status === 'rating' && GC.mm[0].status === 'rating', 'ranked: both players receive their rating change', [GA.mm, GC.mm]);
    GA.send({ t: 'newMatch' }); GC.send({ t: 'newMatch' }); await until(() => GA.state && GA.state.phase === 'playing', 5000);
    await pump([GA, GC], () => GA.state && GA.state.phase === 'matchOver', 150000); await wait(800);
    ok(rpcCalls.length === 1, 'ranked: a rematch in the same room is NOT rated again', rpcCalls.length);
    for (const c of [guest, A, B, A2, C, GA, GC]) try { c.ws.terminate(); } catch { }
  } finally { S.stop(); }
  // ---------- same network, ranked ----------
  S = await spawnServer({ MM_RANKED_ENABLED: '1', KHASRANA_SB_URL: SB, SUPABASE_SERVICE_KEY: 'service-test' });
  try {
    const A = mmClient(await client(S.url, 'A')), D = mmClient(await client(S.url, 'D'));
    A.send({ t: 'mm', op: 'join', mode: 'ranked', name: 'أ', authToken: TOK.A }); D.send({ t: 'mm', op: 'join', mode: 'ranked', name: 'د', authToken: TOK.D });
    await wait(2500);
    ok(last(A, 'queued') && !last(A, 'found'), 'ranked: two accounts from the same network are never paired (anti-boosting)');
    const Q1 = mmClient(await client(S.url, 'q1')), Q2 = mmClient(await client(S.url, 'q2'));
    Q1.send({ t: 'mm', op: 'join', mode: 'quick', name: '1' }); Q2.send({ t: 'mm', op: 'join', mode: 'quick', name: '2' }); await until(() => last(Q1, 'found'));
    ok(!!last(Q1, 'found'), '...while quick mode pairs them normally');
    for (const c of [A, D, Q1, Q2]) try { c.ws.terminate(); } catch { }
  } finally { S.stop(); }
  console.log('\ntest-v160-matchmaking: ' + pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('CRASH', e); process.exit(2); });
