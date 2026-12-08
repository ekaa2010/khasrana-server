-- v153. Additive, idempotent staging migration. Verify deployed schema first.
-- Existing stock remains on its existing SKU; NEVER copy or change inventory.
-- Deploy DB -> v153 staging backend -> v153 client. Do not run in production
-- without separate rollout approval and a verified production economy schema.
BEGIN;
LOCK TABLE kh_econ.catalog IN SHARE ROW EXCLUSIVE MODE;
DO $migration$
DECLARE
  expected record;
BEGIN
  IF to_regprocedure('public.kh_econ_core(text,uuid,text,jsonb)') IS NULL
    OR to_regprocedure('public.kh_econ_snapshot(uuid)') IS NULL THEN
    RAISE EXCEPTION 'ECONOMY_SCHEMA_MISSING';
  END IF;
  FOR expected IN SELECT * FROM (VALUES
    ('hearts',5),('punch',10),('tomato',10),('freeze',15),
    ('wave',15),('chicken',15),('bomb',20),('dragon',25)
  ) AS fx(sku,price)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM kh_econ.catalog c
      WHERE c.sku=expected.sku AND c.price=expected.price AND c.kind='use') THEN
      RAISE EXCEPTION 'FX_BASE_CATALOG_MISMATCH: %',expected.sku;
    END IF;
    INSERT INTO kh_econ.catalog(sku,price,kind)
      VALUES ('classic_'||expected.sku,expected.price,'use')
      ON CONFLICT(sku) DO NOTHING;
    IF NOT EXISTS (SELECT 1 FROM kh_econ.catalog c
      WHERE c.sku='classic_'||expected.sku AND c.price=expected.price AND c.kind='use') THEN
      RAISE EXCEPTION 'FX_CLASSIC_CATALOG_MISMATCH: %',expected.sku;
    END IF;
  END LOOP;
END;
$migration$;
COMMIT;
