-- ROLLBACK for migration-name-guard.PROPOSED.sql (regenerated 2026-12-11 by Claude).
-- Function-only. The two bodies below are taken verbatim from baseline-prod.sql, i.e. from production's own
-- pg_get_functiondef (functions rollup md5 3c13e62f... verified equal between production and the clean room),
-- so after this script the parity fingerprint of both functions is byte-identical to production.
-- (The previous rollback file carried extra comment lines, so it restored the behaviour but NOT the byte-identical body.)
-- Trigger, constraint, grants and data are untouched; rolling back reverts BOTH the short-Arabic-token parity and the Unicode-aware splitting.

CREATE OR REPLACE FUNCTION public.kh_name_blocked(t text)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
declare
  low  text := lower(coalesce(t, ''));
  norm text;
  sq   text;
  w    text;
  tok  text;
  ar   text[] := array[
    'شرموط','شرميط','قحب','قواد','معرص','عرصا','متناك','منيوك','منايك',
    'كسخت','كسم','طياز','خوال','خولات','نياك','انكح','زبر',
    'ابنالكلب','ابنالقحبه','ابنالشرموطه','ابنالعرص','ابنالخول',
    'ابنالمتناكه','ابنالوسخه','ابنالحرام','ابنالكحبه',
    'يلعن','لعنه','ملعون','كسامك','كسابوك','طيزك','طيزها'];
  lat  text[] := array[
    'fuck','motherfucker','bitch','whore','slut','cunt','dickhead',
    'asshole','bastard','nigger','nigga','faggot','porn','pussy',
    'kosomak','kosom','sharmoota','sharmouta','sharmuta','khawal'];
begin
  if low ~ $re$(https?://|www\.|t\.me|wa\.me|discord\.gg|bit\.ly|tinyurl\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|[a-z0-9-]{2,}\.(com|net|org|io|me|gg|ly|tv|info|xyz|site|online|app|dev|co|eg|club|link|live|top|buzz|pro|fun)(\y|/))$re$ then
    return true;
  end if;

  norm := regexp_replace(low, $re$[ً-ٰٟ]$re$, '', 'g');
  norm := replace(norm, 'ـ', '');
  norm := translate(norm, 'إأآةىؤئ', 'اااهيوي');
  sq   := regexp_replace(norm, $re$[\s.\-_~*•·,،/\\|()\[\]{}<>:;"'!؟?@#^+=]+$re$, '', 'g');
  sq   := regexp_replace(sq, '(.)\1{2,}', '\1', 'g');

  if position('دوتكوم' in sq) > 0 or position('دوتنت' in sq) > 0
     or sq ~ '[a-z0-9-]{2,}(dot|دوت)(com|net|كوم|نت)' then
    return true;
  end if;

  foreach w in array ar loop
    if position(regexp_replace(w, '(.)\1{2,}', '\1', 'g') in sq) > 0 then
      return true;
    end if;
  end loop;

  for tok in select regexp_split_to_table(norm, '[^a-z0-9]+') loop
    if tok <> '' and regexp_replace(tok, '(.)\1{2,}', '\1', 'g') = any (lat) then
      return true;
    end if;
  end loop;
  if sq = any (lat) then
    return true;
  end if;

  return false;
end;
$function$;

CREATE OR REPLACE FUNCTION public.kh_clean_name(t text)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
declare
  s text;
begin
  s := coalesce(t, '');
  s := regexp_replace(s, $re$[\u0001-\u001F\u007F-\u009F​‎‏‪-‮⁠⁦-⁩﻿]$re$, '', 'g');
  s := btrim(regexp_replace(s, '\s+', ' ', 'g'));
  s := btrim(left(s, 20));
  if s = '' or public.kh_name_blocked(s) then
    return 'لاعب';
  end if;
  return s;
end;
$function$;
