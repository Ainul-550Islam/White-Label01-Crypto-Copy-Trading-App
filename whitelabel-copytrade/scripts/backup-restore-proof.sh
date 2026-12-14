#!/usr/bin/env bash
# # Responsibility: proves that this stack's database can be dumped and restored without losing a row or unbalancing the ledger.
#
# What it does: takes a pg_dump of the running stack database, restores it into a scratch database on
# the same server, counts every table in both, and compares the two counts plus the ledger invariant
# (every transaction's entries sum to zero, in exact decimal strings). It writes an evidence JSON and
# prints, in its own output, the scope of what it proved.
#
# What it does NOT prove: a recovery-time objective, a point-in-time restore, a cross-region restore,
# or anything about production. Those need a rehearsal against production-shaped infrastructure and
# are the DR runner's subject (`scripts/dr-rehearsal.mjs`), which this script deliberately does not
# touch - that file's laws forbid it from executing commands, and adding a path around that law would
# be worse than having no proof at all.
#
# Requires: docker compose (the stack from scripts/e2e-stack.sh up), and psql inside the postgres
# container. Without Docker it exits 2 with a sentence saying so, which is what a machine that cannot
# run it should report - UNLESS BACKUP_PROOF_MODE=native, which runs the identical proof against a
# PostgreSQL reachable with the local client tools (NATIVE_DB / NATIVE_USER / PGHOST / PGPORT /
# NATIVE_PASSWORD). The proof logic - dump, restore into a scratch database, count every table, compare,
# check the ledger invariant - is the same code in both modes; only the way psql is invoked differs.
#
# The ledger half: entries are unsigned decimals, the sign comes from `entry_type` (DEBIT / CREDIT), and
# one double-entry posting shares `source_type` + `source_id`. That is the convention
# BillingLedgerService writes (`Debit CASH_RECEIVED / Credit CUSTOMER_RECEIVABLE`), so the grouping key is
# `source_type:source_id` and the signed amount is `+amount` for DEBIT, `-amount` for CREDIT.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.e2e.yml)
ENV_FILE="${E2E_ENV_FILE:-.env.e2e}"
MODE="${BACKUP_PROOF_MODE:-docker}"
DB="${POSTGRES_DB:-copytrade}"
OWNER="postgres"
SCRATCH="wlct_restore_proof"
EVIDENCE="${BACKUP_PROOF_EVIDENCE:-.e2e-run/backup-restore-evidence.json}"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

# Native mode: the same proof, no container. The database name and role are explicit rather than
# inherited, so a stray PGDATABASE in the operator's shell cannot point the proof at another database.
if [ "$MODE" = "native" ]; then
  DB="${NATIVE_DB:?set NATIVE_DB to the database to dump}"
  OWNER="${NATIVE_USER:?set NATIVE_USER to a role that can create the scratch database}"
  for tool in psql pg_dump; do
    command -v "$tool" >/dev/null 2>&1 || {
      echo "backup-restore-proof: NOT RUN - native mode needs $tool on PATH." >&2
      exit 2
    }
  done
elif ! command -v docker >/dev/null 2>&1; then
  echo "backup-restore-proof ausser Betrieb: docker is not installed, so there is no stack to dump." >&2
  echo "backup-restore-proof: NOT RUN (no Docker). Nothing was dumped, restored or compared." >&2
  echo "backup-restore-proof: a PostgreSQL you can reach with psql/pg_dump can be proved too - rerun with BACKUP_PROOF_MODE=native NATIVE_DB=... NATIVE_USER=..." >&2
  exit 2
fi

fail() {
  echo "backup-restore-proof: FAILED - $1" >&2
  exit 1
}

psql_owner() {
  if [ "$MODE" = "native" ]; then
    PGPASSWORD="${NATIVE_PASSWORD:-${PGPASSWORD:-}}" psql -v ON_ERROR_STOP=1 \
      -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" -U "$OWNER" "$@"
  else
    "${COMPOSE[@]}" --env-file "$ENV_FILE" exec -T postgres \
      env PGPASSWORD="${POSTGRES_PASSWORD:-}" psql -v ON_ERROR_STOP=1 -U "$OWNER" "$@"
  fi
}

pg_dump_to() {
  if [ "$MODE" = "native" ]; then
    PGPASSWORD="${NATIVE_PASSWORD:-${PGPASSWORD:-}}" pg_dump --no-owner --no-privileges \
      -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" -U "$OWNER" "$DB"
  else
    "${COMPOSE[@]}" --env-file "$ENV_FILE" exec -T postgres \
      env PGPASSWORD="${POSTGRES_PASSWORD:-}" pg_dump -U "$OWNER" --no-owner --no-privileges "$DB"
  fi
}

psql_restore_file() {
  if [ "$MODE" = "native" ]; then
    PGPASSWORD="${NATIVE_PASSWORD:-${PGPASSWORD:-}}" psql -v ON_ERROR_STOP=1 -q \
      -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" -U "$OWNER" -d "$1"
  else
    "${COMPOSE[@]}" --env-file "$ENV_FILE" exec -T postgres \
      env PGPASSWORD="${POSTGRES_PASSWORD:-}" psql -v ON_ERROR_STOP=1 -q -U "$OWNER" -d "$1"
  fi
}

echo "backup-restore-proof: 1/5 dumping $DB (mode: $MODE)"
pg_dump_to > "$WORKDIR/dump.sql" || fail "pg_dump produced an error"
[ -s "$WORKDIR/dump.sql" ] || fail "pg_dump produced an empty file"

echo "backup-restore-proof: 2/5 restoring into $SCRATCH"
psql_owner -d postgres -c "DROP DATABASE IF EXISTS $SCRATCH;" >/dev/null || fail "could not drop the scratch database"
psql_owner -d postgres -c "CREATE DATABASE $SCRATCH;" >/dev/null || fail "could not create the scratch database"
psql_restore_file "$SCRATCH" < "$WORKDIR/dump.sql" || fail "the restore reported an error"

echo "backup-restore-proof: 3/5 counting every table on both sides"
counts_query="select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name"
psql_owner -d "$DB" -At -c "$counts_query" > "$WORKDIR/tables.txt" || fail "could not list the source tables"
[ -s "$WORKDIR/tables.txt" ] || fail "the source database has no tables"

count_file() {
  local database="$1" output="$2"
  : > "$output"
  while IFS= read -r table; do
    [ -n "$table" ] || continue
    count="$(psql_owner -d "$database" -At -c "select count(*) from \"$table\"" 2>/dev/null)" || count="ERR"
    printf '%s\t%s\n' "$table" "$count" >> "$output"
  done < "$WORKDIR/tables.txt"
}
count_file "$DB" "$WORKDIR/before.tsv"
count_file "$SCRATCH" "$WORKDIR/after.tsv"
[ "$(wc -l < "$WORKDIR/before.tsv")" -eq "$(wc -l < "$WORKDIR/after.tsv")" ] || fail "the table lists differ in length"

# The ledger invariant needs the entries, and this script used to pass a file nothing ever wrote: the
# comparison then read zero entries and reported "ledger balanced over 0 entrie(s)", which is true and
# worthless. It is produced here, from the restored copy, and the evidence records how many rows it saw.
LEDGER_CHECKED=false
if psql_owner -d "$DB" -At -c "select to_regclass('public.billing_ledger_entries')" | grep -q billing_ledger_entries; then
  psql_owner -d "$SCRATCH" -At -F $'\t' -c "
    select source_type || ':' || source_id as transaction_id,
           case when entry_type = 'DEBIT' then amount else '-' || amount end as amount
    from billing_ledger_entries
    where status = 'POSTED'
    order by 1, id" > "$WORKDIR/ledger.tsv" || fail "could not read the ledger entries from the restored database"
  # A table that exists but holds no POSTED rows is the same nothing as a table that does not exist, and the
  # run that first exercised this script hit exactly that: 279 tables restored perfectly, and "ledger balanced
  # over 0 entrie(s)" printed next to it - a true sentence about an invariant nobody had tested. So the count,
  # not the table's existence, decides whether the ledger half counts as checked.
  ledger_entries="$(wc -l < "$WORKDIR/ledger.tsv" | tr -d ' ')"
  if [ "$ledger_entries" -gt 0 ]; then
    LEDGER_CHECKED=true
    echo "backup-restore-proof:     ledger: ${ledger_entries} posted entrie(s) grouped into $(cut -f1 "$WORKDIR/ledger.tsv" | sort -u | wc -l) posting(s)"
  else
    echo "backup-restore-proof:     ledger: billing_ledger_entries exists but holds no POSTED rows - the ledger invariant is NOT exercised by this run, and the evidence records ledgerChecked=false"
  fi
else
  : > "$WORKDIR/ledger.tsv"
  echo "backup-restore-proof:     ledger: this database has no billing_ledger_entries table - the ledger invariant is SKIPPED and the evidence says so"
fi
export LEDGER_CHECKED EVIDENCE_MODE="$MODE" DB_NAME="$DB"

echo "backup-restore-proof: 4/5 comparing counts and the ledger invariant"
node --input-type=module - "$WORKDIR/before.tsv" "$WORKDIR/after.tsv" "$WORKDIR/ledger.tsv" <<'NODE' || fail "the comparison found a difference"
import fs from 'node:fs';

import { compareCounts, ledgerImbalances } from './scripts/backup-compare.mjs';

const read = (file) => {
  const map = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const [table, count] = line.split('\t');
    map[table] = Number(count);
  }
  return map;
};
const before = read(process.argv[2]);
const after = read(process.argv[3]);
const countProblems = compareCounts(before, after);
const ledgerFile = process.argv[4];
const entries = fs.existsSync(ledgerFile)
  ? fs.readFileSync(ledgerFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => {
      const [transactionId, amount] = l.split('\t');
      return { transactionId, amount };
    })
  : [];
const ledgerProblems = ledgerImbalances(entries);
const problems = [...countProblems, ...ledgerProblems];
const evidence = {
  $scope: 'dump/restore integrity of this stack, not production RTO',
  mode: process.env.EVIDENCE_MODE ?? 'unknown',
  database: process.env.DB_NAME ?? null,
  tables: Object.keys(before).length,
  rows: Object.values(before).reduce((sum, n) => sum + n, 0),
  // `ledgerChecked: false` means the invariant was not exercised - either the database has no ledger table,
  // or it has one with no POSTED rows. Reporting that explicitly is the difference between "balanced" and
  // "not looked at"; the two states used to be indistinguishable in this file.
  ledgerChecked: process.env.LEDGER_CHECKED === 'true' && entries.length > 0,
  ledgerEntries: entries.length,
  problems,
  result: problems.length === 0 ? 'PASS' : 'FAIL',
};
fs.mkdirSync('.e2e-run', { recursive: true });
fs.writeFileSync(process.env.EVIDENCE_PATH ?? '.e2e-run/backup-restore-evidence.json', JSON.stringify(evidence, null, 2) + '\n');
for (const problem of problems) console.error(`backup-restore-proof: ${problem}`);
if (problems.length > 0) process.exit(1);
console.log(
  `backup-restore-proof: ${evidence.tables} table(s), ${evidence.rows} row(s) compared, ` +
    (evidence.ledgerChecked
      ? `ledger balanced over ${entries.length} entrie(s)`
      : 'ledger NOT checked (no POSTED ledger rows to check - see ledgerEntries above)'),
);
NODE

echo "backup-restore-proof: 5/5 cleaning the scratch database"
psql_owner -d postgres -c "DROP DATABASE IF EXISTS $SCRATCH;" >/dev/null || fail "could not drop the scratch database"

mkdir -p "$(dirname "$EVIDENCE")"
cp .e2e-run/backup-restore-evidence.json "$EVIDENCE" 2>/dev/null || true
echo "backup-restore-proof: PASS - scope: this stack's dump/restore integrity only; it says nothing about production RTO or point-in-time recovery."
