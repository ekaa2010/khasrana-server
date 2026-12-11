-- KHASRANA PARITY v4 COLLECTOR  (read-only; one query -> one JSON text)
-- Run in the Supabase SQL editor (or psql) on a project.  Replace the single
-- literal  __PROJECT_REF__  with the Supabase project ref you are connected to
-- (collect.sh does it).  The comparator rejects a snapshot whose ref is not the
-- one it was told to expect, so a wrong-project paste fails closed.
-- No row data is read except the allow-listed reference catalog (kh_econ.catalog)
-- and the *names/flags* of storage buckets.  No secrets.  No player data.
WITH
tabs AS (
  SELECT c.oid, n.nspname||'.'||c.relname AS fq, c.relkind, c.relrowsecurity, c.relforcerowsecurity,
         pg_get_userbyid(c.relowner) AS owner, c.reloptions::text AS opts, c.relpersistence, c.relreplident
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname IN ('public','kh_econ') AND c.relkind IN ('r','p','v','m','f')
),
cols AS (
  SELECT a.attrelid, jsonb_object_agg(a.attname, to_jsonb(md5((jsonb_build_object(
      'pos',a.attnum,'type',format_type(a.atttypid,a.atttypmod),'notnull',a.attnotnull,
      'default',pg_get_expr(d.adbin,d.adrelid),'identity',nullif(a.attidentity::text,''),
      'generated',nullif(a.attgenerated::text,''),'collation',nullif(a.attcollation::regcollation::text,'default'),
      'acl',(SELECT coalesce(jsonb_agg(e ORDER BY e),'[]'::jsonb) FROM (SELECT (CASE WHEN ax.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(ax.grantee) END)||':'||ax.privilege_type||CASE WHEN ax.is_grantable THEN '*' ELSE '' END AS e FROM aclexplode(a.attacl) ax WHERE ax.privilege_type<>'MAINTAIN') qx)))::text))) AS j
  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attnum>0 AND NOT a.attisdropped AND a.attrelid IN (SELECT oid FROM tabs) GROUP BY a.attrelid
),
cons AS (
  SELECT conrelid, jsonb_object_agg(conname, to_jsonb(md5((jsonb_build_object('type',contype::text,'def',pg_get_constraintdef(oid),
      'validated',convalidated,'deferrable',condeferrable,'deferred',condeferred))::text))) AS j
  FROM pg_constraint WHERE conrelid IN (SELECT oid FROM tabs) GROUP BY conrelid
),
idx AS (
  SELECT i.indrelid, jsonb_object_agg(ci.relname, to_jsonb(md5((jsonb_build_object('def',pg_get_indexdef(i.indexrelid),'valid',i.indisvalid,'unique',i.indisunique))::text))) AS j
  FROM pg_index i JOIN pg_class ci ON ci.oid=i.indexrelid WHERE i.indrelid IN (SELECT oid FROM tabs) GROUP BY i.indrelid
),
pol AS (
  SELECT polrelid, jsonb_object_agg(polname, to_jsonb(md5((jsonb_build_object('cmd',polcmd::text,'permissive',polpermissive,
      'roles',(SELECT coalesce(jsonb_agg(rn ORDER BY rn),'[]'::jsonb) FROM (SELECT CASE WHEN r=0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END AS rn FROM unnest(polroles) r) q),
      'using',pg_get_expr(polqual,polrelid),'check',pg_get_expr(polwithcheck,polrelid)))::text))) AS j
  FROM pg_policy WHERE polrelid IN (SELECT oid FROM tabs) GROUP BY polrelid
),
trg AS (
  SELECT tgrelid, jsonb_object_agg(tgname, to_jsonb(md5((jsonb_build_object('def',pg_get_triggerdef(oid),'enabled',tgenabled::text))::text))) AS j
  FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM tabs) GROUP BY tgrelid
),
tblgrants AS (   -- effective table privileges incl. PUBLIC and grant option, from the ACL itself
  SELECT t.oid, coalesce(jsonb_agg(jsonb_build_object('grantee',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
      'priv',x.privilege_type,'grantable',x.is_grantable) ORDER BY (CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END), x.privilege_type),'[]'::jsonb) AS j
  FROM tabs t LEFT JOIN LATERAL (SELECT * FROM aclexplode(coalesce((SELECT relacl FROM pg_class WHERE oid=t.oid),acldefault('r',(SELECT relowner FROM pg_class WHERE oid=t.oid)))) WHERE privilege_type<>'MAINTAIN') x ON true GROUP BY t.oid
),
tables_j AS (
  SELECT jsonb_object_agg(t.fq, jsonb_build_object('kind',t.relkind::text,'owner',t.owner,'rls_enabled',t.relrowsecurity,'rls_forced',t.relforcerowsecurity,
     'options',t.opts,'persistence',t.relpersistence::text,'replica_identity',t.relreplident::text,
     'columns',coalesce(cols.j,'{}'),'constraints',coalesce(cons.j,'{}'),'indexes',coalesce(idx.j,'{}'),
     'policies',coalesce(pol.j,'{}'),'triggers',coalesce(trg.j,'{}'),'grants',to_jsonb(md5((tg.j)::text)))) AS j
  FROM tabs t LEFT JOIN cols ON cols.attrelid=t.oid LEFT JOIN cons ON cons.conrelid=t.oid LEFT JOIN idx ON idx.indrelid=t.oid
  LEFT JOIN pol ON pol.polrelid=t.oid LEFT JOIN trg ON trg.tgrelid=t.oid LEFT JOIN tblgrants tg ON tg.oid=t.oid
),
funcs_j AS (
  SELECT jsonb_object_agg(n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')', to_jsonb(md5((jsonb_build_object(
     'owner',pg_get_userbyid(p.proowner),'secdef',p.prosecdef,'volatility',p.provolatile::text,'leakproof',p.proleakproof,
     'config',p.proconfig::text,'lang',(SELECT lanname FROM pg_language WHERE oid=p.prolang),'strict',p.proisstrict,
     'returns',pg_get_function_result(p.oid),'def_md5',md5(pg_get_functiondef(p.oid)),
     'exec',(SELECT coalesce(jsonb_agg(gn ORDER BY gn),'[]'::jsonb) FROM (SELECT CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END||CASE WHEN x.is_grantable THEN '+grant' ELSE '' END AS gn
             FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x WHERE x.privilege_type='EXECUTE') q)))::text))) AS j
  FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname IN ('public','kh_econ') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid=p.oid AND d.deptype='e')
),
seq_j AS (
  SELECT jsonb_object_agg(n.nspname||'.'||c.relname, to_jsonb(md5((jsonb_build_object('owner',pg_get_userbyid(c.relowner),'type',format_type(s.seqtypid,NULL),
     'start',s.seqstart,'inc',s.seqincrement,'min',s.seqmin,'max',s.seqmax,'cache',s.seqcache,'cycle',s.seqcycle,
     'owned_by',(SELECT ta.relname||'.'||a.attname||CASE WHEN d.deptype='i' THEN ' (identity)' ELSE '' END FROM pg_depend d JOIN pg_class ta ON ta.oid=d.refobjid JOIN pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid WHERE d.objid=c.oid AND d.refobjsubid>0 LIMIT 1),
     'acl',(SELECT coalesce(jsonb_agg(e ORDER BY e),'[]'::jsonb) FROM (SELECT (CASE WHEN ax.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(ax.grantee) END)||':'||ax.privilege_type||CASE WHEN ax.is_grantable THEN '*' ELSE '' END AS e FROM aclexplode(coalesce(c.relacl,acldefault('s',c.relowner))) ax WHERE ax.privilege_type<>'MAINTAIN') qx)))::text))) AS j
  FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','kh_econ')
),
types_j AS (
  SELECT jsonb_object_agg(n.nspname||'.'||t.typname, jsonb_build_object('kind',t.typtype::text,
     'enum',(SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid=t.oid))) AS j
  FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
  WHERE n.nspname IN ('public','kh_econ') AND t.typtype IN ('e','d') AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.reltype=t.oid)
),
schemas_j AS (
  SELECT jsonb_object_agg(nspname, jsonb_build_object('owner',pg_get_userbyid(nspowner),'acl',(SELECT coalesce(jsonb_agg(e ORDER BY e),'[]'::jsonb) FROM (SELECT (CASE WHEN ax.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(ax.grantee) END)||':'||ax.privilege_type||CASE WHEN ax.is_grantable THEN '*' ELSE '' END AS e FROM aclexplode(coalesce(nspacl,acldefault('n',nspowner))) ax WHERE ax.privilege_type<>'MAINTAIN') qx))) AS j
  FROM pg_namespace WHERE nspname IN ('public','kh_econ')
),
defacl_j AS (
  SELECT coalesce(jsonb_agg(jsonb_build_object('role',pg_get_userbyid(defaclrole),'schema',coalesce(defaclnamespace::regnamespace::text,'*'),'objtype',defaclobjtype::text,'acl',(SELECT coalesce(jsonb_agg(e ORDER BY e),'[]'::jsonb) FROM (SELECT (CASE WHEN ax.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(ax.grantee) END)||':'||ax.privilege_type||CASE WHEN ax.is_grantable THEN '*' ELSE '' END AS e FROM aclexplode(defaclacl) ax WHERE ax.privilege_type<>'MAINTAIN') qx)) ORDER BY pg_get_userbyid(defaclrole),defaclnamespace::regnamespace::text,defaclobjtype),'[]'::jsonb) AS j
  FROM pg_default_acl WHERE defaclnamespace IN ('public'::regnamespace,'kh_econ'::regnamespace)
),
ext_j AS (
  SELECT jsonb_object_agg(e.extname, jsonb_build_object('version',e.extversion,'schema',n.nspname)) AS j
  FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
),
pub_j AS (  -- realtime publication membership (which tables stream)
  SELECT coalesce(jsonb_agg(pubname||':'||schemaname||'.'||tablename ORDER BY pubname||':'||schemaname||'.'||tablename),'[]'::jsonb) AS j FROM pg_publication_tables
),
storage_j AS (  -- storage isolation: bucket flags + policies on storage.* (no object rows)
  SELECT jsonb_build_object(
   'buckets',(SELECT coalesce(jsonb_object_agg(id,jsonb_build_object('public',public,'size_limit',file_size_limit,'mime',allowed_mime_types)),'{}'::jsonb) FROM storage.buckets),
   'policies',(SELECT coalesce(jsonb_object_agg(tablename||'.'||policyname,jsonb_build_object('cmd',cmd,'permissive',permissive,'roles',roles::text,'using',qual,'check',with_check)),'{}'::jsonb) FROM pg_policies WHERE schemaname='storage')) AS j
),
plat_j AS (
  SELECT jsonb_build_object('schemas',(SELECT jsonb_object_agg(nspname, jsonb_build_object('owner',pg_get_userbyid(nspowner),'acl',(SELECT coalesce(jsonb_agg(e ORDER BY e),'[]'::jsonb) FROM (SELECT (CASE WHEN ax.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(ax.grantee) END)||':'||ax.privilege_type||CASE WHEN ax.is_grantable THEN '*' ELSE '' END AS e FROM aclexplode(coalesce(nspacl,acldefault('n',nspowner))) ax WHERE ax.privilege_type<>'MAINTAIN') qx))) FROM pg_namespace WHERE nspname IN ('storage','realtime','graphql_public')),
    'extensions',(SELECT j FROM ext_j),'publication',(SELECT j FROM pub_j),'storage',(SELECT j FROM storage_j)) AS j
),
seed_j AS (     -- the ONLY row data in the snapshot: the non-sensitive reference catalog
  SELECT CASE WHEN to_regclass('kh_econ.catalog') IS NULL THEN 'null'::jsonb
         ELSE (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY to_jsonb(c)::text),'[]'::jsonb) FROM kh_econ.catalog c) END AS j
),
mig_j AS (
  SELECT CASE WHEN to_regclass('supabase_migrations.schema_migrations') IS NULL THEN 'null'::jsonb
         ELSE (SELECT coalesce(jsonb_agg(version ORDER BY version),'[]'::jsonb) FROM supabase_migrations.schema_migrations) END AS j
),
final AS (
SELECT jsonb_build_object(
  'schema_version',4,
  'meta',jsonb_build_object('project_ref','__PROJECT_REF__','collected_at',to_char(now() AT TIME ZONE 'utc','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'server_version',current_setting('server_version'),'database',current_database(),'collector','collect-v4.sql'),
  'tables',(SELECT j FROM tables_j),'functions',(SELECT coalesce(j,'{}') FROM funcs_j),'sequences',(SELECT coalesce(j,'{}') FROM seq_j),
  'types',(SELECT coalesce(j,'{}') FROM types_j),'schemas',(SELECT j FROM schemas_j),'default_acl',(SELECT j FROM defacl_j),
  'platform',(SELECT j FROM plat_j),
  'seed_catalog',(SELECT j FROM seed_j),'migrations',(SELECT j FROM mig_j)
) AS o
)
SELECT (o || jsonb_build_object(
  'rollup',(SELECT jsonb_object_agg(k, md5((o->k)::text)) FROM jsonb_object_keys(o) k WHERE k NOT IN ('meta','migrations','schema_version')),
  'table_rollup',(SELECT jsonb_object_agg(key, md5(value::text)) FROM jsonb_each(o->'tables'))
))::text AS snapshot FROM final;
