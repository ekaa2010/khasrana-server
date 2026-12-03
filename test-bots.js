"use strict";
// Test: public room list + filling empty seats with computer players.
const WebSocket = require("ws");
const URL = process.env.TEST_URL || "ws://localhost:8080";
const opts = process.env.TEST_URL ? { agent: new (require("https-proxy-agent").HttpsProxyAgent)(process.env.https_proxy || process.env.HTTPS_PROXY) } : {};
let failures = 0;
const ok = (cond, label) => { console.log((cond ? "PASS" : "FAIL") + "  " + label); if (!cond) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function bot(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL, opts);
    const b = { name, ws, seat: -1, token: null, code: null, state: null, lobby: null, errors: [], rooms: null, tried: new Set(), sig: "" };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "joined") { b.seat = m.seat; b.token = m.token; b.code = m.code; }
      if (m.t === "error") { b.errors.push(m); if (b.state) setTimeout(() => drive(b), 10); }
      if (m.t === "lobby") b.lobby = m;
      if (m.t === "rooms") b.rooms = m.rooms;
      if (m.t === "state") { b.state = m; drive(b); }
    });
    ws.on("open", () => resolve(b));
  });
}

let roundDone = false;
function drive(b) {
  const s = b.state;
  if (!s) return;
  if (s.phase === "roundOver" || s.phase === "matchOver") { roundDone = true; return; }
  if (s.phase !== "playing" || s.turn !== s.yourSeat) return;
  const hand = s.yourHand;
  if (!hand.length) return;
  const sig = s.round + ":" + hand.map((c) => c.id).join(",");
  if (b.sig !== sig) { b.sig = sig; b.tried = new Set(); }
  let cardId;
  if (s.forced && s.forced.length) cardId = s.forced[0];
  else {
    const ordered = hand.filter((c) => !(c.rank === "J" || (c.rank === "7" && c.suit === 2)))
      .concat(hand.filter((c) => c.rank === "J" || (c.rank === "7" && c.suit === 2)));
    const next = ordered.find((c) => !b.tried.has(c.id));
    if (!next) return;
    cardId = next.id;
  }
  b.tried.add(cardId);
  setTimeout(() => b.ws.send(JSON.stringify({ t: "play", cardId })), 10);
}

async function main() {
  const probe = await bot("زائر");
  probe.ws.send(JSON.stringify({ t: "list" }));
  await wait(400);
  const before = (probe.rooms || []).length;

  const A = await bot("راشد");
  A.ws.send(JSON.stringify({ t: "create", name: "راشد", size: 4, listed: true }));
  await wait(400);
  ok(!!A.code, "public room created: " + A.code);

  probe.ws.send(JSON.stringify({ t: "list" }));
  await wait(400);
  const found = (probe.rooms || []).find((r) => r.code === A.code);
  ok(!!found, "room appears in the public list");
  ok(found && found.size === 4 && found.joined === 1, "list shows size 4 and 1 joined");

  const B = await bot("صاحب");
  B.ws.send(JSON.stringify({ t: "join", code: A.code, name: "صاحب" }));
  await wait(400);
  ok(B.seat === 1, "second human joined");

  // non-host cannot start with bots
  B.ws.send(JSON.stringify({ t: "start", bots: true }));
  await wait(300);
  ok(B.errors.some((e) => e.code === "not-host"), "non-host bot-start rejected");

  A.ws.send(JSON.stringify({ t: "botDifficulty", level: "hard" }));
  await wait(200);
  A.ws.send(JSON.stringify({ t: "start", bots: true }));
  await wait(600);
  ok(A.state && A.state.phase === "playing", "match started with bots filling seats");
  ok(A.state.players.length === 4, "4 players at the table");
  ok(A.state.players[2].bot === true && A.state.players[3].bot === true, "seats 2 and 3 are computer players");
  ok(A.state.players[0].bot === false && A.state.players[1].bot === false, "seats 0 and 1 are human");

  // a started room leaves the public list
  probe.ws.send(JSON.stringify({ t: "list" }));
  await wait(400);
  ok(!(probe.rooms || []).some((r) => r.code === A.code), "started room no longer listed");

  // play the round out — bots move on their own
  const t0 = Date.now();
  while (!roundDone && Date.now() - t0 < 150000) await wait(250);
  ok(roundDone, "the round finished with bots playing their turns automatically");
  if (roundDone) {
    const counts = A.state.roundSummary ? A.state.roundSummary.counts : [];
    ok(counts.reduce((a, b) => a + b, 0) >= 48, "all cards accounted for at round end (" + counts.join("+") + ")");
  }
  console.log(failures === 0 ? "\nALL BOT TESTS PASSED" : "\n" + failures + " FAILURES");
  process.exit(failures ? 1 : 0);
}
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 170000);
main();
