// Generates proposed-sql/v157-name-guard-parity.PROPOSED.sql from chatfilter.js (single source of truth for the word lists)
const fs = require("fs"), vm = require("vm");
const src = fs.readFileSync(process.argv[2], "utf8");
const ctx = { module: { exports: {} }, exports: {}, require };
vm.runInNewContext(src + "\nmodule.exports.__l={AR_ANYWHERE,LATIN_ANYWHERE};", ctx);
const { AR_ANYWHERE, LATIN_ANYWHERE } = ctx.module.exports.__l;
const SHORT = ["كس", "طيز", "زب", "نيك", "خول", "عرص", "احا"];
const q = (a) => "array[" + a.map((w) => "'" + w + "'").join(",") + "]";
const cls = fs.readFileSync("class.txt", "utf8");
const WS = "\\t\\n\\u000b\\u000c\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff"; // JS \s
const SQ = WS + ".\\-_~*\\u2022\\u00b7,\\u060c/\\\\|()\\[\\]{}<>:;\"''!\\u061f?@#^+=";
const CTRL = "\\u0001-\\u001f\\u007f-\\u009f\\u200b\\u200e\\u200f\\u202a-\\u202e\\u2060\\u2066-\\u2069\\ufeff";
const sql = `-- PROPOSED - NOT APPLIED. Requires explicit owner approval. Function-only change.
-- V157 name-guard parity (R4). Generated from chatfilter.js by gen-sql.js; do not hand edit.
--
-- Semantics are byte-for-byte those of chatfilter.nameBlocked()/cleanPlayerName():
--   * Unicode word splitting uses an EXPLICIT letter/number class (JS \\p{L}\\p{N},
--     Unicode ${process.versions.unicode}) instead of [[:alnum:]] or ASCII-only classes, so the result does not
--     depend on the database locale/ICU version and mixed-script names such as
--     'عfuckع', '名fuck名', 'éfucké' are treated exactly as the JS filter treats them.
--   * JS \\s, the squash set, the Arabic diacritic range and the control/bidi set are explicit.
--   * Latin link boundary uses (?![a-z0-9_]) = JS ASCII \\b; spelled-out links are tested
--     on the NON-collapsed squashed text like JS.
--   * The 7 short Arabic tokens are matched per whole token / whole squashed name
--     (policy proposed by the owner: Arabic «نيك» blocked, Latin Nick allowed).
-- Only kh_name_blocked() and kh_clean_name() are replaced; trigger, constraint and
-- grants are untouched. Existing profile rows are NOT rewritten.
-- Rollback: v157-name-guard-parity.ROLLBACK.sql (function-only, restores the deployed bodies).

create or replace function public.kh_name_blocked(t text)
returns boolean
language plpgsql
immutable
set search_path = public
as $fn$
declare
  low   text := lower(coalesce(t, '') collate "default"); -- explicit: result must not depend on the caller's collation
  norm  text;
  sq0   text;   -- squashed, NOT collapsed (links)
  sq    text;   -- squashed and collapsed
  tok   text;
  c     text;
  ar    text[] := ${q(AR_ANYWHERE)};
  short_ar text[] := ${q(SHORT)};
  lat   text[] := ${q(LATIN_ANYWHERE)};
  w     text;
  nonword constant text := '[^${cls}]+';
begin
  -- links (JS LINK_RE, lowercase input; \\b == (?![a-z0-9_]) because the preceding char is a word char)
  if low ~ $re$(https?://|www\\.|t\\.me|wa\\.me|discord\\.gg|bit\\.ly|tinyurl\\.com|youtu\\.be|tiktok\\.com|instagram\\.com|facebook\\.com|fb\\.watch|[a-z0-9-]{2,}\\.(com|net|org|io|me|gg|ly|tv|info|xyz|site|online|app|dev|co|eg|club|link|live|top|buzz|pro|fun)((?![a-z0-9_])|/))$re$ then
    return true;
  end if;

  norm := regexp_replace(low, '[\\u064b-\\u065f\\u0670]', '', 'g');
  norm := replace(norm, chr(1600), '');
  norm := translate(norm, 'إأآةىؤئ', 'اااهيوي');
  sq0  := regexp_replace(norm, '[${SQ}]+', '', 'g');

  if position('دوتكوم' in sq0) > 0 or position('دوتنت' in sq0) > 0
     or sq0 ~ '[a-z0-9-]{2,}(dot|دوت)(com|net|كوم|نت)' then
    return true;
  end if;

  sq := regexp_replace(sq0, '(.)\\1{2,}', '\\1', 'g');

  foreach w in array ar loop
    if position(regexp_replace(w, '(.)\\1{2,}', '\\1', 'g') in sq) > 0 then
      return true;
    end if;
  end loop;

  if sq = any (short_ar) or sq = any (lat) then
    return true;
  end if;

  for tok in select regexp_split_to_table(norm, nonword) loop
    if tok <> '' then
      c := regexp_replace(tok, '(.)\\1{2,}', '\\1', 'g');
      if c = any (short_ar) or c = any (lat) then
        return true;
      end if;
    end if;
  end loop;

  return false;
end;
$fn$;

create or replace function public.kh_clean_name(t text)
returns text
language plpgsql
immutable
set search_path = public
as $fn$
declare
  s text;
begin
  s := coalesce(t, '');
  s := regexp_replace(s, '[${CTRL}]', '', 'g');
  s := btrim(regexp_replace(s, '[${WS}]+', ' ', 'g'));
  s := btrim(left(s, 20));
  if s = '' or public.kh_name_blocked(s) then
    return 'لاعب';
  end if;
  return s;
end;
$fn$;

revoke all on function public.kh_name_blocked(text) from public, anon, authenticated;
revoke all on function public.kh_clean_name(text) from public, anon, authenticated;
grant execute on function public.kh_name_blocked(text) to service_role;
grant execute on function public.kh_clean_name(text) to service_role;
`;
fs.writeFileSync(process.argv[3], sql);
console.log("written", sql.length, "bytes");
