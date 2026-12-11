-- ROLLBACK for v157-name-guard-parity.PROPOSED.sql. Function-only: restores the two function
-- bodies exactly as currently deployed (verified identical to pg_get_functiondef on project
-- ooyloaobatemfguiwyew, read-only, 2026-12-09). Trigger, constraint, data are untouched.
-- NOTE: rolling back reverts BOTH the short-Arabic-token parity and the Unicode-aware splitting.

create or replace function public.kh_name_blocked(t text)
returns boolean
language plpgsql
immutable
set search_path = public
as $$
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
  -- links
  if low ~ $re$(https?://|www\.|t\.me|wa\.me|discord\.gg|bit\.ly|tinyurl\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|[a-z0-9-]{2,}\.(com|net|org|io|me|gg|ly|tv|info|xyz|site|online|app|dev|co|eg|club|link|live|top|buzz|pro|fun)(\y|/))$re$ then
    return true;
  end if;

  -- normalise Arabic variants, then squash separators and collapse repeats
  norm := regexp_replace(low, $re$[ً-ٰٟ]$re$, '', 'g');
  norm := replace(norm, 'ـ', '');
  norm := translate(norm, 'إأآةىؤئ', 'اااهيوي');
  sq   := regexp_replace(norm, $re$[\s.\-_~*•·,،/\\|()\[\]{}<>:;"'!؟?@#^+=]+$re$, '', 'g');
  sq   := regexp_replace(sq, '(.)\1{2,}', '\1', 'g');

  -- spelled-out links ("example dot com")
  if position('دوتكوم' in sq) > 0 or position('دوتنت' in sq) > 0
     or sq ~ '[a-z0-9-]{2,}(dot|دوت)(com|net|كوم|نت)' then
    return true;
  end if;

  -- unambiguous Arabic profanity as a substring
  foreach w in array ar loop
    if position(regexp_replace(w, '(.)\1{2,}', '\1', 'g') in sq) > 0 then
      return true;
    end if;
  end loop;

  -- Latin profanity only as a whole word of the name
  for tok in select regexp_split_to_table(norm, '[^a-z0-9]+') loop
    if tok <> '' and regexp_replace(tok, '(.)\1{2,}', '\1', 'g') = any (lat) then
      return true;
    end if;
  end loop;
  -- ... or the whole name once separators are squashed ("f u c k")
  if sq = any (lat) then
    return true;
  end if;

  return false;
end;
$$;

create or replace function public.kh_clean_name(t text)
returns text
language plpgsql
immutable
set search_path = public
as $$
declare
  s text;
begin
  s := coalesce(t, '');
  -- control characters and invisible bidi / zero-width marks
  -- (ZWJ/ZWNJ are kept so emoji sequences survive)
  s := regexp_replace(s, $re$[\u0001-\u001F\u007F-\u009F​‎‏‪-‮⁠⁦-⁩﻿]$re$, '', 'g');
  s := btrim(regexp_replace(s, '\s+', ' ', 'g'));
  s := btrim(left(s, 20));
  if s = '' or public.kh_name_blocked(s) then
    return 'لاعب';
  end if;
  return s;
end;
$$;

revoke all on function public.kh_name_blocked(text) from public, anon, authenticated;
revoke all on function public.kh_clean_name(text) from public, anon, authenticated;
grant execute on function public.kh_name_blocked(text) to service_role;
grant execute on function public.kh_clean_name(text) to service_role;
