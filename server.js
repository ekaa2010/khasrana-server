"use strict";
// خسرانة KHASRANA — online server: private rooms by code, WebSocket.
// The server is the referee: it deals, validates every play with the same
// engine as the local game, and never sends a player anyone else's cards.
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const engine = require("./engine");
const bot = require("./bot");
const { chatBlocked } = require("./chatfilter");
const BOT_LEVELS = ["easy", "medium", "hard", "pro"];
// Theme ids as the client sends them: tables t1–t25, cards c1–c25. The
// two halves are validated INDEPENDENTLY (audit T5): the old single regex
// capped ids at 10 and nulled the WHOLE theme when either half failed, so
// any room whose host picked a newer table or card set silently fell back
// to no theme at all. Now a valid half is kept and only the invalid half
// falls back to the default ("t1" / "c1").
const TABLE_ID = /^t(?:[1-9]|1[0-9]|2[0-5])$/;
const CARDS_ID = /^c(?:[1-9]|1[0-9]|2[0-5])$/;
function cleanTheme(t) {
  if (!t || typeof t !== "object") return null;
  const table = TABLE_ID.test(String(t.table || "")) ? String(t.table) : "t1";
  const cards = CARDS_ID.test(String(t.cards || "")) ? String(t.cards) : "c1";
  return { table, cards };
}

const PORT = process.env.PORT || 8080;
const SERVER_VERSION = 19;
// Seat-recovery grace: how long a disconnected human seat stays reserved
// for a token rejoin before it converts to a permanent bot (in-match) or
// is freed (lobby). Overridable for tests.
const GRACE_MS = (() => {
  const v = parseInt(process.env.KHASRANA_GRACE_MS || "", 10);
  return Number.isInteger(v) && v >= 0 ? v : 180 * 1000;
})();
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const rooms = new Map();

function newCode() {
  let code;
  do {
    code = "";
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  } while (rooms.has(code));
  return code;
}
const newToken = () => crypto.randomBytes(18).toString("hex");
const cleanName = (n) => String(n || "").trim().slice(0, 20) || "لاعب";
// Per-turn clock: 0 (or «بدون») = no limit; 1..120s accepted (the client
// offers 10/20/30/60); anything else falls back to the 20s default.
function cleanTurnTime(v) {
  if (v === 0 || v === "بدون") return 0;
  if (Number.isInteger(v) && v >= 1 && v <= 120) return v;
  return 20;
}

function publicState(room, viewerSeat) {
  const S = room.state;
  const base = {
    t: "state", phase: room.phase, code: room.code, size: room.size, theme: room.theme,
    target: room.target || 100,
    turnTime: room.turnTime,
    turnEndsIn: room.phase === "playing" && room.turnDeadline ? Math.max(0, room.turnDeadline - Date.now()) : null,
    yourSeat: viewerSeat, host: room.hostSeat,
    // Server v19: the finished match's idempotency key, so clients can
    // dedupe their local history/stats by it. Null until the match ends.
    matchKey: room.matchKey || null,
    seats: room.seats.map((s) => ({ name: s.name, connected: s.connected, avatar: s.avatar || null, uid: s.userId || null, photoUrl: s.photoUrl || null })),
  };
  if (!S) return base;
  base.round = S.round;
  base.turn = S.turn;
  base.floor = S.floor;
  base.deckCount = S.deck.length;
  base.komiTrap = engine.komiTrapActive(S);
  base.lastEvent = room.lastEvent || null;
  base.players = S.players.map((p, i) => ({
    name: p.name, handCount: p.hand.length, capCount: p.cap.length,
    basra: p.basra, basraPts: p.basraPts, total: p.total,
    connected: room.seats[i] ? room.seats[i].connected : false,
    bot: room.seats[i] ? !!room.seats[i].bot : false,
    avatar: room.seats[i] ? room.seats[i].avatar || null : null,
    uid: room.seats[i] ? room.seats[i].userId || null : null,
    photoUrl: room.seats[i] ? room.seats[i].photoUrl || null : null,
  }));
  base.yourHand = S.players[viewerSeat] ? S.players[viewerSeat].hand : [];
  base.forced = [];
  if (room.phase === "playing" && S.turn === viewerSeat) {
    base.forced = engine.forcedCards(base.yourHand, S.floor).map((c) => c.id);
  }
  if (room.summary) base.roundSummary = room.summary;
  return base;
}

function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(room) {
  room.seats.forEach((s, i) => { if (s.ws) send(s.ws, publicState(room, i)); });
}
const EMOTES = ["chicken", "laugh", "joy", "cry", "wow", "angry", "clap", "fire", "heart", "sleep",
  "ef_baba", "ef_nahar", "ef_halawa", "ef_kalam", "ef_moalem", "ef_mashmaoul", "ef_khosara", "ef_laab"];
// The WebRTC signaling kinds the client sends inside {t:"rtc"} payloads.
const RTC_KINDS = ["hello", "voice-on", "voice-off", "offer", "answer", "ice", "candidate"];
const FX = ["dragon", "wave", "tomato", "bomb", "chickenfly", "freeze", "punch", "hearts"];
const AVATARS = ["moalem", "basha", "omda", "zarif", "cap", "set", "ostaz", "negm", "princess", "hanem"];
function cleanAvatar(a) { return AVATARS.includes(a) ? a : null; }

// ---- Accounts (Supabase): validate player tokens, record match results ----
// Player tokens are validated against the Auth API. Online match rows and
// the competitive leaderboard stats are written by the SERVER with the
// service-role key (audit T3/F2 — the leaderboard was proven forgeable
// while clients wrote their own rows). The key lives ONLY in the Render
// environment variable SUPABASE_SERVICE_KEY: never in code, never in a
// repo, never in a log. Without it the server falls back to the old
// player-token writes (and warns once at startup).
const SB_URL = process.env.KHASRANA_SB_URL || "https://ooyloaobatemfguiwyew.supabase.co";
const SB_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9veWxvYW9iYXRlbWZndWl3eWV3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU5NDUzOTUsImV4cCI6MjExMTUyMTM5NX0.DUjRx-IZKMy2FxA8z6lkFIRvlC7dAGkY2sNJudBrTUQ";
const SB_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || "";
const TRUSTED_RECORDS = SB_SERVICE_KEY.length > 0;
if (!TRUSTED_RECORDS) {
  console.warn("SUPABASE_SERVICE_KEY not set — trusted records disabled, falling back to player-token writes");
}
const tokenCache = new Map();
// Token-cache hygiene (audit T19): entries already expire after 5 minutes
// (the freshness window validateToken honours), but expired entries used
// to sit in the map forever. A periodic sweep now removes them, and the
// cache is capped so a flood of distinct tokens cannot grow it without
// bound — oldest entries are evicted first.
const TOKEN_CACHE_CAP = 5000;
setInterval(() => {
  const now = Date.now();
  for (const [tok, hit] of tokenCache) if (!hit || hit.exp <= now) tokenCache.delete(tok);
  while (tokenCache.size > TOKEN_CACHE_CAP) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    tokenCache.delete(oldest);
  }
}, 60 * 1000).unref?.();
async function validateToken(token) {
  if (!token || typeof token !== "string" || token.length < 20) return null;
  const hit = tokenCache.get(token);
  if (hit && hit.exp > Date.now()) return hit.userId;
  try {
    const r = await fetch(SB_URL + "/auth/v1/user", { headers: { apikey: SB_ANON, Authorization: "Bearer " + token } });
    if (!r.ok) return null;
    const u = await r.json();
    if (u && u.id) { tokenCache.set(token, { userId: u.id, exp: Date.now() + 5 * 60 * 1000 }); return u.id; }
  } catch (e) { /* auth service unreachable: play on without an account */ }
  return null;
}
function attachAuth(room, idx, m) {
  const s = room.seats[idx];
  if (!s) return;
  if (typeof m.photoUrl === "string" && m.photoUrl.startsWith(SB_URL + "/storage/")) s.photoUrl = m.photoUrl.slice(0, 400);
  if (m.authToken) {
    s.authToken = String(m.authToken).slice(0, 2000);
    // Seat/account binding race (audit T10): capture the seat's memberId
    // now and apply the async validation result ONLY if the seat is still
    // occupied by the same member when it returns — otherwise a slow
    // check could stamp the previous occupant's account onto a new one.
    const mid = s.memberId;
    validateToken(s.authToken).then((uid) => {
      const cur = room.seats[idx];
      if (!uid || !cur || cur.memberId !== mid) return;
      cur.userId = uid;
      if (room.phase === "lobby") broadcastLobby(room); else if (room.state) broadcast(room);
    });
  }
}
// Trusted competitive stats (server v16): one row per player in
// public.ranked_stats, maintained ONLY by the server with the service key
// — the leaderboard reads this table, never client-written fields. The
// table is created by the owner in the Supabase dashboard; until it exists
// this function degrades gracefully (a failed read/write is logged and the
// match row is never lost because of it).
//
// Server v18: the primary path is the atomic apply_ranked_result RPC
// (migrations/trusted-records-atomic.sql, STEP 3) — a single
// INSERT ... ON CONFLICT that increments in one statement. The v16
// read-modify-write lost increments when two matches for the same player
// ended in parallel (retest R02 / TR-03).
//
// Server v19 (retest v88 R02/R03): the call now goes to the 3-arg RPC
// (migrations/trusted-records-idempotent.sql, STEP 4) carrying the
// match's stable key; the ranked_applied ledger makes the increment
// idempotent per (match_key, user_id). Retry policy, chosen so a retry
// can never double-count:
//   - fetch THROWS (network error — the RPC may or may not have
//     committed): retry the SAME RPC with the SAME key, up to 3 attempts
//     total. The ledger turns a retry after a hidden commit into a no-op.
//   - HTTP 404 (function missing — STEP 4 not run yet): fall back ONCE
//     to the legacy read-modify-write below, with the one-time warning.
//   - any other HTTP status: the function exists and may have committed,
//     so falling back would risk exactly the R03 double-count. Log it
//     and skip the stats update; the match row is already safe.
let rankedRpcWarned = false;
async function updateRankedStats(userId, result, matchKey) {
  if (!TRUSTED_RECORDS) return;
  const headers = { apikey: SB_SERVICE_KEY, Authorization: "Bearer " + SB_SERVICE_KEY };
  const payload = JSON.stringify({ p_user_id: userId, p_result: result, p_match_key: matchKey || null });
  for (let attempt = 1; attempt <= 3; attempt++) {
    let r;
    try {
      r = await fetch(SB_URL + "/rest/v1/rpc/apply_ranked_result", {
        method: "POST",
        headers: Object.assign({}, headers, { "Content-Type": "application/json" }),
        body: payload,
      });
    } catch (e) {
      if (attempt < 3) { await new Promise((res) => setTimeout(res, 300 * attempt)); continue; }
      console.error("apply_ranked_result unreachable after 3 attempts for " + userId + " (" + (e && e.message ? e.message : e) + ") — stats skipped, match row unaffected");
      return;
    }
    if (r.ok) return;
    if (r.status === 404) {
      if (!rankedRpcWarned) {
        rankedRpcWarned = true;
        console.warn("apply_ranked_result (3-arg) not found — falling back to read-modify-write; run migrations/trusted-records-idempotent.sql (STEP 4) in the Supabase SQL Editor");
      }
      return updateRankedStatsLegacy(userId, result, headers);
    }
    console.error("apply_ranked_result failed for " + userId + " (HTTP " + r.status + ") — stats skipped, no fallback (the call may have committed)");
    return;
  }
}
async function updateRankedStatsLegacy(userId, result, headers) {
  try {
    const url = SB_URL + "/rest/v1/ranked_stats?user_id=eq." + encodeURIComponent(userId)
      + "&select=user_id,played,wins,losses,ties";
    let cur = { played: 0, wins: 0, losses: 0, ties: 0 };
    const r = await fetch(url, { headers });
    if (!r.ok) {
      console.error("ranked_stats read failed for " + userId + " (HTTP " + r.status + ") — stats skipped, match row unaffected");
      return;
    }
    const rows = await r.json();
    if (Array.isArray(rows) && rows[0]) {
      cur = {
        played: rows[0].played | 0, wins: rows[0].wins | 0,
        losses: rows[0].losses | 0, ties: rows[0].ties | 0,
      };
    }
    const next = {
      user_id: userId, played: cur.played + 1,
      wins: cur.wins + (result === "win" ? 1 : 0),
      losses: cur.losses + (result === "loss" ? 1 : 0),
      ties: cur.ties + (result === "tie" ? 1 : 0),
      updated_at: new Date().toISOString(),
    };
    const w = await fetch(SB_URL + "/rest/v1/ranked_stats?on_conflict=user_id", {
      method: "POST",
      headers: Object.assign({}, headers, {
        "Content-Type": "application/json", Prefer: "resolution=merge-duplicates",
      }),
      body: JSON.stringify(next),
    });
    if (!w.ok) console.error("ranked_stats write failed for " + userId + " (HTTP " + w.status + ") — stats skipped, match row unaffected");
  } catch (e) {
    console.error("ranked_stats error for " + userId + ":", e && e.message ? e.message : e);
  }
}
async function recordMatchForSeat(room, seatIdx, totals, winnerSeat, matchKey) {
  try {
    const s = room.seats[seatIdx];
    if (!s || !s.userId) return;
    // With trusted records the server writes with the service key, so the
    // player's own (possibly stale) token is no longer needed; without it
    // the old player-token path still needs the token.
    if (!TRUSTED_RECORDS && !s.authToken) return;
  const players = totals.map((score, i) => ({
    name: room.seats[i] ? room.seats[i].name : "لاعب",
    score,
    avatar: room.seats[i] ? room.seats[i].avatar || null : null,
  }));
  // Per-seat result (retest v88 R07): winnerSeat >= 0 is a plain win/loss.
  // winnerSeat === -2 is the engine's tie AT THE MINIMUM total: only the
  // seats sitting on that minimum drew — a seat above it lost the match
  // (totals [50,50,100] record tie/tie/loss, not tie for all three).
  // winner_name stays null on any tie (audit T6).
  let result;
  if (winnerSeat >= 0) result = seatIdx === winnerSeat ? "win" : "loss";
  else result = totals[seatIdx] === Math.min(...totals) ? "tie" : "loss";
  const body = {
    user_id: s.userId, players, my_score: totals[seatIdx],
    winner_name: winnerSeat >= 0 && room.seats[winnerSeat] ? room.seats[winnerSeat].name : null,
    result, mode: "online",
  };
  // Server v19 (retest v88 R04/R05): the trusted row carries the match's
  // stable key; the partial unique index on (match_key, user_id) plus
  // Prefer: resolution=ignore-duplicates makes a retry after a lost
  // response a no-op instead of a duplicate row. The key is a trusted-
  // records feature (STEP 4 column), so the legacy player-token path
  // keeps writing keyless rows exactly as before.
  if (TRUSTED_RECORDS && matchKey) body.match_key = matchKey;
  // Trusted write headers: the service key replaces the player token
  // entirely (audit T3/F2). Fallback keeps today's player-token headers.
  const writeHeaders = TRUSTED_RECORDS
    ? { apikey: SB_SERVICE_KEY, Authorization: "Bearer " + SB_SERVICE_KEY }
    : { apikey: SB_ANON, Authorization: "Bearer " + s.authToken };
  // Retry on network errors and 5xx, up to 3 attempts total with the
  // SAME key (audit T7 + v19): thanks to the key, retrying a write whose
  // response was lost is safe. Other HTTP statuses are not retried —
  // repeating them cannot succeed.
  for (let attempt = 1; attempt <= 3; attempt++) {
    let r;
    try {
      r = await fetch(SB_URL + "/rest/v1/matches", {
        method: "POST",
        headers: Object.assign({}, writeHeaders, {
          "Content-Type": "application/json",
          Prefer: "resolution=ignore-duplicates",
        }),
        body: JSON.stringify(body),
      });
    } catch (e) {
      console.error("match record error for seat " + seatIdx + " (attempt " + attempt + "/3):", e && e.message ? e.message : e);
      if (attempt < 3) { await new Promise((res) => setTimeout(res, 1000)); continue; }
      console.error("match record LOST for seat " + seatIdx + " after 3 attempts (network) — match_key " + (matchKey || "none"));
      return;
    }
    if (r.ok) {
      // The match row is safely written; now the trusted stats update.
      // A ranked_stats failure must never lose the match row, so it is
      // fire-and-forget inside its own try/catch.
      await updateRankedStats(s.userId, result, matchKey);
      return;
    }
    console.error("match record failed for seat " + seatIdx + " (HTTP " + r.status + ", attempt " + attempt + "/3)");
    if (r.status < 500) return;
    if (attempt < 3) await new Promise((res) => setTimeout(res, 1000));
    else console.error("match record LOST for seat " + seatIdx + " after 3 attempts (HTTP " + r.status + ") — match_key " + (matchKey || "none"));
  }
  } catch (e) { console.error("match record failed for seat " + seatIdx + ":", e && e.message ? e.message : e); }
}
function broadcastAll(room, obj) {
  room.seats.forEach((s) => { if (s.ws) send(s.ws, obj); });
}

function broadcastLobby(room) {
  room.seats.forEach((s) => {
    if (s.ws) send(s.ws, {
      t: "lobby", code: room.code, size: room.size, host: room.hostSeat,
      listed: room.listed, botDifficulty: room.botDifficulty, theme: room.theme, turnTime: room.turnTime,
      target: room.target || 100,
      humans: room.seats.filter((x) => x.name && !x.bot).length,
      seats: room.seats.map((x) => ({ name: x.name, connected: x.connected, bot: !!x.bot, avatar: x.avatar || null, uid: x.userId || null, photoUrl: x.photoUrl || null })),
      canStart: room.seats.every((x) => x.name) && room.hostSeat !== -1,
    });
  });
}

function seatOf(room, ws) { return room.seats.findIndex((s) => s.ws === ws); }

function startMatch(room) {
  room.state = engine.newMatch(room.seats.map((s) => s.name), room.target);
  room.recorded = false;
  room.matchKey = null;
  room.summary = null;
  room.lastEvent = null;
  engine.startRound(room.state);
  room.phase = "playing";
  syncTurn(room);
  broadcast(room);
}

// Apply one play (human, bot, or the turn-timer auto-play) and broadcast.
function applyPlay(room, seat, cardId, picks) {
  const prevDeadline = room.turnDeadline;
  if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
  room.turnDeadline = null;
  room.turnEpoch++;
  const res = engine.resolvePlay(room.state, seat, cardId, picks);
  if (!res.ok) {
    // A rejected play must never kill the turn clock (playtest freeze,
    // 2026-12-02): hand the current turn its clock back with whatever
    // time was left on it, or reschedule the bot if it is a bot's turn.
    if (room.phase === "playing" && room.state) {
      const cur = room.state.turn;
      if (seatAuto(room, cur)) maybeBotTurn(room);
      else armTurnTimer(room, prevDeadline ? Math.max(300, prevDeadline - Date.now()) : undefined);
    }
    return res;
  }
  room.lastEvent = res.event;
  room.lastActivity = Date.now();
  if (res.roundOver) {
    room.summary = res.roundOver;
    room.phase = res.roundOver.matchOver ? "matchOver" : "roundOver";
    room.turnDeadline = null;
    if (res.roundOver.matchOver && !room.recorded) {
      room.recorded = true;
      // Server v19: ONE idempotency key for the whole finished match —
      // every seat's match row and ranked increment is keyed by it, and
      // clients see it in the state/summary to dedupe their local records.
      room.matchKey = crypto.randomUUID();
      res.roundOver.matchKey = room.matchKey;
      for (let i = 0; i < room.seats.length; i++) recordMatchForSeat(room, i, res.roundOver.totals, res.roundOver.winner, room.matchKey);
    }
  }
  syncTurn(room);
  broadcast(room);
  return res;
}

// A seat the computer must play for right now: a real bot seat, or a
// human seat whose owner is currently disconnected (seat recovery: the
// match must keep moving for everyone else while the seat is reserved).
function seatAuto(room, idx) {
  const s = room.seats[idx];
  return !!s && !!s.name && (s.bot || !s.connected);
}

// ---- Seat recovery: grace period for disconnected human seats ----
// A human seat that loses its socket is RESERVED for GRACE_MS: it stays
// in the match, the computer plays its turns (seatAuto above, at medium
// strength — the same as the turn-timer auto-play), and a rejoin with
// the seat's token restores the human to their exact seat/hand/score.
// When the grace runs out the seat converts to a permanent bot (its
// token dies with it, so a late rejoin fails cleanly) — or, in the
// lobby, the seat is freed so the room can refill and re-host.
function clearGrace(seat) {
  if (!seat) return;
  if (seat.graceTimer) { clearTimeout(seat.graceTimer); seat.graceTimer = null; }
  seat.dcAt = null;
}

function markDisconnected(room, seatIdx) {
  const s = room.seats[seatIdx];
  if (!s) return;
  s.connected = false;
  s.ws = null;
  if (!s.name || s.bot) return;
  if (!s.dcAt) s.dcAt = Date.now();
  if (s.graceTimer) clearTimeout(s.graceTimer);
  s.graceTimer = setTimeout(() => {
    if (room.seats[seatIdx]) room.seats[seatIdx].graceTimer = null;
    expireGrace(room, seatIdx);
  }, GRACE_MS);
  s.graceTimer.unref?.();
}

// Host handover (audit T12): when the host's seat departs — an explicit
// leave in ANY phase, or a grace expiry — host control moves to the first
// connected human seat. A host who merely dropped their socket inside the
// grace period is NOT departed: they keep the seat and may still rejoin.
function fixHostAfterDeparture(room, departedIdx) {
  const h = room.seats[room.hostSeat];
  const hostGone = !h || !h.name || h.bot || room.hostSeat === departedIdx;
  if (!hostGone) return;
  let idx = room.seats.findIndex((s) => s.name && !s.bot && s.connected);
  if (idx < 0) idx = room.seats.findIndex((s) => s.name && !s.bot);
  if (idx >= 0) room.hostSeat = idx;
}

function expireGrace(room, seatIdx) {
  try {
    if (!rooms.has(room.code)) return;
    const s = room.seats[seatIdx];
    if (!s || !s.name || s.bot || s.connected) return; // rejoined in time
    s.dcAt = null;
    if (room.phase === "lobby") {
      room.seats[seatIdx] = { name: null, token: null, memberId: null, ws: null, connected: false, bot: false, dcAt: null, graceTimer: null };
      if (room.seats.every((x) => !x.name)) { rooms.delete(room.code); return; }
      fixHostAfterDeparture(room, seatIdx);
      broadcastLobby(room);
    } else {
      s.bot = true;
      s.token = null; // the seat is a bot now: the old token no longer rejoins
      s.connected = true; // bot seats report connected, like start-filled bots
      s.ws = null;
      fixHostAfterDeparture(room, seatIdx);
      broadcast(room);
      // Grace-expiry clock (audit T21): restart the turn machinery ONLY
      // when the expired seat owned the current turn. Otherwise the
      // current player's deadline stays exactly as it was — somebody
      // else's grace expiring must not hand them a fresh full clock.
      if (room.state && room.state.turn === seatIdx) syncTurn(room);
    }
  } catch (e) {
    console.error("grace expiry failed:", e);
  }
}

// After every broadcast: let a bot seat move, and (re)arm the human turn clock.
function syncTurn(room) {
  maybeBotTurn(room);
  armTurnTimer(room);
}

// A card the engine is guaranteed to accept for this seat (picks = null):
// the forced card if one exists, else any plain card (it captures or
// trails), else a sweeper (it sweeps a non-empty floor, and on an empty
// floor the Komi always burns legally when the whole hand is sweepers —
// as does a Jack when no Komi is held).
function fallbackCardId(state, seat) {
  const hand = state.players[seat] ? state.players[seat].hand : [];
  if (!hand.length) return null;
  if (engine.komiTrapActive(state)) return hand[0].id;
  const forced = engine.forcedCards(hand, state.floor);
  if (forced.length) return forced[0].id;
  const plain = hand.find((c) => !engine.isSweeper(c));
  if (plain) return plain.id;
  const komi = hand.find((c) => engine.isKomi(c));
  if (komi) return komi.id;
  return hand[0].id;
}

// The per-turn clock: if a human does not play in time, the computer plays for them.
function armTurnTimer(room, delayMs) {
  if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
  room.turnDeadline = null;
  if (room.phase !== "playing" || !room.state) return;
  if (!room.turnTime || room.turnTime <= 0) return; // «بدون» — no per-turn limit
  const seat = room.state.turn;
  if (!room.seats[seat] || seatAuto(room, seat)) return; // bot/disconnected seats are bot-driven, not clocked
  const epoch = ++room.turnEpoch;
  const delay = delayMs != null ? delayMs : room.turnTime * 1000;
  room.turnDeadline = Date.now() + delay;
  room.turnTimer = setTimeout(() => {
    room.turnTimer = null;
    onTurnTimeout(room, seat, epoch);
  }, delay);
  room.turnTimer.unref?.();
}

// The clock ran out on a human seat: play for them at medium strength.
// bot.chooseCard checks the engine's forced-Basra lock first (and the
// fallback below does the same), so a forced card is always the one
// played. Nothing here may throw or give up: a failed auto-play falls
// back to a guaranteed-legal card, then to a short retry — an idle or
// disconnected player can never freeze the match again.
function onTurnTimeout(room, seat, epoch) {
  try {
    if (room.turnEpoch !== epoch || room.phase !== "playing" || !room.state) return;
    if (!rooms.has(room.code) || room.state.turn !== seat) return;
    let cardId = bot.chooseCard(room.state, seat, "medium");
    if (cardId === null || cardId === undefined) cardId = fallbackCardId(room.state, seat);
    if (cardId === null || cardId === undefined) { armTurnTimer(room, 1000); return; }
    const res = applyPlay(room, seat, cardId, null);
    if (!res.ok) {
      const fb = fallbackCardId(room.state, seat);
      if (fb !== null && fb !== undefined && fb !== cardId) applyPlay(room, seat, fb, null);
      else if (room.phase === "playing" && room.state && room.state.turn === seat) armTurnTimer(room, 1000);
    }
  } catch (e) {
    console.error("turn auto-play failed:", e);
    try { if (room.phase === "playing" && rooms.has(room.code)) armTurnTimer(room, 1000); } catch { }
  }
}

// If the current turn belongs to a computer-driven seat (a bot, or a
// disconnected human inside their recovery grace), schedule its move.
function maybeBotTurn(room) {
  if (room.phase !== "playing" || !room.state) return;
  const seat = room.state.turn;
  if (!seatAuto(room, seat)) return;
  if (room.botTimer) return;
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    try {
      if (room.phase !== "playing" || !room.state) return;
      if (!rooms.has(room.code)) return;
      // Act on whoever's turn it is NOW: a stale timer must never play a
      // card for the wrong seat or out of turn — and never for a human
      // who has reconnected in the meantime.
      const cur = room.state.turn;
      if (!seatAuto(room, cur)) return;
      // Real bots play at the room's difficulty; a disconnected human's
      // seat plays at medium, exactly like the turn-timer auto-play.
      const level = room.seats[cur].bot ? room.botDifficulty : "medium";
      let cardId = bot.chooseCard(room.state, cur, level);
      if (cardId === null || cardId === undefined) cardId = fallbackCardId(room.state, cur);
      if (cardId === null || cardId === undefined) return;
      applyPlay(room, cur, cardId, null);
    } catch (e) {
      console.error("bot move failed:", e);
      try { if (room.phase === "playing" && rooms.has(room.code)) maybeBotTurn(room); } catch { }
    }
  }, 900 + Math.floor(Math.random() * 600));
  room.botTimer.unref?.();
}

const server = http.createServer((req, res) => {
  if (req.url === "/" || req.url === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    // No live room count here (audit T8): the health route is public and
    // used to advertise exactly how many rooms exist to probe.
    res.end("Khasrana server OK v" + SERVER_VERSION);
  } else { res.writeHead(404); res.end(); }
});

// Origin policy (audit T8): the game is served from GitHub Pages and from
// inside the Android app (file:// WebView); local test clients connect
// from localhost. Browser connections from any other http(s) origin are
// refused at the handshake. No Origin header at all (native tooling, the
// Node test suites) is allowed.
function verifyClient(info, cb) {
  const origin = info.origin || (info.req && info.req.headers ? info.req.headers.origin : null);
  if (!origin) return cb(true);
  if (origin === "file://") return cb(true);
  // Android WebView serialises the opaque file:// origin as the literal
  // string "null" on WebSocket handshakes — without this line the app
  // itself is refused (found live 2026-12-03, room creation dead in the
  // APK). Sandboxed web contexts send the same value; the payload/rate
  // limits above are the load-bearing protections.
  if (origin === "null") return cb(true);
  if (origin.startsWith("https://ekaa2010.github.io")) return cb(true);
  try {
    const u = new URL(origin);
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1") return cb(true);
  } catch { /* fall through to refusal */ }
  return cb(false, 403, "Forbidden origin");
}
const wss = new WebSocketServer({ server, maxPayload: 65536, verifyClient });

// ---- Room eviction (audit T19) ----
// Rooms used to live forever while any client stayed connected. Every
// room now tracks lastActivity (create/join/rejoin and any in-room
// message), and a sweep removes rooms idle for over 30 minutes no matter
// who is still connected. A room whose match is in progress but which
// has been active within the window is, by that same test, never swept.
const ROOM_IDLE_MS = 30 * 60 * 1000;
function destroyRoom(room) {
  if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
  if (room.botTimer) { clearTimeout(room.botTimer); room.botTimer = null; }
  room.seats.forEach((s) => { if (s) clearGrace(s); });
  rooms.delete(room.code);
}
setInterval(() => {
  const now = Date.now();
  rooms.forEach((room) => {
    if (now - (room.lastActivity || room.createdAt || 0) > ROOM_IDLE_MS) destroyRoom(room);
  });
}, 60 * 1000).unref?.();

// Failed-join throttle (audit T8): room codes are six characters from a
// 31-symbol alphabet, and blind code-guessing is choked off per source
// IP — more than 10 bad-code joins inside a minute closes the socket.
const joinFailures = new Map(); // ip -> [timestamps]
function noteJoinFailure(ip) {
  const now = Date.now();
  const arr = (joinFailures.get(ip) || []).filter((t) => now - t < 60 * 1000);
  arr.push(now);
  joinFailures.set(ip, arr);
  return arr.length > 10;
}

wss.on("connection", (ws, req) => {
  ws.isAlive = true;
  // REQUIRED with maxPayload: when a frame exceeds the limit the ws
  // library emits an 'error' event on the socket and terminates just
  // that connection — but with no 'error' listener attached, Node turns
  // it into an uncaught exception and the whole process dies (one big
  // frame would take every room down). Swallow per-socket errors here;
  // the close handler below still runs the normal seat bookkeeping.
  ws.on("error", () => { });
  ws.on("pong", () => { ws.isAlive = true; });
  const clientIp = (req && req.socket && req.socket.remoteAddress) || "unknown";
  let roomsCreated = 0; // per-socket room-creation cap (audit T8)
  let myRoom = null;

  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== "object" || Array.isArray(m)) return;
    const err = (error, code) => send(ws, { t: "error", error, code: code || "err" });
    try {

    if (m.t === "list") {
      const open = [];
      rooms.forEach((r) => {
        if (r.phase !== "lobby" || !r.listed) return;
        const joined = r.seats.filter((s) => s.name).length;
        if (joined >= r.size) return;
        open.push({ code: r.code, host: r.seats[r.hostSeat] ? r.seats[r.hostSeat].name : "", size: r.size, joined, target: r.target || 100 });
      });
      send(ws, { t: "rooms", rooms: open });
      return;
    }

    if (m.t === "create") {
      if (roomsCreated >= 3) return err("وصلت لحد إنشاء الغرف من الاتصال ده — اقفل وافتح من جديد لو محتاج غرفة تانية.", "too-many-rooms");
      roomsCreated++;
      const size = [2, 3, 4].includes(m.size) ? m.size : 2;
      const room = {
        code: newCode(), size, hostSeat: 0, phase: "lobby",
        listed: m.listed !== false, botDifficulty: "medium", botTimer: null, theme: cleanTheme(m.theme),
        target: [50, 100, 150, 200].includes(m.target) ? m.target : 100,
        turnTime: cleanTurnTime(m.turnTime),
        turnTimer: null, turnDeadline: null, turnEpoch: 0,
        seats: Array.from({ length: size }, () => ({ name: null, token: null, memberId: null, ws: null, connected: false, bot: false, dcAt: null, graceTimer: null })),
        state: null, summary: null, matchKey: null, lastEvent: null, createdAt: Date.now(), lastActivity: Date.now(),
      };
      room.seats[0] = { name: cleanName(m.name), token: newToken(), memberId: newToken(), ws, connected: true, avatar: cleanAvatar(m.avatar), dcAt: null, graceTimer: null };
      attachAuth(room, 0, m);
      rooms.set(room.code, room);
      myRoom = room;
      send(ws, { t: "joined", code: room.code, seat: 0, token: room.seats[0].token, size });
      broadcastLobby(room);
      return;
    }

    if (m.t === "join") {
      const room = rooms.get(String(m.code || "").toUpperCase().trim());
      if (!room) {
        if (noteJoinFailure(clientIp)) { try { ws.close(); } catch { } }
        return err("الغرفة دي مش موجودة — اتأكد من الكود.", "no-room");
      }
      if (room.phase !== "lobby") return err("اللعبة في الغرفة دي بدأت خلاص.", "started");
      const free = room.seats.findIndex((s) => !s.name);
      if (free < 0) return err("الغرفة دي كاملة.", "full");
      room.seats[free] = { name: cleanName(m.name), token: newToken(), memberId: newToken(), ws, connected: true, avatar: cleanAvatar(m.avatar), dcAt: null, graceTimer: null };
      attachAuth(room, free, m);
      myRoom = room;
      room.lastActivity = Date.now();
      send(ws, { t: "joined", code: room.code, seat: free, token: room.seats[free].token, size: room.size });
      broadcastLobby(room);
      return;
    }

    if (m.t === "rejoin") {
      const room = rooms.get(String(m.code || "").toUpperCase().trim());
      if (!room) return err("الغرفة دي مش موجودة.", "no-room");
      const idx = room.seats.findIndex((s) => s.token && s.token === m.token);
      if (idx < 0) return err("مش لاقي مقعدك في الغرفة دي — ممكن تكون مهلة الرجوع خلصت والمقعد بقى كمبيوتر.", "no-seat");
      if (room.seats[idx].ws && room.seats[idx].ws !== ws) { try { room.seats[idx].ws.close(); } catch { } }
      room.seats[idx].ws = ws;
      room.seats[idx].connected = true;
      clearGrace(room.seats[idx]); // back in time: the seat is the human's again
      myRoom = room;
      room.lastActivity = Date.now();
      send(ws, { t: "joined", code: room.code, seat: idx, token: room.seats[idx].token, size: room.size });
      if (room.phase === "lobby") broadcastLobby(room); else broadcast(room);
      // If the match is waiting on a seat with no clock running (e.g. the
      // returner themselves, whose clock was never armed while away),
      // restart the turn machinery — without touching a live deadline.
      if (room.phase === "playing" && room.state && !room.turnDeadline) syncTurn(room);
      return;
    }

    if (!myRoom) return err("لازم تدخل غرفة الأول.", "no-room-yet");
    const room = myRoom;
    const seat = seatOf(room, ws);
    if (seat < 0) return err("مش لاقي مقعدك.", "no-seat");
    room.lastActivity = Date.now(); // any in-room message counts as activity (audit T19)

    if (m.t === "chat") {
      const text = String(m.text || "").trim().slice(0, 200);
      if (!text) return;
      // Chat moderation (rashed 2026-12-03): no links, no profanity. The
      // message is dropped and only the sender is told why.
      const blocked = chatBlocked(text);
      if (blocked) return err("🚫 الرسالة دي مينفعش تتبعت في الشات — الروابط والألفاظ الخارجة ممنوعة.", "chat-blocked");
      const now = Date.now();
      if (room.lastChatAt && room.lastChatAt[seat] && now - room.lastChatAt[seat] < 300) return;
      (room.lastChatAt = room.lastChatAt || {})[seat] = now;
      broadcastAll(room, { t: "chat", seat, name: room.seats[seat].name, text });
      return;
    }

    if (m.t === "emote") {
      if (!EMOTES.includes(m.id)) return;
      const now = Date.now();
      if (room.lastEmoteAt && room.lastEmoteAt[seat] && now - room.lastEmoteAt[seat] < 700) return;
      (room.lastEmoteAt = room.lastEmoteAt || {})[seat] = now;
      broadcastAll(room, { t: "emote", seat, id: m.id });
      return;
    }

    if (m.t === "fx") {
      // Crazy reactions: relay a targeted animated effect to the whole room.
      if (!FX.includes(m.fx)) return;
      const to = m.to;
      if (!Number.isInteger(to) || to === seat || to < 0 || to >= room.size) return;
      const now = Date.now();
      if (room.lastFxAt && room.lastFxAt[seat] && now - room.lastFxAt[seat] < 1200) return;
      (room.lastFxAt = room.lastFxAt || {})[seat] = now;
      broadcastAll(room, { t: "fx", fx: m.fx, from: seat, to });
      return;
    }

    if (m.t === "rtc") {
      // WebRTC voice signaling: forward the payload to one roommate. The
      // payload shapes are the client's own and do NOT change — but the
      // relay no longer forwards arbitrary data (audit T17): the payload
      // must be a small object carrying one of the known signaling kinds
      // the client actually sends (hello / voice-on / voice-off / offer /
      // answer / ice; "candidate" is the kind the long-standing rtc test
      // suite uses for the same ICE message).
      const to = m.to;
      if (!Number.isInteger(to) || to === seat || to < 0 || to >= room.size) return;
      const data = m.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      if (!RTC_KINDS.includes(data.kind)) return;
      let dataLen = 0;
      try { dataLen = JSON.stringify(data).length; } catch { return; }
      if (dataLen >= 16384) return;
      const target = room.seats[to];
      if (!target || !target.ws || target.bot) return;
      send(target.ws, { t: "rtc", from: seat, data: m.data });
      return;
    }

    if (m.t === "theme") {
      if (seat !== room.hostSeat) return;
      const th = cleanTheme(m.theme);
      if (!th) return;
      room.theme = th;
      if (room.phase === "lobby") broadcastLobby(room); else broadcast(room);
      return;
    }

    if (m.t === "botDifficulty") {
      if (room.phase !== "lobby" || seat !== room.hostSeat) return;
      if (BOT_LEVELS.includes(m.level)) { room.botDifficulty = m.level; broadcastLobby(room); }
      return;
    }

    if (m.t === "start") {
      if (room.phase !== "lobby") return;
      if (seat !== room.hostSeat) return err("صاحب الغرفة بس هو اللي يقدر يبدأ.", "not-host");
      if (!room.seats.every((s) => s.name)) {
        if (m.bots === true) {
          const humans = room.seats.filter((s) => s.name && !s.bot).length;
          if (humans < 2) return err("محتاج لاعب تاني حقيقي على الأقل عشان تبدأ بالكمبيوتر.", "need-humans");
          let bn = 0;
          room.seats.forEach((s) => {
            if (!s.name) { bn++; s.name = "كمبيوتر " + bn; s.bot = true; s.connected = true; s.token = null; s.ws = null; }
          });
        } else {
          return err("لسه في كراسي فاضية — استنى لما الغرفة تكمل، أو ابدأ وكمّل الباقي كمبيوتر.", "not-full");
        }
      }
      startMatch(room);
      return;
    }

    if (m.t === "play") {
      if (room.phase !== "playing" || !room.state) return;
      if (room.state.turn !== seat) return err("مش دورك.", "not-turn");
      if (m.authToken && room.seats[seat]) {
        // Keep the seat's token fresh so the end-of-match history write
        // succeeds — but once the seat is bound to an account, NEVER
        // overwrite its token (audit T10): a different token arriving on
        // this seat must not rebind the seat's recorded identity.
        const s = room.seats[seat];
        if (!s.userId) {
          s.authToken = String(m.authToken).slice(0, 2000);
          const mid = s.memberId;
          validateToken(s.authToken).then((uid) => {
            const cur = room.seats[seat];
            if (uid && cur && cur.memberId === mid) cur.userId = uid;
          });
        }
      }
      const res = applyPlay(room, seat, m.cardId, Array.isArray(m.picks) ? m.picks : null);
      if (!res.ok) return err(res.error, res.code);
      return;
    }

    if (m.t === "nextRound") {
      if (room.phase !== "roundOver" || !room.state) return;
      room.summary = null;
      room.lastEvent = null;
      engine.startRound(room.state);
      room.phase = "playing";
      syncTurn(room);
      broadcast(room);
      return;
    }

    if (m.t === "newMatch") {
      if (room.phase !== "matchOver") return;
      startMatch(room);
      return;
    }

    if (m.t === "leave") {
      handleLeave(room, seat, ws);
      myRoom = null;
      return;
    }
    } catch (e) {
      // A malformed or unexpected message must never crash the socket,
      // the room, or the process (playtest freeze, 2026-12-02: a literal
      // "null" frame killed the whole server — every client in every
      // room saw "connection lost").
      console.error("message handler error:", e);
      try { send(ws, { t: "error", error: "رسالة غير صالحة.", code: "bad-message" }); } catch { }
    }
  });

  ws.on("close", () => {
    try {
      if (!myRoom) return;
      const seat = seatOf(myRoom, ws);
      if (seat >= 0) {
        // Seat recovery: the seat is NOT lost — it is reserved for the
        // grace period, auto-played meanwhile, and a token rejoin
        // restores it. (A stale socket closing after a rejoin finds
        // seatOf() === -1 above, so it can never clobber the new socket.)
        markDisconnected(myRoom, seat);
        if (myRoom.phase === "lobby") broadcastLobby(myRoom); else broadcast(myRoom);
        maybeBotTurn(myRoom); // if it is the away seat's turn, keep the match moving
        scheduleCleanup(myRoom);
      }
    } catch (e) {
      console.error("close handler error:", e);
    }
  });
});

function handleLeave(room, seat, ws) {
  if (room.phase === "lobby") {
    if (room.seats[seat]) clearGrace(room.seats[seat]);
    room.seats[seat] = { name: null, token: null, memberId: null, ws: null, connected: false, bot: false, dcAt: null, graceTimer: null };
    if (room.seats.every((s) => !s.name)) { rooms.delete(room.code); return; }
    fixHostAfterDeparture(room, seat);
    broadcastLobby(room);
  } else {
    // Leaving mid-match keeps the seat reserved for the grace period,
    // exactly like a dropped socket: the token can still bring them back.
    markDisconnected(room, seat);
    fixHostAfterDeparture(room, seat);
    broadcast(room);
    maybeBotTurn(room);
    scheduleCleanup(room);
  }
}

function scheduleCleanup(room) {
  setTimeout(() => {
    if (room.seats.every((s) => s.bot || !s.connected)) rooms.delete(room.code);
  }, 30 * 60 * 1000).unref?.();
}

// keepalive
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) { try { ws.terminate(); } catch { } return; }
    ws.isAlive = false;
    try { ws.ping(); } catch { }
  });
}, 30000).unref?.();

// Only listen when run directly (node server.js). Test suites require
// this module to drive recordMatchForSeat against a stubbed Supabase.
if (require.main === module) {
  server.listen(PORT, () => console.log("Khasrana server listening on :" + PORT));
}
module.exports = { recordMatchForSeat, publicState, SERVER_VERSION };
