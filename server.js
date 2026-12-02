"use strict";
// خسرانة KHASRANA — online server: private rooms by code, WebSocket.
// The server is the referee: it deals, validates every play with the same
// engine as the local game, and never sends a player anyone else's cards.
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const engine = require("./engine");
const bot = require("./bot");
const BOT_LEVELS = ["easy", "medium", "hard", "pro"];
const THEME_ID = /^[tc]([1-9]|10)$/;
function cleanTheme(t) {
  if (!t || typeof t !== "object") return null;
  if (!THEME_ID.test(String(t.table || "")) || !THEME_ID.test(String(t.cards || ""))) return null;
  return { table: String(t.table), cards: String(t.cards) };
}

const PORT = process.env.PORT || 8080;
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
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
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
const FX = ["dragon", "wave", "tomato", "bomb", "chickenfly", "freeze", "punch", "hearts"];
const AVATARS = ["moalem", "basha", "omda", "zarif", "cap", "set", "ostaz", "negm", "princess", "hanem"];
function cleanAvatar(a) { return AVATARS.includes(a) ? a : null; }

// ---- Accounts (Supabase): validate player tokens, record match results ----
// No service key anywhere: tokens are validated against the Auth API and match
// rows are inserted with each player's own token (RLS allows insert-own only).
const SB_URL = "https://ooyloaobatemfguiwyew.supabase.co";
const SB_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9veWxvYW9iYXRlbWZndWl3eWV3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU5NDUzOTUsImV4cCI6MjExMTUyMTM5NX0.DUjRx-IZKMy2FxA8z6lkFIRvlC7dAGkY2sNJudBrTUQ";
const tokenCache = new Map();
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
    validateToken(s.authToken).then((uid) => {
      if (!uid || !room.seats[idx]) return;
      room.seats[idx].userId = uid;
      if (room.phase === "lobby") broadcastLobby(room); else if (room.state) broadcast(room);
    });
  }
}
async function recordMatchForSeat(room, seatIdx, totals, winnerSeat) {
  try {
    const s = room.seats[seatIdx];
    if (!s || !s.userId || !s.authToken) return;
  const players = totals.map((score, i) => ({
    name: room.seats[i] ? room.seats[i].name : "لاعب",
    score,
    avatar: room.seats[i] ? room.seats[i].avatar || null : null,
  }));
  const body = {
    user_id: s.userId, players, my_score: totals[seatIdx],
    winner_name: room.seats[winnerSeat] ? room.seats[winnerSeat].name : null,
    result: seatIdx === winnerSeat ? "win" : "loss", mode: "online",
  };
  try {
    await fetch(SB_URL + "/rest/v1/matches", {
      method: "POST",
      headers: { apikey: SB_ANON, Authorization: "Bearer " + s.authToken, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) { /* best effort: a lost history row never breaks a game */ }
  } catch (e) { /* best effort: history recording must never break a game */ }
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
  if (res.roundOver) {
    room.summary = res.roundOver;
    room.phase = res.roundOver.matchOver ? "matchOver" : "roundOver";
    room.turnDeadline = null;
    if (res.roundOver.matchOver && !room.recorded) {
      room.recorded = true;
      for (let i = 0; i < room.seats.length; i++) recordMatchForSeat(room, i, res.roundOver.totals, res.roundOver.winner);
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

function expireGrace(room, seatIdx) {
  try {
    if (!rooms.has(room.code)) return;
    const s = room.seats[seatIdx];
    if (!s || !s.name || s.bot || s.connected) return; // rejoined in time
    s.dcAt = null;
    if (room.phase === "lobby") {
      room.seats[seatIdx] = { name: null, token: null, ws: null, connected: false, bot: false, dcAt: null, graceTimer: null };
      if (room.seats.every((x) => !x.name)) { rooms.delete(room.code); return; }
      if (room.hostSeat === seatIdx) room.hostSeat = room.seats.findIndex((x) => x.name);
      broadcastLobby(room);
    } else {
      s.bot = true;
      s.token = null; // the seat is a bot now: the old token no longer rejoins
      s.connected = true; // bot seats report connected, like start-filled bots
      s.ws = null;
      broadcast(room);
      syncTurn(room);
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
    res.end("Khasrana server OK — rooms: " + rooms.size);
  } else { res.writeHead(404); res.end(); }
});
const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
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
      const size = [2, 3, 4].includes(m.size) ? m.size : 2;
      const room = {
        code: newCode(), size, hostSeat: 0, phase: "lobby",
        listed: m.listed !== false, botDifficulty: "medium", botTimer: null, theme: cleanTheme(m.theme),
        target: [50, 100, 150, 200].includes(m.target) ? m.target : 100,
        turnTime: cleanTurnTime(m.turnTime),
        turnTimer: null, turnDeadline: null, turnEpoch: 0,
        seats: Array.from({ length: size }, () => ({ name: null, token: null, ws: null, connected: false, bot: false, dcAt: null, graceTimer: null })),
        state: null, summary: null, lastEvent: null, createdAt: Date.now(),
      };
      room.seats[0] = { name: cleanName(m.name), token: newToken(), ws, connected: true, avatar: cleanAvatar(m.avatar), dcAt: null, graceTimer: null };
      attachAuth(room, 0, m);
      rooms.set(room.code, room);
      myRoom = room;
      send(ws, { t: "joined", code: room.code, seat: 0, token: room.seats[0].token, size });
      broadcastLobby(room);
      return;
    }

    if (m.t === "join") {
      const room = rooms.get(String(m.code || "").toUpperCase().trim());
      if (!room) return err("الغرفة دي مش موجودة — اتأكد من الكود.", "no-room");
      if (room.phase !== "lobby") return err("اللعبة في الغرفة دي بدأت خلاص.", "started");
      const free = room.seats.findIndex((s) => !s.name);
      if (free < 0) return err("الغرفة دي كاملة.", "full");
      room.seats[free] = { name: cleanName(m.name), token: newToken(), ws, connected: true, avatar: cleanAvatar(m.avatar), dcAt: null, graceTimer: null };
      attachAuth(room, free, m);
      myRoom = room;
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

    if (m.t === "chat") {
      const text = String(m.text || "").trim().slice(0, 200);
      if (!text) return;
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
      // WebRTC voice signaling: forward the opaque payload to one roommate.
      const to = m.to;
      if (!Number.isInteger(to) || to === seat || to < 0 || to >= room.size) return;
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
        // Keep the seat's token fresh so the end-of-match history write succeeds.
        room.seats[seat].authToken = String(m.authToken).slice(0, 2000);
        if (!room.seats[seat].userId) validateToken(room.seats[seat].authToken).then((uid) => { if (uid && room.seats[seat]) room.seats[seat].userId = uid; });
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
    room.seats[seat] = { name: null, token: null, ws: null, connected: false, bot: false, dcAt: null, graceTimer: null };
    if (room.seats.every((s) => !s.name)) { rooms.delete(room.code); return; }
    if (room.hostSeat === seat) room.hostSeat = room.seats.findIndex((s) => s.name);
    broadcastLobby(room);
  } else {
    // Leaving mid-match keeps the seat reserved for the grace period,
    // exactly like a dropped socket: the token can still bring them back.
    markDisconnected(room, seat);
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

server.listen(PORT, () => console.log("Khasrana server listening on :" + PORT));
