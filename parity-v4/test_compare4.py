#!/usr/bin/env python3
"""Negative + positive tests for compare4.py (offline; uses fixtures/fixture-a.json collected by collect-v4.sql on a clean room)."""
import copy, datetime as dt, io, json, os, sys, tempfile, unittest, contextlib
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import compare4 as C

HERE = os.path.dirname(os.path.abspath(__file__))
FIX = json.load(open(os.path.join(HERE, 'fixtures', 'fixture-a.json')))
PREF, SREF = 'prodrefprodrefprodref', 'stgrefstgrefstgrefstg'
NOW = FIX['meta']['collected_at']

def snap(ref, mutate=None):
    s = copy.deepcopy(FIX); s['meta']['project_ref'] = ref
    s.pop('rollup', None); s.pop('table_rollup', None)
    if mutate: mutate(s)
    return s

def run(prod, stg, extra=(), exceptions=None, delta=None, now=NOW):
    with tempfile.TemporaryDirectory() as d:
        pp, sp = os.path.join(d, 'p.json'), os.path.join(d, 's.json')
        for p, o in ((pp, prod), (sp, stg)):
            with open(p, 'w') as f:
                f.write(o if isinstance(o, str) else json.dumps(o))
        args = [pp, sp, '--prod-ref', PREF, '--staging-ref', SREF, '--now', now, *extra]
        if exceptions is not None:
            ep = os.path.join(d, 'e.json'); json.dump(exceptions, open(ep, 'w')); args += ['--exceptions', ep]
        if delta is not None:
            dp = os.path.join(d, 'd.json'); json.dump(delta, open(dp, 'w')); args += ['--candidate-delta', dp]
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = C.main(args)
        return rc, out.getvalue() + err.getvalue()

class T(unittest.TestCase):
    # ---- positive
    def test_identical_ok(self):
        self.assertEqual(run(snap(PREF), snap(SREF))[0], 0)
    # ---- invalid input -> exit 2 (fail closed)
    def test_empty_object(self): self.assertEqual(run(snap(PREF), '{}')[0], 2)
    def test_empty_file(self): self.assertEqual(run(snap(PREF), '')[0], 2)
    def test_not_json(self): self.assertEqual(run(snap(PREF), 'nope')[0], 2)
    def test_null(self): self.assertEqual(run(snap(PREF), 'null')[0], 2)
    def test_wrong_schema_version(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s.update(schema_version=3)))[0], 2)
    def test_missing_key(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s.pop('functions')))[0], 2)
    def test_unknown_key(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s.update(surprise={})))[0], 2)
    def test_unknown_table_key(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s['tables']['public.matches'].update(extra=1)))[0], 2)
    def test_missing_table_key(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s['tables']['public.matches'].pop('policies')))[0], 2)
    def test_empty_tables(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s.update(tables={})))[0], 2)
    def test_empty_functions(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s.update(functions={})))[0], 2)
    def test_null_seed(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s.update(seed_catalog=None)))[0], 2)
    def test_wrong_project(self): self.assertEqual(run(snap(PREF), snap(PREF))[0], 2)   # staging file carries prod ref
    def test_swapped_projects(self): self.assertEqual(run(snap(SREF), snap(PREF))[0], 2)
    def test_same_refs(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, 'a.json'); json.dump(snap(PREF), open(p, 'w'))
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(C.main([p, p, '--prod-ref', PREF, '--staging-ref', PREF, '--now', NOW]), 2)
    def test_stale(self): self.assertEqual(run(snap(PREF), snap(SREF), now='2027-01-20T00:00:00Z')[0], 2)
    def test_future(self): self.assertEqual(run(snap(PREF), snap(SREF), now='2026-01-01T00:00:00Z')[0], 2)
    def test_bad_timestamp(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s['meta'].update(collected_at='yesterday')))[0], 2)
    def test_empty_meta_field(self): self.assertEqual(run(snap(PREF), snap(SREF, lambda s: s['meta'].update(server_version='')))[0], 2)
    def test_duplicate_key(self):
        raw = json.dumps(snap(SREF)).replace('"schema_version": 4', '"schema_version": 4, "schema_version": 4')
        self.assertEqual(run(snap(PREF), raw)[0], 2)
    def test_rls_disabled_invariant(self):   # even if BOTH sides are disabled, parity must not pass
        def off(s): s['tables']['public.matches']['rls_enabled'] = False
        self.assertEqual(run(snap(PREF, off), snap(SREF, off))[0], 2)
    # ---- drift -> exit 1
    def drift(self, mutate, needle):
        rc, out = run(snap(PREF), snap(SREF, mutate)); self.assertEqual(rc, 1, out); self.assertIn(needle, out)
    def test_rls_forced(self): self.drift(lambda s: s['tables']['public.matches'].update(rls_forced=True), 'rls_forced')
    def test_policy_changed(self): self.drift(lambda s: s['tables']['public.matches']['policies'].update({next(iter(s['tables']['public.matches']['policies'])): '0'*32}), 'policies')
    def test_policy_dropped(self): self.drift(lambda s: s['tables']['public.matches']['policies'].clear(), 'policies')
    def test_extra_policy(self): self.drift(lambda s: s['tables']['public.matches']['policies'].update(permissive_all='1'*32), 'permissive_all')
    def test_trigger_state(self):
        t = next(t for t, v in FIX['tables'].items() if v['triggers']); self.drift(lambda s: s['tables'][t]['triggers'].update({next(iter(s['tables'][t]['triggers'])): '2'*32}), 'triggers')
    def test_grants(self): self.drift(lambda s: s['tables']['public.matches'].update(grants='3'*32), 'grants')
    def test_owner(self): self.drift(lambda s: s['tables']['public.matches'].update(owner='someone_else'), 'owner')
    def test_column_changed(self): self.drift(lambda s: s['tables']['public.matches']['columns'].update(id='4'*32), 'columns/id')
    def test_identity_column_missing(self): self.drift(lambda s: s['tables']['public.matches']['columns'].pop('id'), 'columns/id')
    def test_constraint_drift(self): self.drift(lambda s: s['tables']['public.profiles']['constraints'].update(profiles_username_key='5'*32), 'profiles_username_key')
    def test_index_drift(self): self.drift(lambda s: s['tables']['public.matches']['indexes'].update(matches_match_key_uidx='6'*32), 'matches_match_key_uidx')
    def test_function_body(self): self.drift(lambda s: s['functions'].update({next(iter(s['functions'])): '7'*32}), 'functions/')
    def test_function_missing(self): self.drift(lambda s: s['functions'].pop(next(iter(s['functions']))), 'functions/')
    def test_sequence_drift(self): self.drift(lambda s: s['sequences'].update({next(iter(s['sequences'])): '8'*32}), 'sequences/')
    def test_schema_acl(self): self.drift(lambda s: s['schemas']['kh_econ'].update(acl=['PUBLIC:USAGE']), 'schemas/kh_econ')
    def test_default_acl(self): self.drift(lambda s: s['default_acl'].append({'role': 'postgres', 'schema': 'public', 'objtype': 'r', 'acl': ['PUBLIC:SELECT']}), 'default_acl')
    def test_seed_price(self):
        def m(s): s['seed_catalog'][0]['price'] += 1
        self.drift(m, 'seed_catalog')
    def test_platform_storage_policy(self): self.drift(lambda s: s['platform']['storage']['policies'].update(x={'cmd': 'ALL'}), 'platform/storage')
    def test_platform_extension(self): self.drift(lambda s: s['platform']['extensions'].update(evil={'version': '1', 'schema': 'public'}), 'platform/extensions')
    def test_scope_app_ignores_platform(self):
        rc, _ = run(snap(PREF), snap(SREF, lambda s: s['platform']['extensions'].update(evil={'version': '1', 'schema': 'public'})), extra=['--scope', 'app']); self.assertEqual(rc, 0)
    def test_no_global_paren_normalisation(self):   # a parenthesis-only difference in a constraint hash is still drift without the exact exception
        self.drift(lambda s: s['tables']['public.profiles']['constraints'].update(profiles_username_shape='9' * 32), 'profiles_username_shape')
    # ---- exceptions
    EXC = lambda self, p, a, b: [{'path': p, 'prod': json.dumps(a), 'staging': json.dumps(b), 'reason': 'unit', 'approved_by': 'unit'}]
    def test_exact_exception_waives(self):
        p = 'tables/public.profiles/constraints/profiles_username_shape'; a = FIX['tables']['public.profiles']['constraints']['profiles_username_shape']
        rc, out = run(snap(PREF), snap(SREF, lambda s: s['tables']['public.profiles']['constraints'].update(profiles_username_shape='a' * 32)), exceptions=self.EXC(p, a, 'a' * 32))
        self.assertEqual(rc, 0, out); self.assertIn('waived', out)
    def test_exception_wrong_staging_value_fails(self):
        p = 'tables/public.profiles/constraints/profiles_username_shape'; a = FIX['tables']['public.profiles']['constraints']['profiles_username_shape']
        rc, _ = run(snap(PREF), snap(SREF, lambda s: s['tables']['public.profiles']['constraints'].update(profiles_username_shape='b' * 32)), exceptions=self.EXC(p, a, 'a' * 32)); self.assertEqual(rc, 1)
    def test_exception_does_not_cover_other_object(self):
        p = 'tables/public.profiles/constraints/profiles_username_shape'; a = FIX['tables']['public.profiles']['constraints']['profiles_username_shape']
        def m(s): s['tables']['public.profiles']['constraints'].update(profiles_username_shape='a' * 32); s['tables']['public.matches'].update(owner='x')
        rc, _ = run(snap(PREF), snap(SREF, m), exceptions=self.EXC(p, a, 'a' * 32)); self.assertEqual(rc, 1)
    def test_stale_exception_fails(self):
        p = 'tables/public.profiles/constraints/profiles_username_shape'; a = FIX['tables']['public.profiles']['constraints']['profiles_username_shape']
        rc, out = run(snap(PREF), snap(SREF), exceptions=self.EXC(p, a, 'a' * 32)); self.assertEqual(rc, 1); self.assertIn('STALE', out)
    def test_malformed_exception(self): self.assertEqual(run(snap(PREF), snap(SREF), exceptions=[{'path': 'x'}])[0], 2)
    # ---- candidate migration delta
    def test_candidate_delta_exact(self):
        f = next(iter(FIX['functions'])); old = FIX['functions'][f]
        d = [{'path': 'functions/' + f, 'prod': json.dumps(old), 'staging': json.dumps('c' * 32), 'reason': 'name-guard', 'approved_by': 'unit'}]
        rc, out = run(snap(PREF), snap(SREF, lambda s: s['functions'].update({f: 'c' * 32})), delta=d); self.assertEqual(rc, 0, out)
    def test_candidate_delta_unexpected_body(self):
        f = next(iter(FIX['functions'])); old = FIX['functions'][f]
        d = [{'path': 'functions/' + f, 'prod': json.dumps(old), 'staging': json.dumps('c' * 32), 'reason': 'name-guard', 'approved_by': 'unit'}]
        rc, _ = run(snap(PREF), snap(SREF, lambda s: s['functions'].update({f: 'd' * 32})), delta=d); self.assertEqual(rc, 1)

if __name__ == '__main__':
    unittest.main(verbosity=1)
