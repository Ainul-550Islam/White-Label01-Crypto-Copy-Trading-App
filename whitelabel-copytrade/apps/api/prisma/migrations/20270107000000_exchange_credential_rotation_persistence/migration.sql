-- Persistence for ExchangeCredentialRotation and the two TradingAccount columns it needs.
--
-- This migration did not exist. schema.prisma declared the model, prisma/rls/enable.sql and
-- prisma/rls/rls_coverage.json listed the table as tenant-protected, and the Part 11 policy
-- migration emitted a policy for it - but no migration ever created the table, the enum types or the
-- trading_accounts.credential_version / environment columns. Every unit test mocks Prisma, so
-- nothing noticed; what noticed was applying the chain to an empty PostgreSQL for the first time,
-- where 20270109000001_rls_policy_gap_close failed with
-- "relation exchange_credential_rotations does not exist".
--
-- The DDL below is prisma migrate diff (head database -> schema.prisma) restricted to the objects
-- that were genuinely absent. The rest of that diff is noise that must NOT be applied: it proposes
-- dropping the six SQL-only tables the RLS work adds on purpose (account_order_size_limits,
-- customer_deposit_address_issuances, the *_update_intents pair, ...) and re-creating 46 tenant
-- foreign keys under Prisma's naming, which would undo the database-level tenant guarantees. Only
-- forward-additive statements are taken.
--
-- RLS enablement is deliberately not done here: like every other tenant table, the policy is created
-- by the Part 11 migration and enablement stays a deployment step (prisma/rls/enable.sql).

-- CreateEnum
CREATE TYPE "ExchangeAccountEnvironment" AS ENUM ('LIVE', 'TESTNET', 'SANDBOX');

-- CreateEnum
CREATE TYPE "ExchangeCredentialRotationStatus" AS ENUM ('CANDIDATE_VERIFIED', 'CONFIRMED', 'CANCELLED', 'EXPIRED', 'SUPERSEDED');

-- AlterTable
ALTER TABLE "trading_accounts" ADD COLUMN     "credential_version" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "environment" "ExchangeAccountEnvironment" NOT NULL DEFAULT 'TESTNET';

-- CreateTable
CREATE TABLE "exchange_credential_rotations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "expected_credential_version" INTEGER NOT NULL,
    "credential_source" "CredentialSource" NOT NULL,
    "api_key_ciphertext" TEXT,
    "api_secret_ciphertext" TEXT,
    "passphrase_ciphertext" TEXT,
    "encrypted_data_key" TEXT,
    "encryption_key_id" VARCHAR(64),
    "api_key_blind_index" VARCHAR(64),
    "api_key_last_four" VARCHAR(4),
    "verified_permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "ExchangeCredentialRotationStatus" NOT NULL DEFAULT 'CANDIDATE_VERIFIED',
    "verified_at" TIMESTAMPTZ(6) NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "confirmed_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "exchange_credential_rotations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "exchange_credential_rotations_tenant_id_account_id_actor_id_idx" ON "exchange_credential_rotations"("tenant_id", "account_id", "actor_id", "status", "expires_at");

-- CreateIndex
CREATE INDEX "exchange_credential_rotations_tenant_id_expires_at_idx" ON "exchange_credential_rotations"("tenant_id", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "partner_attributions_idempotency_key_key" ON "partner_attributions"("idempotency_key");

-- CreateIndex
-- CreateIndex
-- CreateIndex
-- CreateIndex
CREATE INDEX "public_share_links_tenant_owner_idx" ON "public_share_links"("tenant_id", "owner_user_id");
-- AddForeignKey
ALTER TABLE "exchange_credential_rotations" ADD CONSTRAINT "exchange_credential_rotations_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "trading_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
