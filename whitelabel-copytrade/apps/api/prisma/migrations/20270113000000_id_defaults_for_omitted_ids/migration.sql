-- # Responsibility: give four tables the `gen_random_uuid()` id default that schema.prisma already promises,
-- # because the API omits the id on insert and the column had no default.
--
-- How this was found: the `database` CI job's parity check (`prisma migrate diff --from-migrations … --to-schema-
-- datamodel …`) reported, for these tables, "Altered column `id` (default changed from `None` to
-- `Some(DbGenerated(Some("gen_random_uuid()")))`)" - the datamodel declares a default the database does not
-- have. That direction is the dangerous one, and it is not cosmetic: Prisma omits a column whose default it
-- knows about, so every insert through these models sends no `id` and Postgres rejects the row. Reproduced on
-- the seeded database before this migration:
--
--   INSERT INTO policy_acceptances (tenant_id, user_id, document, version, content_hash) SELECT …;
--   ERROR:  null value in column "id" of relation "policy_acceptances" violates not-null constraint
--
-- and the call sites are real money/compliance paths, each of them omitting the id by design:
--   apps/api/src/modules/billing/fee-schedule.service.ts:48          tx.feeScheduleVersion.create({ data: { … } })
--   apps/api/src/modules/billing/profit-share-statement.service.ts:133  tx.profitShareStatement.create({ data: { … } })
--   apps/api/src/modules/billing/profit-share-statement.service.ts:134  tx.profitShareStatementLine.createMany({ … })
--   apps/api/src/modules/compliance/policy-acceptance.service.ts:41     this.prisma.policyAcceptance.create({ data: { … } })
--
-- `SET DEFAULT` is idempotent (re-running sets the same default), touches no row and needs no backfill: the four
-- tables are empty wherever they are empty, and every existing row already carries an id.
ALTER TABLE "fee_schedule_versions"       ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "policy_acceptances"          ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "profit_share_statements"     ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "profit_share_statement_lines" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
