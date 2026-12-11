#!/usr/bin/env bash
# Clean-room reproducibility: schema (baseline-prod.sql) + non-sensitive reference seed + stubs -> snapshot -> comparator.
# Needs a local PostgreSQL (superuser) reachable through the standard PG* env vars.  No network, no secrets, no player data.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; OUT="${1:-$HERE/out}"; mkdir -p "$OUT"
psql_(){ psql -v ON_ERROR_STOP=1 -q "$@"; }
build(){ # name [extra.sql]
  psql_ -d postgres -c "drop database if exists $1" -c "create database $1 owner postgres"
  psql_ -d "$1" -f "$HERE/cleanroom-stubs.sql"
  psql_ -d "$1" -f "$HERE/baseline-prod.sql"
  psql_ -d "$1" -f "$HERE/seed-reference.sql"
  [ -n "${2:-}" ] && psql_ -d "$1" -f "$2" || true
}
collect(){ sed "s/__PROJECT_REF__/$2/" "$HERE/collect-v4.sql" | psql -v ON_ERROR_STOP=1 -At -d "$1" > "$3"; }
build khcr_a; build khcr_b "${MIGRATION:-}"
collect khcr_a cleanrooma0000000000 "$OUT/a.json"; collect khcr_b cleanroomb0000000000 "$OUT/b.json"
echo "[clean room] A vs B (no migration) must be identical:"
[ -z "${MIGRATION:-}" ] && python3 "$HERE/compare4.py" "$OUT/a.json" "$OUT/b.json" --prod-ref cleanrooma0000000000 --staging-ref cleanroomb0000000000 --scope app
echo "[clean room] snapshots in $OUT"
