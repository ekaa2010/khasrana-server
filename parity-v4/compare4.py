#!/usr/bin/env python3
"""KHASRANA parity v4 comparator -- fail-closed, per-object.

  compare4.py PROD.json STAGING.json --prod-ref REF --staging-ref REF
              [--exceptions exceptions-v4.json] [--candidate-delta candidate-delta.json]
              [--max-age-hours 24] [--scope all|app] [--now ISO8601]

Exit 0  parity OK            Exit 1  parity FAIL (drift)         Exit 2  INVALID input (fail closed)

Rules (no global normalisation, no blanket waivers):
 * snapshots must be schema_version 4 with EXACTLY the known top-level keys, every table carrying EXACTLY the
   known per-table keys; unknown / missing / empty / wrong-typed values are INVALID (exit 2);
 * meta.project_ref must equal the ref the caller expects for that side, the two refs must differ, the snapshot must be
   fresher than --max-age-hours and not from the future;
 * every table must have RLS enabled in both snapshots (an invariant, not only a parity check);
 * each leaf (column, constraint, index, policy, trigger, grants, function, sequence, ...) is compared by identity;
   a difference is allowed only by an EXACT reviewed exception {path, prod, staging} (both values pinned) or by an
   exact reviewed candidate delta (path + the staging value, prod must be absent/pinned). Any other drift fails;
 * stale exceptions (their path no longer differs, or values changed) are reported and FAIL, so waivers cannot rot.
 * --scope app skips the Supabase-platform section (used for local clean rooms); default compares everything.
"""
import argparse, datetime as dt, json, re, sys

TOP = {'schema_version','meta','tables','functions','sequences','types','schemas','default_acl','platform','seed_catalog','migrations','rollup','table_rollup'}
TABLE_KEYS = {'kind','owner','rls_enabled','rls_forced','options','persistence','replica_identity','columns','constraints','indexes','policies','triggers','grants'}
META_KEYS = {'project_ref','collected_at','server_version','database','collector'}
NONEMPTY = ('tables','functions','schemas','default_acl','seed_catalog')
COMPARED = ('tables','functions','sequences','types','schemas','default_acl','platform','seed_catalog')
HEX32 = re.compile(r'^[0-9a-f]{32}$')

class Invalid(Exception): pass

def load(path):
    def uniq(pairs):
        d={}
        for k,v in pairs:
            if k in d: raise Invalid(f'duplicate key {k!r}')
            d[k]=v
        return d
    try:
        with open(path,encoding='utf-8') as f: obj=json.load(f,object_pairs_hook=uniq)
    except (OSError,ValueError) as e: raise Invalid(f'{path}: {e}')
    if isinstance(obj,str):
        try: obj=json.loads(obj,object_pairs_hook=uniq)
        except ValueError as e: raise Invalid(f'{path}: {e}')
    return obj

def parse_ts(s):
    try: return dt.datetime.strptime(s,'%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=dt.timezone.utc)
    except Exception: raise Invalid(f'bad collected_at {s!r}')

def validate(name,o,expect_ref,now,max_age):
    if not isinstance(o,dict): raise Invalid(f'{name}: not an object')
    if o.get('schema_version')!=4 or type(o.get('schema_version')) is not int: raise Invalid(f'{name}: schema_version must be 4')
    miss=sorted(set(k for k in TOP if k not in ('rollup','table_rollup'))-set(o)); extra=sorted(set(o)-TOP)
    if miss or extra: raise Invalid(f'{name}: missing={miss} unexpected={extra}')
    m=o['meta']
    if not isinstance(m,dict) or set(m)!=META_KEYS: raise Invalid(f'{name}: meta keys must be exactly {sorted(META_KEYS)}')
    for k in META_KEYS:
        if not isinstance(m[k],str) or not m[k].strip(): raise Invalid(f'{name}: meta.{k} empty')
    if m['project_ref']!=expect_ref: raise Invalid(f'{name}: WRONG PROJECT snapshot is for {m["project_ref"]!r}, expected {expect_ref!r}')
    ts=parse_ts(m['collected_at'])
    if ts>now+dt.timedelta(minutes=5): raise Invalid(f'{name}: collected_at is in the future')
    if now-ts>dt.timedelta(hours=max_age): raise Invalid(f'{name}: STALE snapshot ({m["collected_at"]}, max age {max_age}h)')
    for k in NONEMPTY:
        if not o[k]: raise Invalid(f'{name}: section {k} is empty/null')
    if not isinstance(o['tables'],dict): raise Invalid(f'{name}: tables must be an object')
    for t,v in o['tables'].items():
        if not isinstance(v,dict) or set(v)!=TABLE_KEYS: raise Invalid(f'{name}: table {t} keys {sorted(set(v)^TABLE_KEYS) if isinstance(v,dict) else v}')
        if v['rls_enabled'] is not True: raise Invalid(f'{name}: table {t} has RLS DISABLED')
        if type(v['rls_forced']) is not bool: raise Invalid(f'{name}: table {t} rls_forced not boolean')
        for sec in ('columns','constraints','indexes','policies','triggers'):
            if not isinstance(v[sec],dict): raise Invalid(f'{name}: {t}.{sec} not an object')
        if not v['columns']: raise Invalid(f'{name}: table {t} has no columns')
        if not (isinstance(v['grants'],str) and HEX32.match(v['grants'])) and not isinstance(v['grants'],list): raise Invalid(f'{name}: {t}.grants invalid')
    for sec in ('functions','sequences','types'):
        if not isinstance(o[sec],dict): raise Invalid(f'{name}: {sec} must be an object')
    p=o['platform']
    if not isinstance(p,dict) or set(p)!={'schemas','extensions','publication','storage'}: raise Invalid(f'{name}: platform keys')
    return o

def flatten(prefix,v,out):
    if isinstance(v,dict) and v:
        for k in sorted(v): flatten(f'{prefix}/{k}',v[k],out)
    else: out[prefix]=json.dumps(v,sort_keys=True,ensure_ascii=False)
    return out

def leafmap(o,scope):
    out={}
    for sec in COMPARED:
        if scope=='app' and sec=='platform': continue
        flatten(sec,o[sec],out)
    return out

def exc_key(e):
    if not isinstance(e,dict) or not {'path','prod','staging','reason','approved_by'}<=set(e): raise Invalid('exception entry needs path, prod, staging, reason, approved_by')
    return e['path']

def compare(prod,stg,exceptions=(),deltas=(),scope='all'):
    a,b=leafmap(prod,scope),leafmap(stg,scope)
    exc={exc_key(e):e for e in exceptions}; dl={exc_key(e):e for e in deltas}
    drift=[];waived=[];used=set()
    for p in sorted(set(a)|set(b)):
        va,vb=a.get(p),b.get(p)
        if va==vb: continue
        if p in exc and exc[p]['prod']==va and exc[p]['staging']==vb: waived.append((p,exc[p]['reason'])); used.add(p); continue
        if p in dl and dl[p]['prod']==va and dl[p]['staging']==vb: waived.append((p,'candidate-delta: '+dl[p]['reason'])); used.add(p); continue
        drift.append((p,va,vb))
    stale=[p for p in list(exc)+list(dl) if p not in used and (scope=='all' or not p.startswith('platform'))]
    return drift,waived,stale

def main(argv=None):
    ap=argparse.ArgumentParser(); ap.add_argument('prod'); ap.add_argument('staging')
    ap.add_argument('--prod-ref',required=True); ap.add_argument('--staging-ref',required=True)
    ap.add_argument('--exceptions'); ap.add_argument('--candidate-delta'); ap.add_argument('--max-age-hours',type=float,default=24)
    ap.add_argument('--scope',choices=('all','app'),default='all'); ap.add_argument('--now')
    ap.add_argument('--verbose',action='store_true')
    try: a=ap.parse_args(argv)
    except SystemExit: return 2
    try:
        if a.prod_ref==a.staging_ref: raise Invalid('prod-ref and staging-ref must differ')
        now=parse_ts(a.now) if a.now else dt.datetime.now(dt.timezone.utc)
        prod=validate('prod',load(a.prod),a.prod_ref,now,a.max_age_hours)
        stg=validate('staging',load(a.staging),a.staging_ref,now,a.max_age_hours)
        ex=load(a.exceptions) if a.exceptions else []
        cd=load(a.candidate_delta) if a.candidate_delta else []
        if not isinstance(ex,list) or not isinstance(cd,list): raise Invalid('exception files must be JSON arrays')
        drift,waived,stale=compare(prod,stg,ex,cd,a.scope)
    except Invalid as e:
        print(f'PARITY INVALID -- {e}',file=sys.stderr); return 2
    for p,r in waived: print(f'  waived  {p}  ({r})')
    for p in stale: print(f'  STALE-EXCEPTION  {p}',file=sys.stderr)
    for p,x,y in drift:
        print(f'  DRIFT   {p}'+(f'\n          prod={x}\n          stg ={y}' if a.verbose else ''),file=sys.stderr)
    if drift or stale:
        print(f'PARITY FAIL -- {len(drift)} drifting object(s), {len(stale)} stale exception(s)',file=sys.stderr); return 1
    print(f'PARITY OK -- {len(leafmap(prod,a.scope))} objects compared, {len(waived)} exact reviewed exception(s)'); return 0

if __name__=='__main__': sys.exit(main())
