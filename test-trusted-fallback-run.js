"use strict";
// Helper spawned by test-trusted-records.js: requires server.js WITHOUT a
// service key in the environment and records one match, so the parent can
// verify the player-token fallback path. Prints FALLBACK-DONE on success.
process.env.SUPABASE_SERVICE_KEY = "";
const { recordMatchForSeat } = require("./server.js");
(async () => {
  const room = {
    seats: [
      { name: "FB", userId: "user-fb", authToken: "player-token-fb", avatar: null },
      { name: "FB2", userId: "user-fb2", authToken: "player-token-fb2", avatar: null },
    ],
  };
  await recordMatchForSeat(room, 0, [5, 40], 0);
  console.log("FALLBACK-DONE");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
