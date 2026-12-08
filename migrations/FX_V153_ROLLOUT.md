# v153 independent paid reactions — release gate

Reference: v152 staging front cf2433d1 and staging server f76a698d. No changes to either live branch until the following gates pass.

- Confirm the intended **staging** project is mmunbtxyttpywkqidrhn, not production.
- Inspect deployed kh_econ.catalog, inventory, RPC definitions and permissions. Compare to the original Economy V1 SQL. Verify 10 base prices and discounts, and that buy/consume validate catalog dynamically.
- Apply fx-independent-stock-v153.sql in staging. The transaction only inserts missing product rows at the same base prices. It does not alter wallet, ledger, stock, or existing RPCs. Existing shared stock remains on existing cinematic SKU; classic stock starts at zero unless already independently bought. Historical stock cannot reliably be attributed to a particular visual edition.
- Verify all 18 SKUs and the 8 classic prices. Re-run migration to confirm idempotency. Test using a dedicated test account: purchase 1 and 5 classic items; test price, stock, repeat same request, insufficient coins, CPU consumption, online target/echo, exhausted stock, and check existing stock and balances. Verify older clients' paid FX operations fail closed.
- Deploy candidate backend first, then candidate client. Verify v153 cache, both online and CPU flows, card alignment and deal sequence. Keep existing v152 live until DB access and migration verification are confirmed. Payments stay disabled.
- Rollback: if no new classic purchases have occurred, revert app code; leave the additive catalog entries intact. After purchases, do not remove catalog/stock or revert to shared stock that would hide paid classic items. Restore a compatible independent-stock release, preserving all inventories.
- Production remains v140 until a separate verified production economy migration, load/restart/online QA, and final release approval. Never point production at staging DB.
