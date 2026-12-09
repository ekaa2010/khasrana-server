// Chat filter tests (rashed 2026-12-03): links + profanity blocked,
// innocent look-alikes allowed.
const { chatBlocked } = require("./chatfilter");
let pass = 0, fail = 0;
function expect(text, want) {
  const got = chatBlocked(text);
  const ok = want === null ? got === null : got === want;
  if (ok) pass++; else { fail++; console.log("FAIL:", JSON.stringify(text), "want", want, "got", got); }
}
// links
expect("تعالى هنا https://example.com", "link");
expect("ادخل www.google.com", "link");
expect("رابط t.me/xyz", "link");
expect("كلمني wa.me/2010", "link");
expect("الموقع example.com بسرعة", "link");
expect("شوف youtu.be/abc", "link");
expect("example dot com", "link");
// profanity — plain
expect("يا شرموطة", "word");
expect("انت خول", "word");
expect("كسمك", "word");
expect("يا ابن الكلب", "word");
expect("يا كلب", "word");
expect("يا حمار", "word");
expect("fuck you", "word");
expect("kosomak", "word");
expect("احا", "word");
// profanity — evasions
expect("ش ر م و ط ة", "word");
expect("ك.س.م.ك", "word");
expect("شرمووووطة", "word");
expect("يابن الكلب", "word");
expect("f u c k", "word");
// innocent — must pass
expect("السلام عليكم", null);
expect("عامل ايه يا صاحبي", null);
expect("كسوف الشمس كان امبارح", null);
expect("عايز زبدة وجبنة", null);
expect("العب يا وحش", null);
expect("تمام كده اللعبة حلوة", null);
expect("نيكل كروم", null); // contains نيك letters but innocent token نيكل
expect("good game", null);
expect("هههههه", null);
// ---- player names (cleanPlayerName) ----
const { cleanPlayerName } = require("./chatfilter");
function expectName(input, want) {
  const got = cleanPlayerName(input);
  if (got === want) pass++; else { fail++; console.log("FAIL name:", JSON.stringify(input), "want", JSON.stringify(want), "got", JSON.stringify(got)); }
}
// real names must survive untouched (these tripped the chat filter)
["خولة", "خولان", "نيكي", "Dick", "Scunthorpe", "Bitchell", "محمد", "راشد", "زبير", "Rashed", "أحمد كسبان", "نور ✨"].forEach((n) => expectName(n, n));
// links and clear profanity fall back
["www.x.com", "wa.me/2010", "Ahmed.com", "شرموط", "يا ابن الكلب", "fuck", "f u c k"].forEach((n) => expectName(n, "لاعب"));
// sanitising
expectName("", "لاعب");
expectName(null, "لاعب");
expectName("   ", "لاعب");
expectName("  علي   حسن  ", "علي حسن");
expectName("اب\u202Eجد", "ابجد");       // bidi override stripped
expectName("زي\u200Bد", "زيد");         // zero-width space stripped
expectName("a\u0000b\u0007c", "abc");   // control chars stripped
expectName("ا".repeat(30), "ا".repeat(20)); // 20-char cap
expectName("😀".repeat(25), "😀".repeat(20)); // cap counts code points, no split surrogate
console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
