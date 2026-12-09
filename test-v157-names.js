"use strict";
// V157 R4 (JS side): owner policy + mixed-script semantics. The SQL side is compared against this
// module by tools/v157-name-parity/diff-test.js on a real Postgres.
const assert = require("assert");
const { nameBlocked, cleanPlayerName } = require("./chatfilter");
let n = 0; const t = (c, l) => { assert(c, l); n++; };
t(nameBlocked("نيك"), "Arabic token «نيك» blocked (owner policy, proposed)");
t(nameBlocked("ك س") && nameBlocked("كـس") && nameBlocked("احااا"), "short Arabic tokens survive separators/tatweel/repeats");
t(!nameBlocked("Nick") && !nameBlocked("nick") && !nameBlocked("Nick Jones"), "Latin Nick allowed");
t(!nameBlocked("نيكي") && !nameBlocked("خولة") && !nameBlocked("كسوف") && !nameBlocked("زبدة"), "innocent Arabic names allowed");
t(!nameBlocked("عfuckع") && !nameBlocked("名fuck名") && !nameBlocked("éfucké"), "mixed-script run is ONE token (documented semantics, SQL matches)");
t(nameBlocked("fuck") && nameBlocked("f u c k") && nameBlocked("x fuck y") && nameBlocked("fuck.me"), "whole Latin word blocked");
t(!nameBlocked("fuck٠") && !nameBlocked("fuck²"), "digits (any script) attach to the token");
t(nameBlocked("Kosom") && nameBlocked("İfuck"), "case folding (Kelvin sign, dotted İ) cannot hide a word");
t(nameBlocked("ab.comé") === "link" && nameBlocked("ab.com1") === null, "link boundary is ASCII \\b");
t(cleanPlayerName("  Ca‮rol  ") === "Carol" && cleanPlayerName("نيك") === "لاعب" && cleanPlayerName("x".repeat(30)).length === 20, "cleanPlayerName");
console.log("test-v157-names: " + n + " passed, 0 failed");
