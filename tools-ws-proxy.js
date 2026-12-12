"use strict";
// Test-only WebSocket fault-injection proxy (no production use).
//   node tools-ws-proxy.js <listenPort> <targetWsUrl> [serverToClientDelayMs] [corrupt-plays|reject-newmatch]
// Forwards frames both ways; delays server->client frames (simulates a stale client view) and, with
// "corrupt-plays", rewrites every client "play" to a card id that does not exist (a deliberate
// reject-all to prove the test harness fails fast with logs instead of stalling).
// "reject-newmatch" swallows a client {t:"newMatch"} and answers with the very error frame the server sends when its
// records gate refuses a rematch ({t:"error",code:"records-down"}); the server state is untouched (as in the real refusal).
// The delay applies only to in-match "state" frames (stale-view simulation); lobby/handshake frames are not slowed.
const WebSocket = require("ws");
const [listen, target, delay, mode] = [Number(process.argv[2]), process.argv[3], Number(process.argv[4] || 0), process.argv[5]];
const wss = new WebSocket.Server({ port: listen, host: "127.0.0.1" });
wss.on("connection", (c) => {
  const up = new WebSocket(target); const q = [];
  up.on("open", () => { q.splice(0).forEach((m) => up.send(m)); });
  c.on("message", (raw) => {
    let out = raw.toString();
    if (mode === "corrupt-plays") { try { const m = JSON.parse(out); if (m.t === "play") { m.cardId = 9999; out = JSON.stringify(m); } } catch { } }
    if (mode === "reject-newmatch") { try { const m = JSON.parse(out); if (m.t === "newMatch") { c.send(JSON.stringify({ t: "error", error: "السيرفر بيتصلّح دلوقتي — تسجيل النتائج واقف مؤقتاً، جرّب كمان شوية", code: "records-down" })); return; } } catch { } }
    if (up.readyState === 1) up.send(out); else q.push(out);
  });
  up.on("message", (raw) => { const s = raw.toString(); let slow = false; if (delay > 0) { try { const m = JSON.parse(s); slow = m.t === "state" && m.phase === "playing"; } catch { } } if (slow) setTimeout(() => { if (c.readyState === 1) c.send(s); }, delay); else if (c.readyState === 1) c.send(s); });
  c.on("close", () => { try { up.close(); } catch { } }); up.on("close", () => { try { c.close(); } catch { } });
  c.on("error", () => { }); up.on("error", () => { });
});
console.log("proxy listening " + listen);
