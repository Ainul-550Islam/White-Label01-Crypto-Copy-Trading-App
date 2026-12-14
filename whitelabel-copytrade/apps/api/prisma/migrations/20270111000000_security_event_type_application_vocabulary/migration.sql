-- The application's `SecurityEventType` is wider than the database enum.
--
-- `security-event.service.ts` records twenty-one event names - sign-in outcomes, MFA, API key lifecycle,
-- session and device events, policy changes - and the enum in `schema.prisma` carried only the ten threat
-- types. Every event outside those ten therefore failed `securityEvent.create()` with "Invalid value for
-- argument `type`. Expected SecurityEventType", and the failure was invisible in most callers because
-- they record it in a try/catch and move on. One caller did not: `ApiKeyService.createApiKey()` recorded
-- API_KEY_CREATED inside the same request, so `POST /v1/security/api-keys` stored the key, then answered
-- 400 with a generic "invalid parameters" - a key created and never handed to its owner, and no
-- security-audit row to say so.
--
-- Adding the values is additive and idempotent: no row is rewritten, no column changes, and any existing
-- value keeps its place in the type. `IF NOT EXISTS` makes the migration safe to re-run against an
-- environment that already has some of them.
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'LOGIN_SUCCESS';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'LOGIN_FAILURE';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'LOGOUT';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'MFA_REQUIRED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'MFA_SUCCESS';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'MFA_FAILURE';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'SSO_LOGIN_STARTED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'SSO_LOGIN_SUCCESS';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'SSO_LOGIN_FAILURE';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'API_KEY_CREATED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'API_KEY_ROTATED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'API_KEY_REVOKED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'SESSION_CREATED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'SESSION_REVOKED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'SESSION_SUSPICIOUS';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'DEVICE_REGISTERED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'DEVICE_TRUSTED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'DEVICE_REVOKED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'SECURITY_POLICY_CHANGED';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'PRIVILEGED_ACTION';
ALTER TYPE "SecurityEventType" ADD VALUE IF NOT EXISTS 'SECURITY_ALERT';
