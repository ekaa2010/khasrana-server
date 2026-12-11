"use strict";
// V157 (Moss): staging-adapted differential test, JS vs Postgres name guard.
// The original diff-test.js assumes a LOCAL psql socket (/tmp/pgd:5544) and
// never validates result completeness. This adaptation is built for the
// Supabase SQL editor of the STAGING project only and refuses to generate
// anything unless KHASRANA_STAGING_CONFIRM is the staging project ref.
// All generated SQL is READ-ONLY. Two layers:
//   counts.sql (4 queries, one per template): the corpus is generated
//     INSIDE Postgres (generate_series + chr) over the same codepoint
//     selection as diff-test.js; per 8192-codepoint block it returns the
//     blocked count and the clean-differs count. The caller compares every
//     block against counts-expected.json produced here from the real JS
//     implementation — a single wrong string moves its block's count.
//   exact batches: boundary codepoints of the pinned class (±1 of every
//     range end), an astral stride sample and the named corpora are
//     transported as (codepoint, expected-mask) pairs; SQL rebuilds the
//     template strings with chr() and compares per string, returning
//     rows_received / distinct codepoints / mismatch counts / samples —
//     completeness is checked before mismatches are trusted.
// Full-corpus JS-internal parity is proven separately by client-parity.js
// (1,683,965 strings, 0 mismatches) against the pinned class.
const fs = require("fs"), path = require("path");
if (process.env.KHASRANA_STAGING_CONFIRM !== "mmunbtxyttpywkqidrhn") {
  console.error("REFUSED: set KHASRANA_STAGING_CONFIRM=mmunbtxyttpywkqidrhn (staging project ref).");
  process.exit(2);
}
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const cfPath = opt("--chatfilter", "../../chatfilter.js");
const outdir = opt("--outdir", "/tmp/v157-staging-batches");
const { nameBlocked, cleanPlayerName } = require(path.resolve(cfPath));
const T = [ (c) => "x" + c + "fuck" + "y", (c) => "ك" + c + "س", (c) => "نيك" + c, (c) => "fu" + c + "ck" ];
const selected = (c) => !(c >= 0xD800 && c <= 0xDFFF) && (c <= 0xFFFF || c < 0x20000 || (c >= 0xE0000 && c < 0xE0200));
fs.mkdirSync(outdir, { recursive: true });

// ---- counts layer -----------------------------------------------------------
const BLOCK = 8192;
const counts = T.map(() => new Map());
for (let c = 1; c <= 0x10FFFF; c++) {
  if (!selected(c)) continue;
  const ch = String.fromCodePoint(c), blk = Math.floor(c / BLOCK);
  T.forEach((t, k) => {
    const s = t(ch), m = counts[k].get(blk) || { n: 0, blocked: 0, cleanDiff: 0 };
    m.n++; if (nameBlocked(s)) m.blocked++; if (cleanPlayerName(s) !== s) m.cleanDiff++;
    counts[k].set(blk, m);
  });
}
fs.writeFileSync(path.join(outdir, "counts-expected.json"), JSON.stringify(counts.map((m) => Object.fromEntries(m)), null, 1));
T.forEach((t, k) => {
  const sql = `-- V157 staging parity COUNTS template ${k} — STAGING ONLY (mmunbtxyttpywkqidrhn), read-only.
-- Corpus generated in-DB over the diff-test codepoint selection; compare each block row to counts-expected.json[${k}].
with cps as (
  select c from generate_series(1, 1114111) as c
  where not (c between 55296 and 57343) and (c <= 65535 or c < 131072 or (c >= 917504 and c < 918016))
), s as (
  select c, ${["('x' || chr(c) || 'fucky')", "('ك' || chr(c) || 'س')", "('نيك' || chr(c))", "('fu' || chr(c) || 'ck')"][k]} as str from cps
)
select (c / 8192) as block, count(*) as n,
       count(*) filter (where public.kh_name_blocked(str)) as blocked,
       count(*) filter (where encode(convert_to(public.kh_clean_name(str),'UTF8'),'hex') <> encode(convert_to(str,'UTF8'),'hex')) as clean_diff
from s group by 1 order by 1;
`;
  fs.writeFileSync(path.join(outdir, `counts-${k}.sql`), sql);
});

// ---- exact layer ------------------------------------------------------------
const cls = fs.readFileSync(path.join(__dirname, "class.txt"), "utf8");
const jsCls = cls.replace(/\\U([0-9a-f]{8})/g, (_, h) => "\\u{" + parseInt(h, 16).toString(16) + "}");
const inClass = new RegExp("[" + jsCls + "]", "u");
const cps = new Set();
{
  const tok = cls.match(/\\U[0-9a-f]{8}|\\u[0-9a-f]{4}/g) || [];
  for (const t of tok) { const v = parseInt(t.slice(2), 16); for (const d of [-1, 0, 1]) { const c = v + d; if (c >= 1 && c <= 0x10FFFF && !(c >= 0xD800 && c <= 0xDFFF)) cps.add(c); } }
  for (let c = 0x10000; c <= 0x10FFFF; c += 16) if (inClass.test(String.fromCodePoint(c))) cps.add(c);
  for (let c = 1; c <= 0xFFFF; c += 997) { if (!(c >= 0xD800 && c <= 0xDFFF)) cps.add(c); } // sparse BMP interior sample (surrogates excluded: chr() cannot encode them)
}
const maskOf = (c) => {
  const ch = String.fromCodePoint(c); let mask = 0;
  T.forEach((t, k) => { const s = t(ch); if (nameBlocked(s)) mask |= (1 << k); if (cleanPlayerName(s) !== s) mask |= (1 << (4 + k)); });
  return mask;
};
const rows = [...cps].sort((a, b) => a - b).map((c) => ({ c, mask: maskOf(c) }));
const BATCH = 3000; let nb = 0;
for (let off = 0; off < rows.length; off += BATCH) {
  const part = rows.slice(off, off + BATCH);
  const values = part.map((r) => `(${r.c},${r.mask})`).join(",");
  const sql = `-- V157 staging parity EXACT batch ${nb} (${part.length} codepoints) — STAGING ONLY (mmunbtxyttpywkqidrhn), read-only.
-- mask bits 0..3 = expected kh_name_blocked for templates 0..3; bits 4..7 = expected (kh_clean_name(str) <> str).
with inp(cp, mask) as (values ${values}),
tmpl(k, pre, post) as (values (0,'x','fucky'),(1,'ك','س'),(2,'نيك',''),(3,'fu','ck')),
s as (select cp, mask, k, (pre || chr(cp) || post) as str from inp cross join tmpl),
cmp as (select cp, k,
        (case when public.kh_name_blocked(str) then 1 else 0 end) as ab,
        (case when encode(convert_to(public.kh_clean_name(str),'UTF8'),'hex') <> encode(convert_to(str,'UTF8'),'hex') then 1 else 0 end) as ac,
        ((mask >> k) & 1) as eb, ((mask >> (4 + k)) & 1) as ec
       from s)
select (select count(*) from inp) as rows_received,
       (select count(distinct cp) from inp) as distinct_cps,
       (select count(*) from cmp where ab <> eb) as blocked_mismatches,
       (select count(*) from cmp where ac <> ec) as clean_mismatches,
       (select coalesce(string_agg(cp::text || ':' || k::text, ',' order by cp, k), '') from (select cp, k from cmp where ab <> eb or ac <> ec order by cp, k limit 5) z) as sample_cp_template;
`;
  fs.writeFileSync(path.join(outdir, `exact-${String(nb).padStart(2, "0")}.sql`), sql);
  nb++;
}
console.log("corpus codepoints (exact layer):", rows.length, "| exact batches:", nb, "| counts queries: 4 | total template strings (counts layer):", counts[0] && [...counts[0].values()].reduce((a, m) => a + m.n, 0) * 4);
