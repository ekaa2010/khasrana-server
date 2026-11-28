"use strict";
// خسرانة KHASRANA — online server: private rooms by code, WebSocket.
// The server is the referee: it deals, validates every play with the same
// engine as the local game, and never sends a player anyone else's cards.
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const engine = require("./engine");

const PORT = process.env.PORT || 8080;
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

function publicState(room, viewerSeat) {
  const S = room.state;
  const base = {
    t: "state", phase: room.phase, code: room.code, size: room.size,
    yourSeat: viewerSeat, host: room.hostSeat,
    seats: room.seats.map((s) => ({ name: s.name, connected: s.connected })),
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
function broadcastLobby(room) {
  room.seats.forEach((s) => {
    if (s.ws) send(s.ws, {
      t: "lobby", code: room.code, size: room.size, host: room.hostSeat,
      seats: room.seats.map((x) => ({ name: x.name, connected: x.connected })),
      canStart: room.seats.every((x) => x.name) && room.hostSeat !== -1,
    });
  });
}

function seatOf(room, ws) { return room.seats.findIndex((s) => s.ws === ws); }

function startMatch(room) {
  room.state = engine.newMatch(room.seats.map((s) => s.name));
  room.summary = null;
  room.lastEvent = null;
  engine.startRound(room.state);
  room.phase = "playing";
  broadcast(room);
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
    const err = (error, code) => send(ws, { t: "error", error, code: code || "err" });

    if (m.t === "create") {
      const size = [2, 3, 4].includes(m.size) ? m.size : 2;
      const room = {
        code: newCode(), size, hostSeat: 0, phase: "lobby",
        seats: Array.from({ length: size }, () => ({ name: null, token: null, ws: null, connected: false })),
        state: null, summary: null, lastEvent: null, createdAt: Date.now(),
      };
      room.seats[0] = { name: cleanName(m.name), token: newToken(), ws, connected: true };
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
      room.seats[free] = { name: cleanName(m.name), token: newToken(), ws, connected: true };
      myRoom = room;
      send(ws, { t: "joined", code: room.code, seat: free, token: room.seats[free].token, size: room.size });
      broadcastLobby(room);
      return;
    }

    if (m.t === "rejoin") {
      const room = rooms.get(String(m.code || "").toUpperCase().trim());
      if (!room) return err("الغرفة دي مش موجودة.", "no-room");
      const idx = room.seats.findIndex((s) => s.token && s.token === m.token);
      if (idx < 0) return err("مش لاقي مقعدك في الغرفة دي.", "no-seat");
      if (room.seats[idx].ws && room.seats[idx].ws !== ws) { try { room.seats[idx].ws.close(); } catch { } }
      room.seats[idx].ws = ws;
      room.seats[idx].connected = true;
      myRoom = room;
      send(ws, { t: "joined", code: room.code, seat: idx, token: room.seats[idx].token, size: room.size });
      if (room.phase === "lobby") broadcastLobby(room); else broadcast(room);
      return;
    }

    if (!myRoom) return err("لازم تدخل غرفة الأول.", "no-room-yet");
    const room = myRoom;
    const seat = seatOf(room, ws);
    if (seat < 0) return err("مش لاقي مقعدك.", "no-seat");

    if (m.t === "start") {
      if (room.phase !== "lobby") return;
      if (seat !== room.hostSeat) return err("صاحب الغرفة بس هو اللي يقدر يبدأ.", "not-host");
      if (!room.seats.every((s) => s.name)) return err("لسه في كراسي فاضية — استنى لما الغرفة تكمل.", "not-full");
      startMatch(room);
      return;
    }

    if (m.t === "play") {
      if (room.phase !== "playing" || !room.state) return;
      if (room.state.turn !== seat) return err("مش دورك.", "not-turn");
      const res = engine.resolvePlay(room.state, seat, m.cardId, Array.isArray(m.picks) ? m.picks : null);
      if (!res.ok) return err(res.error, res.code);
      room.lastEvent = res.event;
      if (res.roundOver) {
        room.summary = res.roundOver;
        room.phase = res.roundOver.matchOver ? "matchOver" : "roundOver";
      }
      broadcast(room);
      return;
    }

    if (m.t === "nextRound") {
      if (room.phase !== "roundOver" || !room.state) return;
      room.summary = null;
      room.lastEvent = null;
      engine.startRound(room.state);
      room.phase = "playing";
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
  });

  ws.on("close", () => {
    if (!myRoom) return;
    const seat = seatOf(myRoom, ws);
    if (seat >= 0) {
      myRoom.seats[seat].connected = false;
      myRoom.seats[seat].ws = null;
      if (myRoom.phase === "lobby") broadcastLobby(myRoom); else broadcast(myRoom);
      scheduleCleanup(myRoom);
    }
  });
});

function handleLeave(room, seat, ws) {
  if (room.phase === "lobby") {
    room.seats[seat] = { name: null, token: null, ws: null, connected: false };
    if (room.seats.every((s) => !s.name)) { rooms.delete(room.code); return; }
    if (room.hostSeat === seat) room.hostSeat = room.seats.findIndex((s) => s.name);
    broadcastLobby(room);
  } else {
    room.seats[seat].connected = false;
    room.seats[seat].ws = null;
    broadcast(room);
    scheduleCleanup(room);
  }
}

function scheduleCleanup(room) {
  setTimeout(() => {
    if (room.seats.every((s) => !s.connected)) rooms.delete(room.code);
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
