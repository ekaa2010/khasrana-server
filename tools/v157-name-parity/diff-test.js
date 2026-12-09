// exhaustive per-code-point differential: JS chatfilter vs local Postgres functions
const { nameBlocked, cleanPlayerName } = require(process.argv[2]);
const fs = require("fs"), cp = require("child_process");
const mode = process.argv[3] || "all"; const out = process.argv[4];
const T = [c=>c, c=>"fuck"+c, c=>c+"fuck", c=>"ك"+c+"س", c=>"a.com"+c, c=>"كس"+c, c=>"x"+c+"fuck"+c+"y", c=>"b"+c+"tch", c=>"نيك"+c, c=>"خ"+c+"ول", c=>"دوت"+c+"كوم", c=>"ك"+c+c+c+"س", c=>"  "+c+"ab  "+c];
const cps = [];
for (let c = 1; c <= 0x10FFFF; c++) { if (c >= 0xD800 && c <= 0xDFFF) continue; if (c > 0xFFFF && !(c < 0x20000 || (c>=0xE0000 && c<0xE0200)) ) continue; cps.push(c); }
const rows = []; let i = 0;
for (const c of cps) { const ch = String.fromCodePoint(c); for (let k = 0; k < T.length; k++) rows.push(T[k](ch)); }
// extra named mixed-script / punctuation / link-boundary corpus
const extra = ["عfuckع","名fuck名","éfucké","fuck","Fuck","f u c k","f.u.c.k","نيك","Nick","nick","نيكي","كس","كـس","ك س","خولة","كسوف","زبدة","احا","احااا","a.comé","a.com_","a.com1","a.com/","a.com.","x.comع","دوتكوم","دوووتكوم","example dot com","example دوت كوم","exampledotcom","İİfuck","bİtch","FUCK","Ｆｕｃｋ","ﬁsh","ǆfuck","fuck٣","fuck²","٣fuck","①fuck","fucḱ","fúck","fuck‍x","f​uck"," fuck","fuck x","fuck\u0085x","a\u0085b","😀fuck😀","😀😀😀fuck","كس😀😀😀","www.x","WWW.X","HTTP://x","t.me","ｔ.ｍｅ","K"+"uck", "Kos","Kosom"];
for (const e of extra) rows.push(e);
const hex = (s) => Buffer.from(s, "utf8").toString("hex");
fs.writeFileSync("/tmp/pgd/in.tsv", rows.map((s, k) => k + "\t" + hex(s)).join("\n") + "\n");
const sqlf = "/tmp/pgd/run.sql";
fs.writeFileSync(sqlf, `create temp table n(i int, h text);\n\\copy n from '/tmp/pgd/in.tsv'\ncreate temp table r as select i, (convert_from(decode(h,'hex'),'UTF8') collate "default") s from n;\n\\copy (select i, case when public.kh_name_blocked(s) then 't' else 'f' end, encode(convert_to(public.kh_clean_name(s),'UTF8'),'hex') from r order by i) to '/tmp/pgd/db.tsv'\n`);
const t0 = Date.now();
cp.execFileSync("psql", ["-h","/tmp/pgd","-p","5544","-U","pgt","-d","postgres","-q","-v","ON_ERROR_STOP=1","-f",sqlf], { stdio: "inherit" });
const db = fs.readFileSync("/tmp/pgd/db.tsv","utf8").trim().split("\n").map(l => l.split("\t"));
let bad = [], nb = 0, nc = 0;
for (const [k, b, h] of db) { const s = rows[+k]; const jb = nameBlocked(s) ? "t" : "f"; const jc = hex(cleanPlayerName(s));
  if (jb !== b) { nb++; if (bad.length < 60) bad.push(["BLOCK", JSON.stringify(s), "js=" + jb, "db=" + b]); }
  if (jc !== h) { nc++; if (bad.length < 60) bad.push(["CLEAN", JSON.stringify(s), "js=" + Buffer.from(jc,"hex").toString(), "db=" + Buffer.from(h,"hex").toString()]); } }
const res = { strings: rows.length, codepoints: cps.length, blockMismatches: nb, cleanMismatches: nc, seconds: (Date.now()-t0)/1000 };
console.log(JSON.stringify(res)); bad.forEach(b => console.log(b.join("  ")));
if (out) fs.writeFileSync(out, JSON.stringify({ res, sample: bad }, null, 1));
process.exit(nb + nc ? 1 : 0);
