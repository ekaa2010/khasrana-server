#!/usr/bin/env python3
"""Derive the EXPECTED drift of a candidate migration, explicitly and reviewably.
  gen-candidate-delta.py PROD.json AFTER.json MIGRATION.sql --reason TEXT --approved-by NAME > candidate-delta.json
AFTER.json is a snapshot of a clean room = baseline + that migration.  Only objects the migration NAMES
(create [or replace] function/trigger, alter/add constraint, create policy, create index ... name) may differ;
anything else that differs between PROD and AFTER aborts (exit 1) -- the delta can never silently widen."""
import argparse, json, re, sys
sys.path.insert(0, __import__('os').path.dirname(__import__('os').path.abspath(__file__)))
import compare4 as C
ap = argparse.ArgumentParser(); ap.add_argument('prod'); ap.add_argument('after'); ap.add_argument('sql')
ap.add_argument('--reason', required=True); ap.add_argument('--approved-by', required=True); a = ap.parse_args()
sql = open(a.sql, encoding='utf-8').read()
sql = re.sub(r'--[^\n]*', '', sql)
names = set(m.lower() for m in re.findall(r'create\s+(?:or\s+replace\s+)?function\s+(?:public\.|kh_econ\.)?"?([a-z0-9_]+)"?', sql, re.I))
names |= set(m.lower() for m in re.findall(r'create\s+(?:or\s+replace\s+)?trigger\s+"?([a-z0-9_]+)"?', sql, re.I))
names |= set(m.lower() for m in re.findall(r'constraint\s+"?([a-z0-9_]+)"?', sql, re.I))
names |= set(m.lower() for m in re.findall(r'create\s+policy\s+"([^"]+)"|create\s+policy\s+([a-z0-9_]+)', sql, re.I) for m in m if m)
P, A = C.load(a.prod), C.load(a.after)
x, y = C.leafmap(P, 'app'), C.leafmap(A, 'app')
out = []; bad = []
for p in sorted(set(x) | set(y)):
    if x.get(p) == y.get(p): continue
    seg = p.split('/')
    obj = (seg[1] if seg[0] == 'functions' else seg[-1] if seg[0] == 'tables' else '').lower()
    base = re.sub(r'\(.*', '', obj.split('.')[-1])
    if base in names: out.append({'path': p, 'prod': x.get(p), 'staging': y.get(p), 'reason': a.reason, 'approved_by': a.approved_by})
    else: bad.append(p)
if bad: print('REFUSED: drift outside the objects named by the migration:\n  ' + '\n  '.join(bad), file=sys.stderr); sys.exit(1)
json.dump(out, sys.stdout, indent=1, ensure_ascii=False); print()
