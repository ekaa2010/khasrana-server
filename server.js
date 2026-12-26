"use strict";
// خسرانة KHASRANA — online server: private rooms by code, WebSocket.
// The server is the referee: it deals, validates every play with the same
// engine as the local game, and never sends a player anyone else's cards.
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const engine = require("./engine");
const bot = require("./bot");
const { chatBlocked, cleanPlayerName } = require("./chatfilter");
const BOT_LEVELS = ["easy", "medium", "hard", "pro"];
// Theme ids as the client sends them: tables t1–t27, cards c1–c27. The
// two halves are validated INDEPENDENTLY (audit T5): the old single regex
// capped ids at 10 and nulled the WHOLE theme when either half failed, so
// any room whose host picked a newer table or card set silently fell back
// to no theme at all. Now a valid half is kept and only the invalid half
// falls back to the default ("t1" / "c1").
const TABLE_ID = /^t(?:[1-9]|1[0-9]|2[0-7])$/;
const CARDS_ID = /^c(?:[1-9]|1[0-9]|2[0-7])$/;
function cleanTheme(t) {
  if (!t || typeof t !== "object") return null;
  const table = TABLE_ID.test(String(t.table || "")) ? String(t.table) : "t1";
  const cards = CARDS_ID.test(String(t.cards || "")) ? String(t.cards) : "c1";
  return { table, cards };
}

const PORT = process.env.PORT || 8080;
const SERVER_VERSION = 160;
// Seat-recovery grace: how long a disconnected human seat stays reserved
// for a token rejoin before it converts to a permanent bot (in-match) or
// is freed (lobby). Overridable for tests.
const GRACE_MS = (() => {
  const v = parseInt(process.env.KHASRANA_GRACE_MS || "", 10);
  return Number.isInteger(v) && v >= 0 ? v : 180 * 1000;
})();
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
// Protocol/resource guards (SD-09 audit): frame size is capped by the ws
// layer (maxPayload on the WebSocketServer below), chat text is sliced
// to 200 chars, failed joins are throttled per IP (noteJoinFailure), and
// room creation is capped per socket (3, in the connection handler).
// Server v20 adds the two guards that were missing: a GLOBAL room cap
// (per-socket caps alone let many sockets mint rooms without bound) and
// a per-connection message-rate ceiling (per-seat chat/emote/fx throttles
// never bounded play/list/create floods).
const MAX_ROOMS = (() => {
  const v = parseInt(process.env.KHASRANA_MAX_ROOMS || "", 10);
  return Number.isInteger(v) && v > 0 ? v : 500;
})();
const MSG_RATE_LIMIT = (() => {
  const v = parseInt(process.env.KHASRANA_MSG_RATE_LIMIT || "", 10);
  return Number.isInteger(v) && v > 0 ? v : 100;
})();
const MSG_RATE_WINDOW_MS = (() => {
  const v = parseInt(process.env.KHASRANA_MSG_RATE_WINDOW_MS || "", 10);
  return Number.isInteger(v) && v > 0 ? v : 10 * 1000;
})();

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
// Names are sanitised and filtered server-side (chatfilter.cleanPlayerName):
// control/bidi characters stripped, 20 code points max, links and clear
// profanity fall back to the default name.
const cleanName = (n) => cleanPlayerName(n);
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
    // Server v25: a pending rematch ask at matchOver — who asked, who has
    // accepted so far, and which seats still have to consent.
    rematch: room.rematch ? { by: room.rematch.by, accepted: Array.from(room.rematch.accepted), needed: rematchNeeded(room) } : null,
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
const FX = ["dragon", "wave", "tomato", "bomb", "chickenfly", "freeze", "punch", "hearts", "laugh", "shock", "classic_dragon", "classic_wave", "classic_tomato", "classic_bomb", "classic_chicken", "classic_freeze", "classic_punch", "classic_hearts"];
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
// V157 closure (F1): staging must never silently fall back to the PRODUCTION Supabase project.
// Production leaves KHASRANA_ENV unset and behaves exactly as before. A staging deploy sets KHASRANA_ENV=staging and then
// MUST provide KHASRANA_SB_URL + KHASRANA_SB_ANON explicitly, and the URL must not be the production project.
if (process.env.KHASRANA_ENV === "staging") {
  const u = process.env.KHASRANA_SB_URL || "", k = process.env.KHASRANA_SB_ANON || "";
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(u) || !k || /ooyloaobatemfguiwyew/.test(u) || /ooyloaobatemfguiwyew/.test(Buffer.from((k.split(".")[1] || ""), "base64").toString("utf8"))) {
    console.error("[env-guard] KHASRANA_ENV=staging requires KHASRANA_SB_URL and KHASRANA_SB_ANON for a NON-production Supabase project. Refusing to start.");
    process.exit(78);
  }
}
const SB_URL = process.env.KHASRANA_SB_URL || "https://ooyloaobatemfguiwyew.supabase.co";
const SB_ANON = process.env.KHASRANA_SB_ANON || "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9veWxvYW9iYXRlbWZndWl3eWV3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU5NDUzOTUsImV4cCI6MjExMTUyMTM5NX0.DUjRx-IZKMy2FxA8z6lkFIRvlC7dAGkY2sNJudBrTUQ";
const SB_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || "";
const TRUSTED_RECORDS = SB_SERVICE_KEY.length > 0;
if (!TRUSTED_RECORDS) {
  console.warn("SUPABASE_SERVICE_KEY not set — trusted records disabled, falling back to player-token writes");
}
const economyGlue = require("./economy-glue");
economyGlue.init(SB_URL, SB_SERVICE_KEY);
// KHASRANA MASTER (staging): tournament + royal-queue glue.
const tourneyGlue = require("./tourney-glue").createTourneyGlue({
  sbUrl: SB_URL, serviceKey: SB_SERVICE_KEY,
  stateDir: process.env.ECONOMY_OUTBOX_DIR ? require("path").join(process.env.ECONOMY_OUTBOX_DIR, "..", "tourney") : null,
  rooms,
  makeRoom: ({ size = 2, listed = false, target = 100 } = {}) => {
    const room = {
      code: newCode(), size, hostSeat: 0, phase: "lobby",
      listed, botDifficulty: "medium", botTimer: null, autoAdvanceTimer: null, theme: cleanTheme(undefined),
      target, turnTime: cleanTurnTime(undefined),
      turnTimer: null, turnDeadline: null, turnEpoch: 0,
      seats: Array.from({ length: size }, () => ({ name: null, token: null, memberId: null, ws: null, connected: false, bot: false, dcAt: null, graceTimer: null })),
      state: null, summary: null, matchKey: null, rematch: null, rematchTimer: null, lastEvent: null, createdAt: Date.now(), lastActivity: Date.now(),
    };
    rooms.set(room.code, room);
    return room;
  }
});
// V160: البحث عن خصم (matchmaking) — quick + ranked 1v1. See matchmaking.js.
let matchmaker = null;   // created after the helpers it needs are defined (see initMatchmaker below)
const tokenCache = new Map();
// Token-cache hygiene (audit T19): entries already expire after 5 minutes
// (the freshness window validateToken honours), but expired entries used
// to sit in the map forever. The unified lifecycle sweep (KH-11, below)
// removes them periodically and caps the cache so a flood of distinct
// tokens cannot grow it without bound — oldest entries evicted first.
const TOKEN_CACHE_CAP = 5000;
// V157 (R1-R3): validateTokenDetailed distinguishes "the auth service said
// this token is invalid" from "we could not reach it" and supports a hard
// timeout. validateToken keeps its exact historical contract (uid or null,
// no timeout) for every other caller.
// V157 (Moss fix, post-ChatGPT-review): the positive token cache must never
// outlive the credential itself. The cache TTL alone is not enough — a JWT
// whose own exp has passed must be rejected by EVERY fast path (the cache
// in validateTokenDetailed and the cachedUserId peek), even while its cache
// entry is still inside the 5-minute TTL. The decoded exp is used ONLY as
// an additional expiry gate: identity still comes exclusively from a live
// /auth/v1/user response (cached under the exact token bytes) — an
// unverified payload never establishes who the caller is. A token whose
// payload cannot be decoded fails closed here and is decided by the live
// validation below, exactly as before.
function jwtExpMs(token) {
  try {
    const p = String(token).split(".");
    if (p.length !== 3) return null;
    const c = JSON.parse(Buffer.from(p[1], "base64url").toString("utf8"));
    return typeof c.exp === "number" && isFinite(c.exp) ? c.exp * 1000 : null;
  } catch { return null; }
}
async function validateTokenDetailed(token, timeoutMs) {
  if (!token || typeof token !== "string" || token.length < 20) return { uid: null, status: "invalid" };
  const now0 = Date.now();
  const hit = tokenCache.get(token);
  if (hit && hit.exp > now0) {
    if (jwtNotExpired(token, now0)) return { uid: hit.userId, status: "ok", cached: true };
    tokenCache.delete(token); // credential expired: never serve it from cache
  }
  try {
    const init = { headers: { apikey: SB_ANON, Authorization: "Bearer " + token } };
    if (timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
    const r = await fetch(SB_URL + "/auth/v1/user", init);
    if (r.status >= 500 || r.status === 429) return { uid: null, status: "unavailable" };
    if (!r.ok) return { uid: null, status: "invalid" };
    const u = await r.json();
    if (u && u.id) {
      // Cap the entry at the token's own expiry so it can never outlive it.
      const expMs = jwtExpMs(token);
      const cap = expMs !== null ? Math.min(Date.now() + 5 * 60 * 1000, expMs) : Date.now() + 5 * 60 * 1000;
      tokenCache.set(token, { userId: u.id, exp: cap });
      return { uid: u.id, status: "ok" };
    }
    return { uid: null, status: "invalid" };
  } catch (e) { /* auth service unreachable / timed out: play on without an account */ }
  return { uid: null, status: "unavailable" };
}
async function validateToken(token) {
  return (await validateTokenDetailed(token, 0)).uid;
}
// Positive-cache peek: NEVER dispatches a request. Honours the token's own
// expiry as well as the cache TTL (see jwtExpMs note above).
function cachedUserId(token) {
  if (!token || typeof token !== "string") return null;
  const now = Date.now();
  const hit = tokenCache.get(token);
  return hit && hit.exp > now && jwtNotExpired(token, now) ? hit.userId : null;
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
    const tokenSent = s.authToken;
    validateToken(tokenSent).then((uid) => {
      if (!uid) { console.warn("[auth] token validation failed — seat stays unbound (room " + room.code + " seat " + idx + ")"); return; }
      const cur = room.seats[idx];
      if (!cur || cur.memberId !== mid) return;
      cur.userId = uid;
      cur.verifiedAuth = { token: tokenSent, uid }; // exactly the string the auth service just accepted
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
//
// Server v20: the match flow no longer calls this function — record_match
// (STEP 5, below) writes the row and the increment in ONE transaction.
// updateRankedStats is retained for compatibility; the legacy
// player-token path in recordMatchForSeat still calls it, where it
// no-ops because TRUSTED_RECORDS is false there.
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
// ---- Trusted records v20: ONE atomic write per seat (STEP 5) ----
// Server v21 (retest v90 V90-01/02) makes the pending queue durable
// (file outbox + pending_records mirror, STEP 6), removes every silent
// drop, and gates new match starts while record_match is missing — see
// the queue implementation below.
// Server v22 (retest v91 V91-01..05) closes the remaining
// durability-ordering gaps with one theme — durable-first, continuous
// sync: a record is written into the durable queue BEFORE its first
// delivery attempt (a process kill during the retry backoff can no
// longer lose it, V91-01); HTTP 408/429 are retryable and honour
// Retry-After (V91-02); the mirror upsert is retried by the flusher
// until it lands (V91-03); mirror recovery at boot retries with
// backoff until the read succeeds and reads ALL pages, adopting the
// provider's page size when it caps below the requested limit
// (V91-04/05); and a definitive 4xx rejection moves the record to the
// dead-letter file (mirror row kept) instead of leaving it queued
// forever or dropping it silently.
// Retest v89 (V89-01/03/04/05): the v19 flow wrote the match row and the
// ranked increment as two separate REST calls, so a lost response or a
// transient 5xx between them could leave a row without its count (or the
// reverse), a persistent outage lost the record after 3 attempts, and
// the silent read-modify-write fallback for a missing RPC still raced.
// STEP 5 (migrations/record-match-atomic.sql) replaces both calls with
// ONE function — record_match — that performs the idempotency-ledger
// insert, the match-row insert and the ranked increment in a single
// transaction, keyed by the match key: a retry with the same key returns
// 'duplicate' and changes nothing, so the server may retry freely after
// ANY failure and the two writes can never diverge.
const RECORDS_BACKOFF_MS = (() => {
  const v = parseInt(process.env.KHASRANA_RECORDS_BACKOFF_MS || "", 10);
  return Number.isInteger(v) && v >= 0 ? v : 500;
})();
const RECORDS_FLUSH_MS = (() => {
  const v = parseInt(process.env.KHASRANA_RECORDS_FLUSH_MS || "", 10);
  return Number.isInteger(v) && v > 0 ? v : 30 * 1000;
})();
const RECORDS_DEADLETTER_MS = (() => {
  const v = parseInt(process.env.KHASRANA_RECORDS_DEADLETTER_MS || "", 10);
  return Number.isInteger(v) && v > 0 ? v : 7 * 24 * 60 * 60 * 1000;
})();
const RECORDS_REPROBE_MS = (() => {
  const v = parseInt(process.env.KHASRANA_RECORDS_REPROBE_MS || "", 10);
  return Number.isInteger(v) && v > 0 ? v : 60 * 1000;
})();
// Server v22: the first delay before a failed mirror-recovery read is
// retried; the delay doubles per failure up to a 5-minute cap and the
// retries never give up, so a provider outage at boot self-heals
// without a restart (V91-04).
const RECORDS_RECOVERY_MS = (() => {
  const v = parseInt(process.env.KHASRANA_RECORDS_RECOVERY_MS || "", 10);
  return Number.isInteger(v) && v > 0 ? v : 15 * 1000;
})();
// Server v22: a provider's Retry-After is honoured, but never beyond
// this cap, so a broken or hostile Retry-After cannot park a record
// (or a seat's recording) for hours (V91-02).
const RECORDS_RETRY_AFTER_CAP_MS = (() => {
  const v = parseInt(process.env.KHASRANA_RECORDS_RETRY_AFTER_CAP_MS || "", 10);
  return Number.isInteger(v) && v >= 0 ? v : 60 * 1000;
})();
// Mirror recovery page size (V91-05): pages of this many rows are
// requested until a short page ends the table; if the provider caps a
// page below this, the observed size is adopted instead.
const MIRROR_PAGE_SIZE = 1000;
const RECORD_MAX_ATTEMPTS = 5;
// True while record_match is known to be missing (the boot probe or a
// call returned 404). Surfaced on /health; cleared by the first
// successful record_match call or by a successful re-probe. While it is
// set, starting a NEW online match is refused (readiness gate below) —
// matches already running are never interrupted.
// Server v21 (retest v90 V90-01/02): the pending queue is DURABLE. A
// record enters it only after being appended (with fsync) to the file
// outbox on local disk, and it is mirrored into the Supabase
// pending_records table (STEP 6) whenever PostgREST is reachable, so
// the queue survives a process restart — and even a full redeploy, via
// the mirror, which the boot recovery reads back. Entries are NEVER
// silently dropped: they stay queued until delivered, and only an entry
// undeliverable for over RECORDS_DEADLETTER_MS (7 days) moves to the
// dead-letter file, with a loud ERROR log — it is never deleted from
// existence, and its mirror row is kept.
// Server v22 (retest v91 V91-01/02): the queue is now entered BEFORE
// the first delivery attempt, not after the attempts fail — delivery
// runs FROM the queue and a confirmed success is what removes the
// entry. And a record the provider definitively rejects (a non-408/429
// 4xx) no longer waits out the 7 days in the queue: it moves to the
// dead-letter file immediately, loudly, mirror row kept — the same
// never-silent, never-deleted treatment, just without the wait.
const OUTBOX_PATH = process.env.KHASRANA_OUTBOX_PATH || path.join(__dirname, "data", "pending-records.jsonl");
const DEADLETTER_PATH = process.env.KHASRANA_DEADLETTER_PATH || path.join(__dirname, "data", "dead-letter.jsonl");
let recordsDegraded = false;
const pendingRecords = new Map(); // "match_key|user_id" -> {rec, firstFailedAt, mirrored}

function recordsMigrationError(what) {
  console.error("ERROR [records] " + what + " — run migrations/record-match-atomic.sql (STEP 5) in the Supabase SQL Editor");
}

// The provider's Retry-After hint, in milliseconds (0 when absent or
// unparseable). Both forms are supported: a delay in seconds and an
// HTTP-date.
function parseRetryAfterMs(r) {
  try {
    const v = r.headers && typeof r.headers.get === "function" ? r.headers.get("retry-after") : null;
    if (!v) return 0;
    const secs = Number(v);
    if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000));
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return Math.max(0, t - Date.now());
  } catch { /* a broken header is no hint at all */ }
  return 0;
}

// One record_match attempt. Returns { outcome, retryAfterMs } with
// outcome one of:
//   "ok"      — recorded OR duplicate; either way the record is durably
//               in and the count applied exactly once.
//   "missing" — HTTP 404: the function does not exist. Never retried and
//               NEVER falls back to the old two-step or read-modify-write
//               writes (that fallback is exactly what raced, V89-03).
//   "fatal"   — other 4xx: the request itself is rejected; retrying
//               cannot help. (Server v22: the caller dead-letters the
//               record loudly instead of dropping it, V91-02.)
//   "retry"   — network error, 5xx, or (server v22, V91-02) HTTP 408 /
//               429: transient; the call may or may not have committed,
//               and retrying with the same key is safe because the
//               function is idempotent per (match_key, user_id). For
//               408/429 the provider's Retry-After rides along.
async function callRecordMatchOnce(rec) {
  let r;
  try {
    r = await fetch(SB_URL + "/rest/v1/rpc/record_match", {
      method: "POST",
      headers: { apikey: SB_SERVICE_KEY, Authorization: "Bearer " + SB_SERVICE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        p_match_key: rec.matchKey, p_user_id: rec.userId, p_result: rec.result,
        p_players: rec.players, p_my_score: rec.myScore, p_winner_name: rec.winnerName, p_mode: rec.mode,
      }),
    });
  } catch (e) {
    return { outcome: "retry", retryAfterMs: 0 };
  }
  if (r.ok) {
    if (recordsDegraded) {
      recordsDegraded = false;
      console.log("[records] record_match reachable again — records state ok");
    }
    return { outcome: "ok", retryAfterMs: 0 };
  }
  if (r.status === 404) {
    if (!recordsDegraded) {
      recordsDegraded = true;
      recordsMigrationError("record_match function is missing (HTTP 404) — match records are NOT being written");
    }
    return { outcome: "missing", retryAfterMs: 0 };
  }
  if (r.status === 408 || r.status === 429) {
    const retryAfterMs = parseRetryAfterMs(r);
    console.warn("[records] record_match answered HTTP " + r.status + " for " + rec.userId + (retryAfterMs ? " (Retry-After " + retryAfterMs + "ms)" : "") + " — transient, will retry");
    return { outcome: "retry", retryAfterMs };
  }
  if (r.status >= 500) return { outcome: "retry", retryAfterMs: 0 };
  console.error("[records] record_match rejected for " + rec.userId + " (HTTP " + r.status + ") — not retryable");
  return { outcome: "fatal", retryAfterMs: 0 };
}

// Up to maxAttempts tries with exponential backoff; only "retry"
// outcomes consume another attempt. A provider-supplied Retry-After
// raises (never lowers) the wait, capped at
// RECORDS_RETRY_AFTER_CAP_MS. Returns the final outcome.
async function attemptRecordMatch(rec, maxAttempts) {
  let outcome = "retry";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await callRecordMatchOnce(rec);
    outcome = res.outcome;
    if (outcome !== "retry") return outcome;
    if (attempt < maxAttempts) {
      const backoff = RECORDS_BACKOFF_MS * Math.pow(2, attempt - 1);
      const wait = Math.max(backoff, Math.min(res.retryAfterMs || 0, RECORDS_RETRY_AFTER_CAP_MS));
      await new Promise((res2) => setTimeout(res2, wait));
    }
  }
  return outcome;
}

// ---- Durable pending queue (server v21): file outbox + STEP 6 mirror ----
// The file layer is the queue's source of truth on this host: an entry
// is appended (and fsync'd) BEFORE it counts as queued, and removed by
// an atomic rewrite (temp file + rename) once delivered or
// dead-lettered, so a crash at any point leaves a consistent file. The
// mirror layer (public.pending_records, STEP 6) additionally survives a
// full redeploy that wipes the local disk: boot recovery merges it back
// into the queue. Delivery is always through the idempotent
// record_match, so an entry recovered twice is still delivered once.
// Server v22: entries are created BEFORE the first delivery attempt
// (see recordMatchForSeat), each entry tracks whether the mirror holds
// it (entry.mirrored — in memory only; an entry loaded from the file is
// assumed unmirrored until a successful upsert or a mirror read proves
// otherwise), and the flusher keeps re-mirroring unmirrored entries
// until the upsert lands.
function outboxAppend(entry) {
  fs.mkdirSync(path.dirname(OUTBOX_PATH), { recursive: true });
  const fd = fs.openSync(OUTBOX_PATH, "a");
  try {
    fs.writeSync(fd, JSON.stringify({ rec: entry.rec, firstFailedAt: entry.firstFailedAt }) + "\n");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
function outboxRewrite() {
  fs.mkdirSync(path.dirname(OUTBOX_PATH), { recursive: true });
  const tmp = OUTBOX_PATH + ".tmp";
  const lines = Array.from(pendingRecords.values())
    .map((e) => JSON.stringify({ rec: e.rec, firstFailedAt: e.firstFailedAt }));
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, lines.length ? lines.join("\n") + "\n" : "");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, OUTBOX_PATH);
}
function outboxRewriteQuiet() {
  try { outboxRewrite(); } catch (e) { console.error("[records] file outbox rewrite failed (" + (e && e.message ? e.message : e) + ") — queue state is still held in memory and in the mirror"); }
}
function loadOutboxFromDisk() {
  let raw;
  try { raw = fs.readFileSync(OUTBOX_PATH, "utf8"); }
  catch (e) {
    if (e && e.code !== "ENOENT") console.error("[records] file outbox unreadable (" + (e && e.message ? e.message : e) + ") — relying on the pending_records mirror");
    return;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (!obj || !obj.rec || !obj.rec.matchKey || !obj.rec.userId) continue;
      const key = obj.rec.matchKey + "|" + obj.rec.userId;
      if (!pendingRecords.has(key)) {
        // Mirror state is not persisted: a file-loaded entry counts as
        // unmirrored until the flusher's upsert lands or a mirror read
        // proves the row is already there (V91-03).
        pendingRecords.set(key, { rec: obj.rec, firstFailedAt: obj.firstFailedAt || Date.now(), mirrored: false });
      }
    } catch { console.warn("[records] skipped a malformed line in the file outbox"); }
  }
  if (pendingRecords.size) console.log("[records] recovered " + pendingRecords.size + " pending record(s) from the file outbox");
}
function serviceHeaders(extra) {
  return Object.assign({ apikey: SB_SERVICE_KEY, Authorization: "Bearer " + SB_SERVICE_KEY }, extra || {});
}
// Mirror writes are best-effort: a failure here never blocks the file
// layer or a delivery attempt. Server v22: the caller learns whether
// the upsert landed (true only on an ok HTTP response) so the entry's
// mirrored flag — and the flusher's standing re-mirror — can trust it.
async function mirrorUpsert(rec) {
  try {
    const r = await fetch(SB_URL + "/rest/v1/pending_records?on_conflict=match_key,user_id", {
      method: "POST",
      headers: serviceHeaders({ "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates" }),
      body: JSON.stringify({ match_key: rec.matchKey, user_id: rec.userId, payload: rec }),
    });
    return r.ok;
  } catch { return false; /* mirror is a second layer; the file outbox already holds the record */ }
}
async function mirrorDelete(rec) {
  try {
    await fetch(SB_URL + "/rest/v1/pending_records?match_key=eq." + encodeURIComponent(rec.matchKey) + "&user_id=eq." + encodeURIComponent(rec.userId), {
      method: "DELETE",
      headers: serviceHeaders(),
    });
  } catch { /* a stale mirror row is re-delivered idempotently on the next boot, never double-counted */ }
}
// Shared mirror promise (KH-126-04 residual, v127 retest): every driver
// (the enqueueing seat call, the flusher's standing sync) goes through
// this one helper, so a queue entry has AT MOST ONE mirror upsert in
// flight at any moment — concurrent drivers await the same promise
// instead of each POSTing their own copy. A settled failure clears the
// stored promise so the next driver may retry; success latches
// entry.mirrored.
function ensureMirrored(entry) {
  if (entry.mirrored) return Promise.resolve(true);
  if (entry.mirrorPromise) return entry.mirrorPromise;
  const p = (async () => {
    const ok = await mirrorUpsert(entry.rec);
    if (ok) entry.mirrored = true;
    return ok;
  })();
  entry.mirrorPromise = p;
  const clear = () => { if (entry.mirrorPromise === p) entry.mirrorPromise = null; };
  p.then(clear, clear);
  return p;
}
// Mirror recovery retry state (server v22, V91-04): a failed recovery
// read schedules its own retry with a doubling delay, independent of
// the record_match re-probe, and the retries never give up — a
// provider outage at boot heals itself once the provider returns, no
// restart needed. A fully successful read resets the delay.
let mirrorRecoveryTimer = null;
let mirrorRecoveryDelayMs = RECORDS_RECOVERY_MS;
function scheduleMirrorRecovery() {
  if (!TRUSTED_RECORDS || mirrorRecoveryTimer) return;
  const delay = mirrorRecoveryDelayMs;
  mirrorRecoveryDelayMs = Math.min(mirrorRecoveryDelayMs * 2, 5 * 60 * 1000);
  mirrorRecoveryTimer = setTimeout(async () => {
    mirrorRecoveryTimer = null;
    try { await recoverPendingRecords(); } catch { scheduleMirrorRecovery(); }
  }, delay);
  mirrorRecoveryTimer.unref?.();
}

// Mirror recovery: fetch every mirrored pending record and merge it
// into the queue (deduped against the file layer by match_key|user_id).
// Merged entries are also written into the file outbox so both layers
// hold them from then on, and they count as mirrored (the read itself
// proves it) — as does any already-queued entry the read sees.
// Server v22 (V91-05): the read is PAGINATED — pages are requested
// until a short page ends the table; if the provider caps a page below
// MIRROR_PAGE_SIZE, the observed size is adopted and paging continues
// at that size, so a capped provider cannot silently truncate a large
// backlog. A failed read (any page) schedules a retry via
// scheduleMirrorRecovery and returns whatever was merged so far.
async function recoverPendingRecords() {
  if (!TRUSTED_RECORDS) return 0;
  let merged = 0;
  let offset = 0;
  let pageSize = MIRROR_PAGE_SIZE;
  for (;;) {
    let rows;
    try {
      const r = await fetch(SB_URL + "/rest/v1/pending_records?select=match_key,user_id,payload,created_at&order=match_key.asc,user_id.asc&limit=" + pageSize + "&offset=" + offset, { headers: serviceHeaders() });
      if (!r.ok) {
        console.warn("[records] pending_records mirror unreadable (HTTP " + r.status + ") — relying on the file outbox; recovery will retry");
        scheduleMirrorRecovery();
        return merged;
      }
      rows = await r.json();
    } catch (e) {
      console.warn("[records] pending_records mirror unreachable (" + (e && e.message ? e.message : e) + ") — relying on the file outbox; recovery will retry");
      scheduleMirrorRecovery();
      return merged;
    }
    const page = Array.isArray(rows) ? rows : [];
    for (const row of page) {
      const rec = row && row.payload;
      if (!rec || !rec.matchKey || !rec.userId) continue;
      const key = rec.matchKey + "|" + rec.userId;
      const existing = pendingRecords.get(key);
      if (existing) { existing.mirrored = true; continue; } // the read proves the mirror holds it
      const entry = { rec, firstFailedAt: Date.parse(row.created_at) || Date.now(), mirrored: true };
      try { outboxAppend(entry); } catch (e) { console.error("[records] file outbox append failed during mirror recovery (" + (e && e.message ? e.message : e) + ") — record held in memory and in the mirror"); }
      pendingRecords.set(key, entry);
      merged++;
    }
    if (page.length === 0) break;
    if (page.length < pageSize) {
      if (offset === 0) {
        // The provider capped the page below the requested size:
        // adopt the observed size and keep paging at it — stopping
        // here would truncate the backlog at one capped page.
        pageSize = page.length;
        offset += page.length;
        continue;
      }
      break; // a short page at the adopted size is the end of the table
    }
    offset += page.length;
  }
  mirrorRecoveryDelayMs = RECORDS_RECOVERY_MS;
  if (merged) console.log("[records] recovered " + merged + " pending record(s) from the pending_records mirror");
  return merged;
}
function deadLetterAppend(entry, reason) {
  const rec = entry.rec;
  try {
    fs.mkdirSync(path.dirname(DEADLETTER_PATH), { recursive: true });
    const fd = fs.openSync(DEADLETTER_PATH, "a");
    try {
      fs.writeSync(fd, JSON.stringify({ rec, firstFailedAt: entry.firstFailedAt, deadLetteredAt: Date.now(), reason: reason || "undeliverable" }) + "\n");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  } catch (e) {
    console.error("ERROR [records] DEAD-LETTER WRITE FAILED for match_key " + rec.matchKey + " (" + (e && e.message ? e.message : e) + ") — the record stays queued");
    return false;
  }
  // The mirror row (if any) is deliberately KEPT, so even this record
  // can still be recovered by a future boot once the provider is fixed.
  console.error("ERROR [records] pending record DEAD-LETTERED (match_key " + rec.matchKey + ", user " + rec.userId + ") — " + (reason || ("undeliverable for over " + Math.round(RECORDS_DEADLETTER_MS / 86400000) + " days")) + "; moved to " + DEADLETTER_PATH + " for manual reconciliation (mirror row kept, nothing deleted)");
  return true;
}

// Queue exits (server v22). An entry can be touched concurrently — it
// sits in the queue from BEFORE its first delivery attempt, so the
// immediate attempt loop and the flusher may both reach an exit for it.
// The identity check makes the exit single-winner: whoever finds the
// entry still queued under its key owns the exit; the loser no-ops.
// record_match idempotency makes the overlapping attempts themselves
// safe; these guards keep the bookkeeping (file rewrite, mirror
// delete, dead-letter append) from running twice.
function removePendingRecord(key, entry) {
  if (pendingRecords.get(key) !== entry) return false;
  pendingRecords.delete(key);
  outboxRewriteQuiet();
  mirrorDelete(entry.rec);
  return true;
}
function deadLetterEntry(key, entry, reason) {
  if (pendingRecords.get(key) !== entry) return false;
  if (!deadLetterAppend(entry, reason)) return false; // write failed: stays queued
  pendingRecords.delete(key);
  outboxRewriteQuiet();
  return true;
}

// Enters a record into the durable queue and returns its entry.
// Server v22: this now runs BEFORE the first delivery attempt (the
// caller delivers from the queue), and the mirror attempt is awaited
// so the entry's mirrored flag is settled by the time delivery starts
// — a failed upsert is not forgotten, the flusher keeps retrying it
// (V91-03).
async function enqueuePendingRecord(rec) {
  const key = rec.matchKey + "|" + rec.userId;
  const existing = pendingRecords.get(key);
  if (existing) {
    // Already queued (KH-126-04 residual): ownership is decided HERE,
    // synchronously — if another driver owns the entry, this caller
    // must not start a second delivery loop for it; if it is unowned,
    // this caller claims it. No await intervenes between the check and
    // the claim, so two concurrent callers can never both own it.
    if (existing.inflight) return { entry: existing, owner: false };
    existing.inflight = true;
    return { entry: existing, owner: true };
  }
  // Born claimed (KH-126-04 residual, v127 retest race): the entry
  // enters the map ALREADY owned by this caller (inflight set at
  // creation, before the first await below). The earlier shape set the
  // flag only after the mirror await, and a slow mirrorUpsert opened a
  // window in which the flusher claimed the same entry and ran a
  // second mirror + a second RPC for it (writes=2, mirrors=2 for one
  // logical record; the ledger's idempotency masked the duplicate
  // delivery). The claim now precedes every await.
  const entry = { rec, firstFailedAt: Date.now(), mirrored: false, inflight: true };
  // Durable BEFORE queued: the fsync'd file append comes first; only
  // then does the record count as queued (a crash between the two loses
  // nothing — the file is the record).
  try { outboxAppend(entry); }
  catch (e) { console.error("[records] file outbox append failed (" + (e && e.message ? e.message : e) + ") — record held in memory and mirrored only"); }
  pendingRecords.set(key, entry);
  console.log("[records] record queued (match_key " + rec.matchKey + ", user " + rec.userId + ") — pending queue depth: " + pendingRecords.size);
  await ensureMirrored(entry);
  return { entry, owner: true };
}

// Pending-queue flusher: keeps retrying queued records with the same
// match keys until the provider recovers. Exits from the queue:
//   - a confirmed delivery ("ok") removes the entry (file rewrite +
//     mirror delete);
//   - a definitive rejection ("fatal", server v22) moves it to the
//     dead-letter file immediately, loudly, mirror row kept;
//   - an entry undeliverable past RECORDS_DEADLETTER_MS (7 days) is
//     dead-lettered the same way.
// A 404 (STEP 5 missing — the function may appear later) and transient
// failures leave the entry queued. Nothing ever leaves silently.
// Server v22 (V91-03): the flusher also owns the STANDING MIRROR SYNC —
// any entry the mirror does not hold yet is re-upserted here, tick
// after tick, until it lands, so a mirror failure at enqueue time
// heals itself while the record waits for the RPC.
setInterval(async () => {
  if (!pendingRecords.size) return;
  const now = Date.now();
  for (const [key, entry] of Array.from(pendingRecords)) {
    if (pendingRecords.get(key) !== entry) continue; // an exit elsewhere already handled it
    // Single-flight (KH-126-04): the seat's own delivery loop and this
    // flusher used to race on the same entry — the flusher's extra call
    // interleaved with the loop's backoff and inflated the attempt
    // count (test-idempotency (b) calls=3 instead of 2, (c) 6 instead
    // of 5). One driver at a time per entry; the flag is memory-only,
    // so a crash mid-delivery simply leaves the entry for the next boot.
    if (entry.inflight) continue;
    entry.inflight = true;
    try {
      await ensureMirrored(entry);
      // Identity re-check after the await (KH-126-04 residual): the
      // entry may have exited while the mirror call was in flight —
      // only deliver for the exact entry still queued under this key.
      if (pendingRecords.get(key) !== entry) continue;
      const { outcome } = await callRecordMatchOnce(entry.rec);
      if (outcome === "ok") {
        if (removePendingRecord(key, entry)) {
          console.log("[records] pending record flushed (match_key " + entry.rec.matchKey + ") — pending queue depth: " + pendingRecords.size);
        }
      } else if (outcome === "fatal") {
        deadLetterEntry(key, entry, "record_match definitively rejected the record (HTTP 4xx) — retrying cannot succeed");
      } else if (now - entry.firstFailedAt > RECORDS_DEADLETTER_MS) {
        deadLetterEntry(key, entry, null);
      }
    } finally { entry.inflight = false; }
  }
}, RECORDS_FLUSH_MS).unref?.();

// Readiness gate (server v21): while record_match is known to be
// missing, a NEW online match must not start — its results could not be
// recorded, and silently playing unrecorded ranked matches is worse
// than a short wait. Matches already in progress are never interrupted;
// their records queue durably above. Room creation, joining and lobbies
// are unaffected.
const RECORDS_GATE_MESSAGE = "السيرفر بيتصلّح دلوقتي — تسجيل النتائج واقف مؤقتاً، جرّب كمان شوية";
function matchStartBlocked() {
  return TRUSTED_RECORDS && recordsDegraded;
}

// Boot probe: POST a sentinel record whose p_result is invalid. The
// function validates the result BEFORE any write, so the sentinel fails
// inside the function (HTTP 400, 'invalid result') and nothing is ever
// written — while a missing function answers 404 (PGRST202) instead.
// A GET cannot do this job: PostgREST cannot match a parameterless GET
// to an argument-requiring function and answers 404 PGRST202 whether or
// not the function exists (the live v20 probe bug: DEGRADED forever on
// a healthy database). An unreachable provider at boot proves nothing
// either way — the first real record call settles the state.
async function probeRecordMatch() {
  try {
    const r = await fetch(SB_URL + "/rest/v1/rpc/record_match", {
      method: "POST",
      headers: { apikey: SB_SERVICE_KEY, Authorization: "Bearer " + SB_SERVICE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        p_match_key: "__probe__", p_user_id: "00000000-0000-0000-0000-000000000000", p_result: "__probe__",
        p_players: [], p_my_score: 0, p_winner_name: null, p_mode: "probe",
      }),
    });
    let code = null;
    try { const j = JSON.parse(await r.text()); code = j && j.code; } catch { /* non-JSON body */ }
    if (r.status === 404 || code === "PGRST202") {
      if (!recordsDegraded) {
        recordsDegraded = true;
        recordsMigrationError("record_match function is missing at boot (HTTP 404) — match records will NOT be written until it exists");
      }
    } else if (r.status === 400 && code === "P0001") {
      // Definitive presence: the function's OWN validation answered
      // (P0001 'invalid result'). Any other status (e.g. a 503 while the
      // database is down) proves nothing either way and leaves the flag
      // untouched.
      if (recordsDegraded) {
        recordsDegraded = false;
        console.log("[records] record_match reachable again (probe) — records state ok");
      }
    }
  } catch (e) {
    console.warn("[records] boot probe could not reach the records provider (" + (e && e.message ? e.message : e) + ") — state settles on the first record call");
  }
}
if (TRUSTED_RECORDS) {
  loadOutboxFromDisk();
  probeRecordMatch();
  // Mirror recovery retries itself with backoff if the read fails
  // (server v22, V91-04) — no second call site needed here.
  recoverPendingRecords();
  // While degraded, re-probe periodically so the readiness gate lifts
  // by itself once STEP 5 lands — no restart, no manual step.
  setInterval(() => { if (recordsDegraded) probeRecordMatch(); }, RECORDS_REPROBE_MS).unref?.();
}

async function recordMatchForSeat(room, seatIdx, totals, winnerSeat, matchKey, recOpts) {
  try {
    const s = room.seats[seatIdx];
    if (!s) return;
    // Server v27 (departure rule): a seat that walked out below the
    // 75% mark is not recorded at all — no match row, no ranked change,
    // nothing enters the durable queue. The skip is decided by the
    // recording plan (recordingPlan below) before this call is made.
    if (recOpts && recOpts.skip) {
      console.log("[records] seat " + seatIdx + " in room " + (room.code || "?") + " departed below the 75% mark — match not recorded for them (v27)");
      return;
    }
    if (!s.userId && s.authToken) {
      // Server v24 (v93 retest nit 2): a seat whose account binding failed
      // silently at join time (e.g. a stale restored-session token) used
      // to lose its record without a trace. Retry the validation once
      // here, at match end, with the freshest token the seat presented —
      // and if it still fails, say so loudly instead of skipping quietly.
      const mid = s.memberId;
      const uid = await validateToken(s.authToken);
      const cur = room.seats[seatIdx];
      if (uid && cur && cur.memberId === mid) {
        cur.userId = uid;
        console.log("[records] seat binding rescued at match end (room " + room.code + " seat " + seatIdx + ")");
      }
    }
    if (!s.userId) {
      if (s.authToken) console.error("[records] seat SKIPPED — token present but account unbound (room " + room.code + " seat " + seatIdx + ", name " + (s.name || "?") + ")");
      return;
    }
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
    // Server v27: when the recording plan drives the call, winnerSeat is
    // the FINISHERS' winner (a departed seat is never passed as winner),
    // the tie test uses the finishers' minimum (recOpts.tieMin), and a
    // departed seat at/above the 75% mark is forced to a loss
    // (recOpts.forceResult) whatever its final total says.
    let result;
    if (recOpts && recOpts.forceResult) result = recOpts.forceResult;
    else if (winnerSeat >= 0) result = seatIdx === winnerSeat ? "win" : "loss";
    else {
      const tieMin = recOpts && typeof recOpts.tieMin === "number" ? recOpts.tieMin : Math.min(...totals);
      result = totals[seatIdx] === tieMin ? "tie" : "loss";
    }
    const winnerName = winnerSeat >= 0 && room.seats[winnerSeat] ? room.seats[winnerSeat].name : null;

    if (TRUSTED_RECORDS) {
      // Server v20: ONE atomic record_match call per seat (STEP 5) — the
      // match row, the ranked increment and the idempotency ledger entry
      // commit together or not at all. A caller that has no match key
      // (direct/test calls) gets a fresh one: still exactly-once for
      // that call, and every retry of it reuses the same key.
      const rec = {
        matchKey: matchKey || crypto.randomUUID(),
        userId: s.userId, result, players,
        myScore: totals[seatIdx], winnerName, mode: "online",
      };
      // Server v22 (V91-01): DURABLE FIRST. The record enters the
      // durable queue — file outbox append + fsync, then a mirror
      // attempt — BEFORE any delivery attempt, so it never exists only
      // in memory: a process kill at any later point, including during
      // the retry backoff below, leaves it on disk (and, once mirrored,
      // in the database) for the next boot to deliver. Delivery then
      // runs from the queue: a confirmed success removes the entry, a
      // definitive rejection dead-letters it, and a transient failure
      // or a missing function simply leaves it queued for the flusher.
      const key = rec.matchKey + "|" + rec.userId;
      const enq = await enqueuePendingRecord(rec);
      const entry = enq.entry;
      // Single-flight ownership (KH-126-04 + v127 residual): the entry
      // was claimed atomically inside enqueuePendingRecord — at birth
      // for a fresh entry, or by the synchronous check-and-claim for an
      // existing one. A non-owner call (the same seat key delivered
      // twice concurrently) starts NO second loop and no second RPC:
      // the record is durably queued and its owner (or, after release,
      // the flusher) delivers it exactly once.
      if (!enq.owner) return;
      // Identity re-check after the enqueue awaits: run the delivery
      // loop only for the exact entry still queued under this key.
      if (pendingRecords.get(key) !== entry) return;
      let outcome;
      try { outcome = await attemptRecordMatch(rec, RECORD_MAX_ATTEMPTS); }
      finally { entry.inflight = false; }
      if (outcome === "ok") {
        removePendingRecord(key, entry);
      } else if (outcome === "fatal") {
        // The provider definitively rejected this record: it moves to
        // the dead-letter file (loud ERROR, mirror row kept) instead of
        // being dropped from memory or clogging the queue (V91-02).
        console.error("[records] record_match definitively rejected the record for " + s.userId + " — moving it to the dead-letter file");
        deadLetterEntry(key, entry, "record_match definitively rejected the record (HTTP 4xx) — retrying cannot succeed");
      } else if (outcome === "retry") {
        console.error("[records] record_match unreachable after " + RECORD_MAX_ATTEMPTS + " attempts for " + s.userId + " — record queued for retry");
      } else if (outcome === "missing") {
        // STEP 5 missing: the record is NOT written and NOT dropped —
        // it queues durably until the function appears (V90-02), and
        // the readiness gate stops new matches from starting meanwhile.
        console.error("[records] record_match missing for " + s.userId + " — record queued durably until STEP 5 lands");
      }
      return;
    }

    // Legacy player-token path (trusted records off): unchanged from
    // v19 — the player's own token writes their match row, keyless,
    // with the same retry discipline. No ranked stats are written on
    // this path (updateRankedStats no-ops without the service key).
    const body = {
      user_id: s.userId, players, my_score: totals[seatIdx],
      winner_name: winnerName,
      result, mode: "online",
    };
    // Fallback keeps today's player-token headers.
    const writeHeaders = { apikey: SB_ANON, Authorization: "Bearer " + s.authToken };
    // Retry on network errors and 5xx, up to 3 attempts total (audit
    // T7): a write whose response was lost may be repeated safely here
    // because this path has no ranked side effects. Other HTTP statuses
    // are not retried — repeating them cannot succeed.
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
        // Fire-and-forget inside its own try/catch (and a no-op without
        // trusted records): a stats failure must never lose the row.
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
  if (room.rematchTimer) { clearTimeout(room.rematchTimer); room.rematchTimer = null; }
  room.rematch = null;
  room.state = engine.newMatch(room.seats.map((s) => s.name), room.target);
  room.recorded = false;
  // Server v27: departure state is per-match — reset it for the new
  // match. Two seat shapes carry a ruling in with them:
  //  - a seat that enters already converted to a bot (it walked out of
  //    the previous match and its rejoin token died) is a bot from the
  //    start here: never recorded — marked departed at progress 0 so
  //    the recording plan skips it like any sub-threshold departure;
  //  - a human seat that is away before the first card (dropped in the
  //    lobby, still inside its grace) is unmanned from minute zero:
  //    its departure progress is 0, and a rejoin clears it as usual.
  room.seats.forEach((s) => {
    if (!s) return;
    s.departed = false;
    s.departedProgress = null;
    if (s.bot && s.userId) { s.departed = true; s.departedProgress = 0; }
    else if (s.name && !s.bot && !s.connected) s.departedProgress = 0;
  });
  room.matchKey = crypto.randomUUID();
  economyGlue.markMatchStart(room);
  room.summary = null;
  room.lastEvent = null;
  engine.startRound(room.state);
  room.phase = "playing";
  syncTurn(room);
  broadcast(room);
}

// ---- Rematch consent (server v25) ----
// Rashed's call (2026-12-03, after the v93 retest flagged the one-sided
// rematch): a new match at matchOver starts only when EVERY connected
// human player consents. The first «ماتش جديد» press is an ask; the other
// seats answer; bots and disconnected seats never vote (a disconnected
// human rejoins into the new match through seat recovery). An ask that
// is not completed within REMATCH_TIMEOUT_MS lapses. The state machine
// is deliberately free of socket code (the starter is injectable) so the
// suites can drive it against stub rooms.
const REMATCH_TIMEOUT_MS = 30000;
function rematchNeeded(room) {
  const out = [];
  room.seats.forEach((s, i) => { if (s && s.name && !s.bot && s.connected) out.push(i); });
  return out;
}
function rematchMaybeStart(room, startFn) {
  if (!room.rematch) return false;
  const needed = rematchNeeded(room);
  if (needed.length && needed.every((i) => room.rematch.accepted.has(i))) {
    room.rematch = null;
    (startFn || startMatch)(room);
    return true;
  }
  return false;
}
function rematchAsk(room, seat, startFn) {
  if (room.phase !== "matchOver" || room.rematch) return "none";
  room.rematch = { by: seat, accepted: new Set([seat]) };
  return rematchMaybeStart(room, startFn) ? "started" : "pending";
}
function rematchAnswer(room, seat, ok, startFn) {
  if (room.phase !== "matchOver" || !room.rematch) return "none";
  if (!ok) { room.rematch = null; return "declined"; }
  room.rematch.accepted.add(seat);
  return rematchMaybeStart(room, startFn) ? "started" : "pending";
}
function clearRematchTimer(room) {
  if (room.rematchTimer) { clearTimeout(room.rematchTimer); room.rematchTimer = null; }
}
function armRematchTimer(room) {
  clearRematchTimer(room);
  room.rematchTimer = setTimeout(() => {
    room.rematchTimer = null;
    if (room.rematch) { room.rematch = null; broadcast(room); }
  }, REMATCH_TIMEOUT_MS);
  room.rematchTimer.unref?.();
}

// ---- Departure recording rule (server v27) ----
// Rashed's ruling (2026-12-04): a player who leaves an online match —
// explicit leave or a dropped connection, the cause makes no
// difference — and does not come back before the recovery grace runs
// out is judged by how far the match had gone when his seat FIRST
// became unmanned (seat.departedProgress, stamped in markDisconnected
// from the board's last completed scoring):
//   progress < 75% of the target → the match is NOT recorded for him
//     at all: no match row, no ranked increment;
//   progress >= 75% → the match IS recorded for him as a LOSS,
//     whatever the computer made of his seat afterwards.
// Everyone else records normally — with one change: the recorded
// winner is chosen among the FINISHER seats only (never-departed
// seats, including anyone still inside their grace when the match
// ended and anyone who came back in time). A departed seat can no
// longer be the recorded winner, and winner_name names the finisher
// winner (null on a finisher tie). The players list in every row
// still shows all seats' names and final scores.
const DEPARTURE_LOSS_THRESHOLD = 0.75;

// Match progress in [0,1]: the highest seat total on the board over
// the match target, from the engine state's current totals (the last
// completed scoring — totals only move at round end).
function matchProgress(room) {
  if (!room || !room.state || !Array.isArray(room.state.players) || !room.state.players.length) return 0;
  const target = room.state.target || room.target || 100;
  if (!(target > 0)) return 0;
  const hi = Math.max.apply(null, room.state.players.map((p) => p.total || 0));
  return Math.min(1, Math.max(0, hi / target));
}

// The per-seat recording plan for a finished match: the finishers'
// winner seat (-2 = tie at the finishers' minimum) plus, per seat,
// the recOpts recordMatchForSeat consumes ({skip} for a sub-threshold
// departure, {forceResult:"loss"} at/above it, {tieMin} otherwise).
function recordingPlan(room, totals) {
  const fin = [];
  room.seats.forEach((s, i) => { if (s && !s.departed) fin.push(i); });
  let winnerSeat = -2, tieMin = null;
  if (fin.length) {
    tieMin = Math.min.apply(null, fin.map((i) => totals[i]));
    const atMin = fin.filter((i) => totals[i] === tieMin);
    if (atMin.length === 1) winnerSeat = atMin[0];
  }
  const perSeat = room.seats.map((s) => {
    if (!s || !s.departed) return tieMin == null ? null : { tieMin };
    const p = typeof s.departedProgress === "number" ? s.departedProgress : 0;
    return p >= DEPARTURE_LOSS_THRESHOLD ? { forceResult: "loss", tieMin } : { skip: true };
  });
  return { winnerSeat, perSeat };
}

// Record a naturally finished match for every seat, per the plan.
// Called only from applyPlay at matchOver (room.recorded guards the
// once-only firing); a match that never completes records nothing.
// Pure helpers inserted into server.js by apply_patch.py.
// Keep the already-approved departure rule and actual engine totals intact.
function recordingOutcome(room, totals, plan) {
  const results = room.seats.map((seat, i) => {
    const opts = plan.perSeat[i];
    if (opts && opts.skip) return 'skip';
    if (opts && opts.forceResult) return opts.forceResult;
    if (plan.winnerSeat >= 0) return i === plan.winnerSeat ? 'win' : 'loss';
    const tieMin = opts && typeof opts.tieMin === 'number' ? opts.tieMin : Math.min(...totals);
    return totals[i] === tieMin ? 'tie' : 'loss';
  });
  return { winnerSeat: plan.winnerSeat, results, departureAdjusted: room.seats.some(s => s && s.departed) };
}
// REVIEW FIX (Claude): cheap pre-check so a join against a started room only
// costs an outbound auth call when some human seat is actually reserved
// (disconnected, bound to an account, still inside its grace).
function hasReservableSeat(room, now, graceMs) {
  return !!room && ['playing','roundOver','matchOver'].includes(room.phase) && room.seats.some((s) =>
    s && s.userId && !s.bot && !s.departed && !s.connected && !s.ws && s.token && typeof s.dcAt === 'number' && now >= s.dcAt && now - s.dcAt < graceMs);
}
// ---- V157 recovery-auth admission (R1-R3, reviewed fix) ----------------------
// Code+account recovery of a reserved seat needs the caller's identity.
// Three ways to obtain it, cheapest first, and only the last costs anything:
//   1. TRUSTED OWNER: the presented token is byte-identical to the token the
//      seat itself was bound with after a successful auth-service check, and
//      its (signed) exp has not passed. No request, no budget.
//   2. POSITIVE CACHE: validateToken's 5-minute cache. No request, no budget.
//   3. FRESH / ROTATED TOKEN: one outbound /auth/v1/user call. Admission is
//      decided and the quota RESERVED synchronously, before the request is
//      dispatched, so N concurrent joins cannot all pass a check that is only
//      updated when responses return. Dispatches are counted whatever happens
//      afterwards (socket closed, room destroyed, late or failed response).
// Limits (env-overridable for tests): per socket 1 in flight; per room
// RA_ROOM_INFLIGHT in flight and RA_ROOM_MAX dispatches per window; global
// RA_GLOBAL_INFLIGHT in flight and RA_GLOBAL_MAX per window; each request has
// a hard timeout. Identical tokens in flight share ONE request (single-flight).
// Room-local counters live on the room object, so they die with the room and
// can never leak onto a reused room code. Nothing here is keyed by a raw token
// except the bounded in-flight map, which is emptied when each request settles.
// Exhaustion only refuses step 3 (error code "recovery-busy"); steps 1-2 and
// the plain seat-token rejoin are never affected. A fresh token under global
// exhaustion is refused until the window rolls: unavoidable without verifying
// the JWT locally (the project signs HS256 with a secret this server does not
// hold, and local verification would also ignore revocation).
const envInt = (k, d, lo) => Math.max(lo, parseInt(process.env[k] || "", 10) || d);
const RA_ROOM_INFLIGHT = envInt("KHASRANA_RA_ROOM_INFLIGHT", 2, 1);
const RA_GLOBAL_INFLIGHT = envInt("KHASRANA_RA_GLOBAL_INFLIGHT", 16, 1);
const RA_ROOM_MAX = envInt("KHASRANA_RA_ROOM_MAX", 12, 1);
const RA_GLOBAL_MAX = envInt("KHASRANA_RA_GLOBAL_MAX", 240, 1);
const RA_WINDOW_MS = envInt("KHASRANA_RA_WINDOW_MS", 60000, 250);
const RA_TIMEOUT_MS = envInt("KHASRANA_RA_TIMEOUT_MS", 4000, 50);
const raGlobal = { windowStart: 0, dispatched: 0, inflight: 0, maxInflight: 0, totalDispatched: 0 };
const raFlights = new Map(); // token -> { promise, startedAt }
function raRoomState(room) {
  return room.recoveryAuth || (room.recoveryAuth = { windowStart: 0, dispatched: 0, inflight: 0 });
}
// Synchronous admission: returns null when admitted (quota already reserved),
// otherwise the refusal reason.
function recoveryAdmit(room, now) {
  const r = raRoomState(room);
  if (now - r.windowStart >= RA_WINDOW_MS) { r.windowStart = now; r.dispatched = 0; }
  if (now - raGlobal.windowStart >= RA_WINDOW_MS) { raGlobal.windowStart = now; raGlobal.dispatched = 0; }
  if (r.inflight >= RA_ROOM_INFLIGHT || r.dispatched >= RA_ROOM_MAX) return "room";
  if (raGlobal.inflight >= RA_GLOBAL_INFLIGHT || raGlobal.dispatched >= RA_GLOBAL_MAX) return "global";
  r.inflight++; r.dispatched++;
  raGlobal.inflight++; raGlobal.dispatched++; raGlobal.totalDispatched++;
  if (raGlobal.inflight > raGlobal.maxInflight) raGlobal.maxInflight = raGlobal.inflight;
  return null;
}
function recoveryRelease(room) {
  const r = room.recoveryAuth;
  if (r && r.inflight > 0) r.inflight--;
  if (raGlobal.inflight > 0) raGlobal.inflight--;
}
// -> { flight } (shared or new) or { refused: "room" | "global" }
function recoveryValidate(room, token, now) {
  const shared = raFlights.get(token);
  if (shared) return { flight: shared.promise, shared: true };
  const why = recoveryAdmit(room, now);
  if (why) return { refused: why };
  const promise = validateTokenDetailed(token, RA_TIMEOUT_MS).catch(() => ({ uid: null, status: "unavailable" })).finally(() => {
    recoveryRelease(room);
    raFlights.delete(token);
  });
  raFlights.set(token, { promise, startedAt: now });
  return { flight: promise, shared: false };
}
function jwtNotExpired(token, now) {
  try {
    const p = String(token).split(".");
    if (p.length !== 3) return false;
    const c = JSON.parse(Buffer.from(p[1], "base64url").toString("utf8"));
    return typeof c.exp === "number" && c.exp * 1000 > now;
  } catch { return false; }
}
function sameToken(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// Seat index when `token` is the very token this reserved seat was bound with.
function trustedOwnerSeat(room, token, now, graceMs) {
  for (let i = 0; i < room.seats.length; i++) {
    const s = room.seats[i];
    if (!s || !s.verifiedAuth || !s.userId || s.verifiedAuth.uid !== s.userId) continue;
    if (!sameToken(s.verifiedAuth.token, token)) continue;
    if (!jwtNotExpired(token, now)) return -1;
    return reservedSeatForAccount(room, s.userId, now, graceMs) === i ? i : -1;
  }
  return -1;
}
function reservedSeatForAccount(room, uid, now, graceMs) {
  if (!uid || !room || !['playing','roundOver','matchOver'].includes(room.phase)) return -1;
  const matches = room.seats.map((s,i) => s && s.userId === uid ? i : -1).filter(i => i >= 0);
  if (matches.length !== 1) return -1;
  const idx = matches[0], s = room.seats[idx];
  return !s.bot && !s.departed && !s.connected && !s.ws && s.token && typeof s.dcAt === 'number' && now >= s.dcAt && now - s.dcAt < graceMs ? idx : -1;
}

function recordFinishedMatch(room, totals) {
  const plan = recordingPlan(room, totals);
  // V157: freeze the recording decision before async persistence and broadcast.
  if (room.summary) room.summary.recording = recordingOutcome(room, totals, plan);
  for (let i = 0; i < room.seats.length; i++) {
    recordMatchForSeat(room, i, totals, plan.winnerSeat, room.matchKey, plan.perSeat[i]);
  }
  // ECONOMY V1 (staging): free-match coin/XP settlement, server-internal
  // only, idempotent on room.matchKey, outbox-retried. Never throws.
  try { economyGlue.settleFreeMatch(room, totals, plan); } catch (e) { console.warn("[econ] settle hook failed", e.message); }
  try { tourneyGlue.onMatchEnd(room, totals, plan); } catch (e) { console.warn("[tny] hook failed", e.message); }
  try { if (room.mm) matchmaker.onMatchEnd(room, recordingOutcome(room, totals, plan).results).catch((e) => console.warn("[mm] rating hook failed", e && e.message)); } catch (e) { console.warn("[mm] rating hook failed", e.message); }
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
    if (room.phase === "roundOver") maybeAutoAdvance(room);   // F-AD: bots may have finished this round with every human already gone
    room.turnDeadline = null;
    if (res.roundOver.matchOver && !room.recorded) {
      room.recorded = true;
      // Server v19: ONE idempotency key for the whole finished match —
      // every seat's match row and ranked increment is keyed by it, and
      // clients see it in the state/summary to dedupe their local records.
      room.matchKey = room.matchKey || crypto.randomUUID();
      res.roundOver.matchKey = room.matchKey;
      // Server v27: recording goes through the departure plan — the
      // recorded winner is the finishers' winner, not the engine's
      // (the engine's winner still drives the broadcast/summary).
      recordFinishedMatch(room, res.roundOver.totals);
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
  // Server v27: back in time — the departure stamp is wiped with the
  // grace state, so a rejoined seat records as a plain finisher.
  seat.departedProgress = null;
}

function markDisconnected(room, seatIdx) {
  const s = room.seats[seatIdx];
  if (!s) return;
  s.connected = false;
  s.ws = null;
  if (!s.name || s.bot) return;
  // Server v27: stamp how far the match had gone the FIRST time this
  // seat became unmanned — an explicit leave and a dropped socket both
  // land here, and the cause does not matter to the ruling. The stamp
  // is first-wins for the whole absence; a rejoin clears it
  // (clearGrace), so a later absence measures its own moment.
  if (s.departedProgress == null && room.state) s.departedProgress = matchProgress(room);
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
      // Server v27: the grace ran out mid-match — the seat is DEPARTED
      // for recording purposes. If it became unmanned before this match
      // existed (a lobby drop whose match started while the player was
      // away, and startMatch did not already stamp it), the progress
      // stamp falls due now, from the board as it stands.
      if (s.departedProgress == null && room.state) s.departedProgress = matchProgress(room);
      s.departed = true;
      s.bot = true;
      // F-AD: this conversion may have made the room all-bot while it waits
      // at roundOver — the auto-advance check belongs here too (its guards
      // re-verify phase, grace and connectedness before acting).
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
      maybeAutoAdvance(room);   // F-AD (no-op unless the room is all-bot at roundOver)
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
  const scheduledRound = room.state.round;
  room.botTimer = setTimeout(() => {
    room.botTimer = null;
    try {
      if (room.phase !== "playing" || !room.state) return;
      if (!rooms.has(room.code)) return;
      // V158: a timer scheduled for an earlier round/epoch never plays into a later one — it re-arms for the
      // round that is actually current instead.
      if (room.state.round !== scheduledRound) { maybeBotTurn(room); return; }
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
    // used to advertise exactly how many rooms exist to probe. Server v20
    // adds the trusted-records state (STEP 5): "records:ok" normally, or
    // the DEGRADED marker while record_match is known to be missing.
    // Server v21 appends the durable pending-queue depth ("pending:N").
    // (Server v22 changes queue internals only; the format is unchanged.)
    res.end("Khasrana server OK v" + SERVER_VERSION + (TRUSTED_RECORDS
      ? (recordsDegraded ? " records:DEGRADED (STEP 5 migration missing)" : " records:ok") + " pending:" + pendingRecords.size
      : "") + " economy:" + economyGlue.health());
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
  // Exact match only (KH-126-03): a startsWith prefix test also admitted
  // look-alike hosts such as https://ekaa2010.github.io.evil.example.
  if (origin === "https://ekaa2010.github.io") return cb(true);
  // The game's own domain (live 2026-12-03): web players on khasrana.com
  // were refused with 403 until these two lines shipped (server v23).
  if (origin === "https://khasrana.com" || origin === "https://www.khasrana.com") return cb(true);
  try {
    const u = new URL(origin);
    // Canonical-form check: the header must be exactly the parsed origin
    // (scheme://host[:port]) — no smuggled suffixes, paths or userinfo.
    if (u.origin === origin && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1")) return cb(true);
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
  if (room.autoAdvanceTimer) { clearTimeout(room.autoAdvanceTimer); room.autoAdvanceTimer = null; }
  room.seats.forEach((s) => { if (s) clearGrace(s); });
  rooms.delete(room.code);
}
// The periodic pass that reaps idle rooms lives in the unified lifecycle
// sweep (KH-11) below, alongside the token-cache and join-throttle reaps.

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

// ---- Unified lifecycle sweep (KH-11) ----
// ONE periodic pass reaps every structure that could otherwise grow for
// the life of the process:
//   - rooms idle past ROOM_IDLE_MS, whatever their phase — finished
//     matches (phase matchOver) and abandoned lobbies included, since
//     every room tracks lastActivity the same way;
//   - expired auth-token cache entries, plus the hard cap (oldest first);
//   - failed-join throttle entries whose timestamps have all aged out —
//     the timestamps were filtered on write, but the per-IP map entry
//     itself used to live forever.
// Disconnected seats are reaped by their own grace timers (expireGrace
// frees lobby seats / converts match seats to bots), and scheduleCleanup
// routes through destroyRoom so a room's timers die with the room.
// A debug line reports what each pass reaped (silent when it reaped
// nothing). sweepLifecycle is exported as sweepNow for the test suites.
function sweepLifecycle() {
  const now = Date.now();
  let roomsReaped = 0, tokensReaped = 0, joinIpsReaped = 0;
  rooms.forEach((room) => {
    if (now - (room.lastActivity || room.createdAt || 0) > ROOM_IDLE_MS) { destroyRoom(room); roomsReaped++; }
  });
  for (const [tok, hit] of tokenCache) {
    if (!hit || hit.exp <= now) { tokenCache.delete(tok); tokensReaped++; }
  }
  while (tokenCache.size > TOKEN_CACHE_CAP) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    tokenCache.delete(oldest);
    tokensReaped++;
  }
  for (const [tk, f] of raFlights) { if (now - f.startedAt > RA_TIMEOUT_MS * 3) raFlights.delete(tk); }
  for (const [ip, arr] of joinFailures) {
    const fresh = arr.filter((t) => now - t < 60 * 1000);
    if (!fresh.length) { joinFailures.delete(ip); joinIpsReaped++; }
    else if (fresh.length !== arr.length) joinFailures.set(ip, fresh);
  }
  if (roomsReaped || tokensReaped || joinIpsReaped) {
    console.log("[sweep] reaped " + roomsReaped + " room(s), " + tokensReaped + " token-cache entry(ies), " + joinIpsReaped + " join-throttle entry(ies)"
      + " — rooms=" + rooms.size + " tokens=" + tokenCache.size + " joinIps=" + joinFailures.size);
  }
  return { roomsReaped, tokensReaped, joinIpsReaped };
}
setInterval(sweepLifecycle, 60 * 1000).unref?.();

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
  // Per-connection message-rate ceiling (SD-09): every frame counts,
  // valid or not — the per-seat chat/emote/fx throttles never bounded a
  // raw play/list/create flood. Legit play is a handful of messages a
  // second at most; past the ceiling the socket is simply terminated.
  let msgWindowStart = Date.now();
  let msgCount = 0;

  // Completes a verified recovery: rotate the seat credential, bind the socket.
  function finishRecovery(sock, room, idx, tokenIn) {
    const s = room.seats[idx];
    s.token = newToken(); // invalidate the old lost seat credential
    s.authToken = tokenIn;
    s.verifiedAuth = { token: tokenIn, uid: s.userId };
    s.ws = sock;
    s.connected = true;
    clearGrace(s);
    myRoom = room;
    room.lastActivity = Date.now();
    send(sock, { t: "joined", code: room.code, seat: idx, token: s.token, size: room.size });
    if (room.phase === "playing" && room.state && !room.turnDeadline) syncTurn(room);
    broadcast(room);
  }
  ws.on("message", (raw) => {
    const nowMs = Date.now();
    if (nowMs - msgWindowStart >= MSG_RATE_WINDOW_MS) { msgWindowStart = nowMs; msgCount = 0; }
    msgCount++;
    if (msgCount > MSG_RATE_LIMIT) {
      console.warn("[guards] message-rate ceiling hit (" + MSG_RATE_LIMIT + "/" + MSG_RATE_WINDOW_MS + "ms) — terminating a socket from " + clientIp);
      try { ws.terminate(); } catch { }
      return;
    }
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== "object" || Array.isArray(m)) return;
    const err = (error, code) => send(ws, { t: "error", error, code: code || "err" });
    try {

    if (m.t === "econ") { economyGlue.handleEcon(ws, m, send, validateToken); return; }
    if (m.t === "tny") { tourneyGlue.handle(ws, m, send, validateToken); return; }
    if (m.t === "mm") {
      if (myRoom && rooms.get(myRoom.code) === myRoom && seatOf(myRoom, ws) >= 0) return err("انت موجود في غرفة بالفعل — اخرج منها الأول.", "already-in-room");
      matchmaker.handle(ws, m, clientIp); return;
    }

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

    // V155: a live socket has exactly one seat. Reject accidental
    // duplicate create/join and cross-room rejoin, without dropping the
    // player's existing match or changing its recovery/recording rules.
    const attachedSeat = myRoom && rooms.get(myRoom.code) === myRoom ? seatOf(myRoom, ws) : -1;
    if (attachedSeat >= 0 && (m.t === "create" || m.t === "join"))
      return err("انت موجود في غرفة بالفعل — اخرج منها الأول.", "already-in-room");

    if (m.t === "create") {
      // Global room cap (SD-09): the per-socket cap alone lets a crowd
      // of sockets mint rooms without bound and grow the rooms map (and
      // the sweep's work) forever.
      if (rooms.size >= MAX_ROOMS) return err("السيرفر مليان غرف دلوقتي — جرب كمان شوية.", "server-full");
      if (roomsCreated >= 3) return err("وصلت لحد إنشاء الغرف من الاتصال ده — اقفل وافتح من جديد لو محتاج غرفة تانية.", "too-many-rooms");
      roomsCreated++;
      const size = [2, 3, 4].includes(m.size) ? m.size : 2;
      const room = {
        code: newCode(), size, hostSeat: 0, phase: "lobby",
        listed: m.listed !== false, botDifficulty: "medium", botTimer: null, autoAdvanceTimer: null, theme: cleanTheme(m.theme),
        target: [50, 100, 150, 200].includes(m.target) ? m.target : 100,
        turnTime: cleanTurnTime(m.turnTime),
        turnTimer: null, turnDeadline: null, turnEpoch: 0,
        seats: Array.from({ length: size }, () => ({ name: null, token: null, memberId: null, ws: null, connected: false, bot: false, dcAt: null, graceTimer: null })),
        state: null, summary: null, matchKey: null, rematch: null, rematchTimer: null, lastEvent: null, createdAt: Date.now(), lastActivity: Date.now(),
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
      if (room.phase !== "lobby") {
        const STARTED = () => err("اللعبة في الغرفة دي بدأت خلاص.", "started");
        const tokenIn = m.authToken;
        if (typeof tokenIn !== "string" || !tokenIn || tokenIn.length > 2000) return STARTED();
        const t0 = Date.now();
        if (!hasReservableSeat(room, t0, GRACE_MS)) return STARTED();
        if (myRoom && seatOf(myRoom, ws) >= 0) return err("مش قادر أرجعك للغرفة دي.", "already-in-room");
        // Steps 1-2: identity already established locally; no request, no budget.
        const own = trustedOwnerSeat(room, tokenIn, t0, GRACE_MS);
        if (own >= 0) { finishRecovery(ws, room, own, tokenIn); return; }
        const cachedUid = cachedUserId(tokenIn);
        if (cachedUid) {
          const idx = reservedSeatForAccount(room, cachedUid, t0, GRACE_MS);
          if (idx < 0) return err("اللعبة في الغرفة دي بدأت خلاص أو مهلة الرجوع خلصت.", "started"); // ownership refusal
          finishRecovery(ws, room, idx, tokenIn); return;
        }
        // Step 3: fresh or rotated token — one bounded outbound check.
        if (ws.raPending) return err("استنى لحظة — بنتحقق من حسابك.", "recovery-busy");
        const started = recoveryValidate(room, tokenIn, t0);
        if (started.refused) return err("السيرفر مشغول دلوقتي — جرّب ترجع تاني بعد ثواني.", "recovery-busy");
        ws.raPending = true;
        started.flight.then((res) => {
          ws.raPending = false;
          if (ws.readyState !== 1) return; // abandoned: already counted at dispatch, result cached by the validator
          if (rooms.get(room.code) !== room) return err("الغرفة دي مش موجودة — اتأكد من الكود.", "no-room"); // destroyed / code reused
          if (myRoom && seatOf(myRoom, ws) >= 0) return err("مش قادر أرجعك للغرفة دي.", "already-in-room");
          if (res.status !== "ok") return err("مش قادر أتحقق من حسابك.", "auth-recovery-failed"); // authentication failure / unavailable
          const idx = reservedSeatForAccount(room, res.uid, Date.now(), GRACE_MS);
          if (idx < 0) return err("اللعبة في الغرفة دي بدأت خلاص أو مهلة الرجوع خلصت.", "started"); // authenticated, not the owner
          finishRecovery(ws, room, idx, tokenIn);
        });
        return;
      }
      const free = room.seats.findIndex((s) => !s.name);
      if (free < 0) return err("الغرفة دي كاملة.", "full");
      if (room.mm) { const why = matchmaker.admit(room, m); if (why) return err(why, "no-room"); }
      room.seats[free] = { name: cleanName(m.name), token: newToken(), memberId: newToken(), ws, connected: true, avatar: cleanAvatar(m.avatar), dcAt: null, graceTimer: null };
      attachAuth(room, free, m);
      myRoom = room;
      room.lastActivity = Date.now();
      send(ws, { t: "joined", code: room.code, seat: free, token: room.seats[free].token, size: room.size });
      broadcastLobby(room);
      if (room.mm) matchmaker.afterJoin(room);
      return;
    }

    if (m.t === "rejoin") {
      const room = rooms.get(String(m.code || "").toUpperCase().trim());
      if (!room) return err("الغرفة دي مش موجودة.", "no-room");
      const idx = room.seats.findIndex((s) => s.token && s.token === m.token);
      if (idx < 0) return err("مش لاقي مقعدك في الغرفة دي — ممكن تكون مهلة الرجوع خلصت والمقعد بقى كمبيوتر.", "no-seat");
      if (attachedSeat >= 0 && (myRoom !== room || attachedSeat !== idx))
        return err("انت موجود في غرفة بالفعل — اخرج منها الأول.", "already-in-room");
      if (room.seats[idx].ws && room.seats[idx].ws !== ws) { try { room.seats[idx].ws.close(); } catch { } }
      room.seats[idx].ws = ws;
      room.seats[idx].connected = true;
      clearGrace(room.seats[idx]); // back in time: the seat is the human's again
      myRoom = room;
      room.lastActivity = Date.now();
      send(ws, { t: "joined", code: room.code, seat: idx, token: room.seats[idx].token, size: room.size });
      // V155: arm the returning player's clock BEFORE publishing state;
      // preserve an already-running deadline (including another seat's).
      if (room.phase === "playing" && room.state && !room.turnDeadline) syncTurn(room);
      if (room.phase === "lobby") broadcastLobby(room); else broadcast(room);
      return;
    }

    if (!myRoom) return err("لازم تدخل غرفة الأول.", "no-room-yet");
    if (rooms.get(myRoom.code) !== myRoom) {
      myRoom = null;
      return err("الغرفة دي مش موجودة.", "no-room");
    }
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
      // KH NEXT: paid staging FX fail closed; never broadcast on debit failure.
      if (economyGlue.available()) {
        const s=room.seats[seat], target=room.seats[to], key=room.matchKey;
        if(room.phase!=="playing"||!key||!s?.userId||s.bot||!target?.name||typeof m.event!=="string")
          return send(ws,{t:"fx-denied",fx:m.fx,event:typeof m.event==="string"?m.event.slice(0,64):null});
        const member=s.memberId, recipient=target.memberId;
        economyGlue.consumeFx(s.userId,m.fx,m.event,key,m.fxCatalogVersion).then(okSend=>{
          const cur=room.seats[seat], dest=room.seats[to];
          if(okSend&&rooms.get(room.code)===room&&room.matchKey===key&&room.phase==="playing"&&cur?.memberId===member&&cur?.ws===ws&&cur.connected&&dest?.memberId===recipient&&(dest.bot||dest.connected)){
            broadcastAll(room,{t:"fx",fx:m.fx,from:seat,to,event:m.event});
            void economyGlue.finishFx(s.userId,m.fx,m.event,key,true);
          }else{
            // Staging only: if debit succeeded and room changed, reconcile
            // the receipt before production; no unsafe replay or fail-open.
            if(okSend) void economyGlue.finishFx(s.userId,m.fx,m.event,key,false);
            send(ws,{t:"fx-denied",fx:m.fx,event:typeof m.event==="string"?m.event.slice(0,64):null});
          }
        }).catch(()=>send(ws,{t:"fx-denied",fx:m.fx,event:typeof m.event==="string"?m.event.slice(0,64):null}));
      } else {
        if(TRUSTED_RECORDS||process.env.KHASRANA_PAID_FX_REQUIRED==='1'||m.fx.startsWith("classic_"))return send(ws,{t:"fx-denied",fx:m.fx,event:typeof m.event==="string"?m.event.slice(0,64):null});
        broadcastAll(room,{t:"fx",fx:m.fx,from:seat,to});
      }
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
      // Readiness gate (server v21): while record_match is missing the
      // match's results could not be recorded — refuse the START (the
      // room stays in the lobby and can start the moment the gate
      // lifts) instead of playing an unrecorded ranked match.
      if (matchStartBlocked()) {
        console.log("[records] match start refused in room " + room.code + " — records degraded (STEP 5 missing)");
        return err(RECORDS_GATE_MESSAGE, "records-down");
      }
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
          const tokenSentP = s.authToken;
          validateToken(tokenSentP).then((uid) => {
            if (!uid) { console.warn("[auth] token validation failed on play — seat stays unbound (room " + room.code + " seat " + seat + ")"); return; }
            const cur = room.seats[seat];
            if (cur && cur.memberId === mid) { cur.userId = uid; cur.verifiedAuth = { token: tokenSentP, uid }; }
          });
        }
      }
      const res = applyPlay(room, seat, m.cardId, Array.isArray(m.picks) ? m.picks : null);
      if (!res.ok) return err(res.error, res.code);
      return;
    }

    if (m.t === "nextRound") {
      advanceRound(room, seat, ws, m.round);
      return;
    }

    if (m.t === "newMatch") {
      if (room.phase !== "matchOver") return;
      // Server v25: a rematch needs EVERY connected human player's
      // consent (rashed's call, 2026-12-03). The first press is an ASK;
      // the match starts only when all needed seats have accepted. A
      // press from another seat while an ask is pending counts as that
      // seat's accept — older clients have no accept button, so their
      // press IS their consent.
      if (room.rematch) {
        if (room.rematch.by === seat) return; // the asker pressing again changes nothing
        if (rematchAnswer(room, seat, true) === "started") clearRematchTimer(room);
        else broadcast(room);
        return;
      }
      // Readiness gate (server v21): same rule as the lobby start — a
      // rematch is a new match, and its results must be recordable.
      if (matchStartBlocked()) {
        console.log("[records] rematch refused in room " + room.code + " — records degraded (STEP 5 missing)");
        return err(RECORDS_GATE_MESSAGE, "records-down");
      }
      if (rematchAsk(room, seat) === "pending") { armRematchTimer(room); broadcast(room); }
      // "started": startMatch already broadcast the new match state.
      return;
    }

    if (m.t === "rematchAnswer") {
      if (room.phase !== "matchOver" || !room.rematch) return;
      const out = rematchAnswer(room, seat, !!m.ok);
      if (out === "declined") {
        clearRematchTimer(room);
        const dname = room.seats[seat] ? room.seats[seat].name : null;
        room.seats.forEach((s) => { if (s.ws) send(s.ws, { t: "rematchDeclined", by: seat, name: dname }); });
        broadcast(room);
      } else if (out === "started") {
        clearRematchTimer(room);
      } else if (out === "pending") {
        broadcast(room);
      }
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
    try { if (matchmaker) matchmaker.onClose(ws); } catch { }
    try {
      if (!myRoom || rooms.get(myRoom.code) !== myRoom) return;
      const seat = seatOf(myRoom, ws);
      if (seat >= 0) {
        // Seat recovery: the seat is NOT lost — it is reserved for the
        // grace period, auto-played meanwhile, and a token rejoin
        // restores it. (A stale socket closing after a rejoin finds
        // seatOf() === -1 above, so it can never clobber the new socket.)
        markDisconnected(myRoom, seat);
        // Server v25: a disconnect can complete a pending rematch's
        // consent set (the departed seat no longer votes).
        if (myRoom.rematch) rematchMaybeStart(myRoom);
        if (myRoom.phase === "lobby") broadcastLobby(myRoom); else broadcast(myRoom);
        maybeBotTurn(myRoom); // if it is the away seat's turn, keep the match moving
        scheduleCleanup(myRoom);
      }
    } catch (e) {
      console.error("close handler error:", e);
    }
  });
});

// V158: the ONE place a finished round turns into the next one. A request is honoured only when the room is
// really waiting at roundOver (and, when a newer client names the round it is looking at, only for THAT round),
// so a duplicate click, a stale socket or a late frame can never skip a round's score or start two rounds.
// A request that is not honoured is answered with the authoritative state for that socket only, so a client
// whose view is behind (reconnect, lost frame) resynchronises instead of waiting forever. Legacy clients send
// no `round`; for them the phase check alone applies, exactly as before.
function advanceRound(room, seat, ws, expectRound) {
  if (!room || !room.state || seatOf(room, ws) !== seat || !room.seats[seat] || !room.seats[seat].name) return false;
  const stale = room.phase !== "roundOver" ||
    (Number.isInteger(expectRound) && expectRound !== room.state.round);
  if (stale) {
    send(ws, publicState(room, seat));   // resync only the asker; nothing else changes
    return false;
  }
  transitionToNextRound(room);
  return true;
}

// The transition itself, shared by advanceRound (a client's request) and by
// the F-AD auto-advance below (the server taking the same step when no human
// is left to ask). One implementation, so the two paths can never diverge.
function transitionToNextRound(room) {
  room.summary = null;
  room.lastEvent = null;
  if (room.botTimer) { clearTimeout(room.botTimer); room.botTimer = null; }   // nothing scheduled for the old round may act on the new one
  engine.startRound(room.state);
  room.phase = "playing";
  syncTurn(room);
  broadcast(room);
}

// ---- F-AD (V158): all humans departed, match not finished ----
// A round advances only when someone asks (advanceRound above). When every
// human has left for good, nobody can ask: bots finish the round and the
// room used to wait at roundOver until the idle sweep destroyed it — and a
// departed seat's >=75% forced loss was never recorded, because a match
// that never completes records nothing. So: once EVERY seat is permanently
// computer-controlled — a seat still inside its reclaim grace does NOT
// count (it is not departed yet, its token still works, and the full
// GRACE_MS is always honoured first) — and no human is connected, the
// server takes the same transition a client would, until the match ends
// naturally. Recording is untouched: the existing applyPlay matchOver path
// and the v27 departure plan decide every seat (skip below 75%, exactly
// one forced loss at/above it, finishers normally). No rematch is ever
// started from here (this acts at roundOver only, never at matchOver).
const AUTO_ADVANCE_MS = (() => {
  const v = parseInt(process.env.KHASRANA_AUTO_ADVANCE_MS || "", 10);
  return Number.isInteger(v) && v >= 0 ? v : 1500;
})();
function roomAllBots(room) {
  return room.seats.every((s) => !s || !s.name || s.bot);
}
function maybeAutoAdvance(room) {
  if (!room || room.phase !== "roundOver" || room.autoAdvanceTimer) return;
  if (!roomAllBots(room)) return;   // a seat is still reserved inside its grace
  if (room.seats.some((s) => s && s.name && !s.bot && s.connected)) return; // a human is here to ask
  room.autoAdvanceTimer = setTimeout(() => {
    room.autoAdvanceTimer = null;
    if (rooms.get(room.code) !== room) return;          // room destroyed meanwhile
    if (room.phase !== "roundOver") return;             // state already moved on
    if (!roomAllBots(room)) return;                     // a seat was reclaimed meanwhile
    if (room.seats.some((s) => s && s.name && !s.bot && s.connected)) return;
    transitionToNextRound(room);
  }, AUTO_ADVANCE_MS);
  room.autoAdvanceTimer.unref?.();
}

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
    if (room.rematch) rematchMaybeStart(room); // v25: departure can complete a pending rematch
    fixHostAfterDeparture(room, seat);
    broadcast(room);
    maybeBotTurn(room);
    scheduleCleanup(room);
  }
}

function scheduleCleanup(room) {
  setTimeout(() => {
    if (rooms.get(room.code) !== room) return; // already gone (or the code was reused)
    if (room.seats.every((s) => s.bot || !s.connected)) destroyRoom(room);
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
function initMatchmaker() {
  if (matchmaker) return matchmaker;
  matchmaker = require("./matchmaking").createMatchmaker({
    rooms, newCode, newToken, cleanName, cleanAvatar, cleanTurnTime, cleanTheme, validateToken, send,
    sbUrl: SB_URL, serviceKey: SB_SERVICE_KEY, startMatch, matchStartBlocked,
  });
  return matchmaker;
}
initMatchmaker();
module.exports = {
  recordMatchForSeat, publicState, SERVER_VERSION,
  // V157 review: test hooks for the frozen recording outcome.
  recordFinishedMatch, recordingPlan, recordingOutcome, reservedSeatForAccount, hasReservableSeat,
  httpServer: server, destroyRoom, GRACE_MS,
  recoveryAdmit, recoveryRelease, recoveryValidate, trustedOwnerSeat, validateTokenDetailed, cachedUserId, raGlobal, raFlights,
  // Server v25 test hooks: the rematch-consent state machine.
  rematchAsk, rematchAnswer, rematchNeeded, rematchMaybeStart,
  // Server v20 test/observability hooks: the records state for /health
  // assertions, the pending-queue depth, one manual lifecycle-sweep
  // pass, and the live maps the sweep maintains.
  recordsDegraded: () => recordsDegraded,
  pendingRecordsCount: () => pendingRecords.size,
  sweepNow: sweepLifecycle,
  _internals: { rooms, tokenCache, joinFailures, pendingRecords },
  // Server v21 test hooks: the boot probe and the mirror recovery (so a
  // suite can re-run them on demand), the readiness-gate predicate and
  // its refusal message, and the durable-queue paths. (Server v22 keeps
  // the same surface; queue entries additionally carry a `mirrored`
  // flag, visible via _internals.pendingRecords.)
  probeRecordMatch, recoverPendingRecords, matchStartBlocked, RECORDS_GATE_MESSAGE,
  OUTBOX_PATH, DEADLETTER_PATH,
  // Server v27 test hooks: the departure recording rule — the progress
  // measure, the per-seat recording plan, the match-end recording entry
  // point, and the seat lifecycle functions that stamp/clear/convert a
  // departure (disconnect, grace expiry, rejoin).
  matchProgress, recordingPlan, recordFinishedMatch, DEPARTURE_LOSS_THRESHOLD,
  markDisconnected, expireGrace, clearGrace, startMatch,
  // V157 closure: test-only hooks (module exports; not reachable over the network)
  // used by test-v157-lifecycle.js to drive legal plays deterministically.
  applyPlay, fallbackCardId,
};
