"use strict";
// Test: name flow (playtest finding, 2026-12-02 — "two different accounts
// appeared under the same display name"). Two clients join with DISTINCT
// names/avatars/photos; every lobby and state payload, as received by
// BOTH clients, must carry each seat's OWN name/avatar/photo.
const WebSocket = require("ws");
const URL = process.env.TEST_URL || "ws://localhost:8080";
const SB = "https://ooyloaobatemfguiwyew.supabase.co/storage/v1/object/public/avatars/";
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL);
    const c = { name, ws, seat: -1, code: null, lobby: null, state: null };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { c.seat = m.seat; c.code = m.code; }
      if (m.t === "lobby") c.lobby = m;
      if (m.t === "state") c.state = m;
    });
    ws.on("open", () => resolve(c));
  });
}

function checkLobby(view, viewerLabel, hostName, joinName) {
  const L = view.lobby;
  ok(L && L.seats[0].name === hostName, viewerLabel + " lobby: seat 0 is " + hostName + " (got " + (L && L.seats[0].name) + ")");
  ok(L && L.seats[1].name === joinName, viewerLabel + " lobby: seat 1 is " + joinName + " (got " + (L && L.seats[1].name) + ")");
  ok(L && L.seats[0].name !== L.seats[1].name, viewerLabel + " lobby: the two names are distinct");
}

async function main() {
  // Room 1: AliceZed hosts, BobYan joins.
  const A = await client("AliceZed");
  A.ws.send(JSON.stringify({ t: "create", name: "AliceZed", size: 2, avatar: "basha", photoUrl: SB + "alice.png" }));
  await wait(300);
  const B = await client("BobYan");
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "BobYan", avatar: "hanem", photoUrl: SB + "bob.png" }));
  await wait(400);
  checkLobby(A, "host's", "AliceZed", "BobYan");
  checkLobby(B, "joiner's", "AliceZed", "BobYan");
  ok(A.lobby.seats[0].avatar === "basha" && A.lobby.seats[1].avatar === "hanem", "lobby: avatars ride per seat (basha/hanem)");
  ok(A.lobby.seats[0].photoUrl === SB + "alice.png" && A.lobby.seats[1].photoUrl === SB + "bob.png", "lobby: photos ride per seat (alice/bob)");

  A.ws.send(JSON.stringify({ t: "start" }));
  await wait(500);
  for (const [c, label] of [[A, "host's"], [B, "joiner's"]]) {
    const s = c.state;
    ok(s && s.players[0].name === "AliceZed" && s.players[1].name === "BobYan", label + " state: players carry their own names");
    ok(s && s.seats[0].name === "AliceZed" && s.seats[1].name === "BobYan", label + " state: seats carry their own names");
    ok(s && s.players[0].photoUrl === SB + "alice.png" && s.players[1].photoUrl === SB + "bob.png", label + " state: photos stay with their owners");
    ok(s && s.players.every((p) => !("hand" in p)), label + " state: no other player's hand is exposed");
  }
  ok(A.state.yourSeat === 0 && B.state.yourSeat === 1, "each client is told its own seat");

  // Room 2: reversed — BobYan hosts, AliceZed joins. Names must follow
  // the seat's own join payload, not the seat position or the host.
  const B2 = await client("BobYan");
  B2.ws.send(JSON.stringify({ t: "create", name: "BobYan", size: 2, avatar: "hanem", photoUrl: SB + "bob.png" }));
  await wait(300);
  const A2 = await client("AliceZed");
  A2.ws.send(JSON.stringify({ t: "join", code: B2.code, name: "AliceZed", avatar: "basha", photoUrl: SB + "alice.png" }));
  await wait(400);
  checkLobby(B2, "room2 host's", "BobYan", "AliceZed");
  checkLobby(A2, "room2 joiner's", "BobYan", "AliceZed");

  // Room 3: names are filtered server-side — a link/profanity name falls
  // back to the default, a real name that tripped the chat filter survives.
  const H = await client("x");
  H.ws.send(JSON.stringify({ t: "create", name: "www.spam.com", size: 2, avatar: "basha" }));
  await wait(300);
  const J = await client("x");
  J.ws.send(JSON.stringify({ t: "join", code: H.code, name: "خولة", avatar: "hanem" }));
  await wait(400);
  ok(H.lobby && H.lobby.seats[0].name === "لاعب", "link name falls back to the default (got " + (H.lobby && H.lobby.seats[0].name) + ")");
  ok(H.lobby && H.lobby.seats[1].name === "خولة", "a real name that tripped the chat filter is kept (got " + (H.lobby && H.lobby.seats[1].name) + ")");

  [A, B, A2, B2, H, J].forEach((c) => c.ws.close());
  console.log(failures === 0 ? "\nALL NAME-FLOW TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 30000);
main();
