# خسرانة KHASRANA — game server

Node.js + WebSocket server for **Khasrana**, the reversed Egyptian Basra
card game (every capture is a penalty; a Basra costs the player who takes
it). The server is the referee: it deals, validates every play with the
same rules engine as the client, and never sends a player another
player's cards.

**Online play is LIVE** — this server is deployed (Render) and the web
client at https://ekaa2010.github.io/khasrana/ connects to it for private
rooms by six-character code, public room listing, computer-filled seats,
seat recovery after a dropped connection, room chat/emotes/effects, and
WebRTC voice signaling relay.

## Run

```bash
npm start          # node server.js, PORT env (default 8080)
npm test           # engine tests + the WebSocket suites (spawns a local server)
```

## Files

- `engine.js` — the rules engine (deal, forced Basra, captures, scoring).
  The rules as implemented are summarised in [Rules.md](Rules.md).
- `bot.js` — computer players (easy / medium / hard / pro) for online rooms.
- `server.js` — rooms, seats and the seat-recovery grace period, turn
  timer with auto-play, Supabase match recording (one atomic
  `record_match` call per seat — STEP 5 — with idempotent retries and a
  durable pending queue: local file outbox plus a `pending_records`
  mirror in Supabase — STEP 6. Records enter the queue BEFORE their
  first delivery attempt, the mirror is re-synced until it holds every
  queued record, and boot recovery retries itself and reads the mirror
  back in full, so undelivered records survive restarts and redeploys;
  new matches refuse to start while recording is known to be down), a
  unified lifecycle sweep for rooms/caches, and
  WebSocket hardening (origin policy, payload cap, per-socket and global
  room caps, per-connection message-rate ceiling, failed-join throttle).

## Rules notes

- Only a **Basra is forced**, never an ordinary capture — with one
  exception: a lone Jack on the floor taken by a Jack is a forced Basra
  (the "mirror" case, 30 points). A Jack played any other way is never
  forced; it sweeps the floor as an ordinary capture.
- The 7♦ (the Komi) played as a player's last card onto an empty floor is
  **burned**: the next player to play takes it as a forced Basra, and if
  the burn ends the round the trap carries into the next round, whose
  floor is the lone burned Komi.
