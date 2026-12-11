#!/usr/bin/env python3
"""Live drift injection against local clean-room PostgreSQL: each real catalog mutation MUST be caught by collect-v4 + compare4.
Requires PG env (superuser) and cleanroom.sh-built DB khcr_a (the reference).  python3 test_live_drift.py"""
import os, subprocess, sys, tempfile
H = os.path.dirname(os.path.abspath(__file__))
def psql(db, sql=None, f=None, out=False):
    cmd = ['psql', '-v', 'ON_ERROR_STOP=1', '-q', '-At', '-d', db] + (['-c', sql] if sql else ['-f', f])
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode: raise RuntimeError(r.stderr)
    return r.stdout
def collect(db, ref):
    q = open(f'{H}/collect-v4.sql').read().replace('__PROJECT_REF__', ref)
    with tempfile.NamedTemporaryFile('w', suffix='.sql', delete=False) as t: t.write(q)
    return psql(db, f=t.name)
def compare(a, b, extra=()):
    with tempfile.TemporaryDirectory() as d:
        open(f'{d}/a', 'w').write(a); open(f'{d}/b', 'w').write(b)
        r = subprocess.run([sys.executable, f'{H}/compare4.py', f'{d}/a', f'{d}/b', '--prod-ref', 'refAAAAAAAAAAAAAAAAAA', '--staging-ref', 'refBBBBBBBBBBBBBBBBBB', '--scope', 'app', *extra], capture_output=True, text=True)
        return r.returncode, r.stdout + r.stderr
MUT = {  # name: (sql applied to the "staging" clone, expected exit code, expected substring)
 'disable RLS on matches':      ("alter table public.matches disable row level security", 2, 'RLS DISABLED'),
 'force RLS on matches':        ("alter table public.matches force row level security", 1, 'rls_forced'),
 'drop own-read policy':        ('drop policy "matches read own" on public.matches', 1, 'matches read own'),
 'add permissive select-all':   ("create policy leak on public.matches for select to anon using (true)", 1, 'leak'),
 'grant PUBLIC on wallet':      ("grant select on kh_econ.wallet to public", 1, 'kh_econ.wallet/grants'),
 'revoke service_role insert':  ("revoke insert on kh_econ.ledger from service_role", 1, 'kh_econ.ledger/grants'),
 'disable trigger':             ("alter table public.profiles disable trigger user", 0, None),   # placeholder replaced below if a trigger exists
 'column default change':       ("alter table kh_econ.daily alter column rewarded set default 1", 1, 'columns/rewarded'),
 'identity -> plain column':    ("alter table public.matches alter column id drop identity", 1, 'columns/id'),
 'sequence cache change':       ("alter sequence public.matches_id_seq cache 20", 1, 'sequences/public.matches_id_seq'),
 'function body edit':          ("create or replace function public.kh_clean_name(t text) returns text language sql immutable as $$ select t || '' $$", 1, 'functions/public.kh_clean_name'),
 'function grant to anon':      ("grant execute on function public.record_match(text,uuid,text,jsonb,integer,text,text) to anon", 1, 'functions/public.record_match'),
 'seed price change':           ("update kh_econ.catalog set price=price+1 where sku='bomb'", 1, 'seed_catalog'),
 'new table':                   ("create table public.extra(i int); alter table public.extra enable row level security", 1, 'public.extra'),
 'schema ACL':                  ("grant usage on schema kh_econ to anon", 1, 'schemas/kh_econ'),
}
def main():
    ref = collect('khcr_a', 'refAAAAAAAAAAAAAAAAAA'); fails = 0
    trg = psql('khcr_a', "select tgrelid::regclass||' '||tgname from pg_trigger where not tgisinternal limit 1").strip()
    if trg:
        t, n = trg.split(); MUT['disable trigger'] = (f'alter table {t} disable trigger {n}', 1, 'triggers')
    else: MUT.pop('disable trigger')
    for name, (sql, rc_exp, needle) in MUT.items():
        psql('postgres', 'create database khcr_m template khcr_a')
        try:
            psql('khcr_m', sql)
            rc, out = compare(ref, collect('khcr_m', 'refBBBBBBBBBBBBBBBBBB'))
        finally:
            psql('postgres', 'drop database if exists khcr_m')
        ok = rc == rc_exp and (needle is None or needle in out)
        print(('PASS ' if ok else 'FAIL ') + f'{name}: exit {rc} (expected {rc_exp})' + ('' if ok else '\n' + out)); fails += (not ok)
    rc, out = compare(ref, collect('khcr_a', 'refBBBBBBBBBBBBBBBBBB')); ok = rc == 0
    print(('PASS ' if ok else 'FAIL ') + 'unmodified clone is identical'); fails += (not ok)
    print(f'{len(MUT)+1-fails}/{len(MUT)+1} live checks passed'); sys.exit(1 if fails else 0)
main()
