/**
 * Database seed.
 *
 * Idempotent by construction: every write is an upsert keyed on a natural
 * unique constraint, so the script can be run repeatedly against the same
 * database (local bootstrap, CI, a fresh staging environment) without creating
 * duplicates or resetting data that an operator has since changed.
 *
 * What it creates:
 *   1. the permission catalogue derived from the shared `Permission` enum;
 *   2. the platform-level system role templates;
 *   3. the platform tenant plus a tenant-scoped copy of the system roles;
 *   4. the feature flag definitions;
 *   5. the platform subscription plan catalogue;
 *   6. the initial super administrator.
 *
 * The super administrator's password is never hardcoded. It is read from
 * SEED_SUPER_ADMIN_PASSWORD; when that variable is absent the script generates
 * a strong random password, prints it once, and never stores it anywhere else.
 * A provided password must satisfy the same policy the API enforces on every
 * other password (`evaluatePassword` from @wlct/validation, minimum length from
 * PASSWORD_MIN_LENGTH), and it is checked before the first database write.
 */
import { PrismaClient, Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { createHmac, randomBytes } from 'node:crypto';
import {
  BillingInterval,
  PlanAudience,
  Permission,
  RoleScope,
  SYSTEM_ROLE_DEFINITIONS,
  SystemRole,
  TenantStatus,
} from '@wlct/shared-types';
import { FEATURE_FLAG_KEYS } from '@wlct/config';
import { DEFAULT_PASSWORD_POLICY, evaluatePassword } from '@wlct/validation';

const prisma = new PrismaClient();

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. Copy .env.example to .env and fill in every required value before seeding.`,
    );
  }
  return value;
}

/**
 * Blind index used for equality lookups on encrypted/­sensitive columns. Must
 * match the implementation in `packages/utils` so the API can find the row.
 */
function blindIndex(value: string): string {
  const key = Buffer.from(requireEnv('BLIND_INDEX_KEY_BASE64'), 'base64');
  return createHmac('sha256', key).update(value.trim().toLowerCase()).digest('hex');
}

function generatePassword(): string {
  // 32 random bytes rendered base64url: ~192 bits of entropy, no ambiguity.
  return randomBytes(32).toString('base64url');
}

/**
 * Placeholder credentials that must never reach a real database.
 *
 * `.env.example` ships a deliberately obvious value so the file is runnable out
 * of the box, and the most likely operator mistake is copying it to `.env` and
 * never touching it - which would leave a publicly documented password on the
 * super administrator. Seeding stops instead of silently accepting it.
 */
const PLACEHOLDER_PASSWORD_MARKERS = [
  'changeme',
  'change_me',
  'change-me',
  'password',
  'placeholder',
  'secret',
  'admin123',
];

function assertNotPlaceholder(name: string, value: string): void {
  const normalised = value.trim().toLowerCase();
  const looksLikePlaceholder = PLACEHOLDER_PASSWORD_MARKERS.some((marker) =>
    normalised.includes(marker),
  );

  if (looksLikePlaceholder) {
    throw new Error(
      `${name} still holds the placeholder value from .env.example. ` +
        'Set a real password, or unset the variable entirely and the seed will ' +
        'generate a strong one and print it once.',
    );
  }
}

/**
 * The password policy the API applies through PasswordService.evaluate():
 * DEFAULT_PASSWORD_POLICY with the minimum length taken from
 * PASSWORD_MIN_LENGTH (env schema default 12).
 *
 * Round 8 (Docker run): the seed only rejected the .env.example placeholder, so
 * any other non-empty value became the super administrator's password - even
 * six characters. The case that produced it is the one .env.example warns
 * about: an unquoted '#' makes dotenv-cli truncate the value, the seed hashes
 * the truncated password without complaint, and the operator's first login is
 * an inexplicable 401. The registration and password-change paths have always
 * enforced this policy; the seed was the only way around it.
 */
function passwordMinLength(): number {
  const configured = Number.parseInt(process.env.PASSWORD_MIN_LENGTH ?? '', 10);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_PASSWORD_POLICY.minLength;
}

function assertPasswordPolicy(name: string, value: string, email: string): void {
  const evaluation = evaluatePassword(
    value,
    { ...DEFAULT_PASSWORD_POLICY, minLength: passwordMinLength() },
    { email },
  );

  if (!evaluation.valid) {
    throw new Error(
      `${name} does not meet the password policy the API enforces: ` +
        `${evaluation.errors.join('; ')}. ` +
        "If the value in .env contains '#', wrap it in double quotes: dotenv treats an " +
        "unquoted '#' as the start of a comment and truncates the value (see the QUOTING " +
        'note in .env.example). Or unset the variable entirely and the seed will generate ' +
        'a strong password and print it once.',
    );
  }
}

/**
 * Checks the super administrator credentials before anything is written, so a
 * rejected password never leaves a half-seeded database behind.
 */
function assertSuperAdminCredentials(): void {
  const email = requireEnv('SEED_SUPER_ADMIN_EMAIL').trim().toLowerCase();
  const providedPassword = process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (providedPassword) {
    assertNotPlaceholder('SEED_SUPER_ADMIN_PASSWORD', providedPassword);
    assertPasswordPolicy('SEED_SUPER_ADMIN_PASSWORD', providedPassword, email);
  }
}

function describePermission(key: string): { resource: string; action: string; description: string } {
  if (key === Permission.ALL) {
    return {
      resource: '*',
      action: '*',
      description: 'Unrestricted access to every resource on the platform.',
    };
  }

  const [resource, action] = key.split(':');
  const readableResource = resource.replace(/_/g, ' ');
  const readableAction = action.replace(/_/g, ' ');

  return {
    resource,
    action,
    description: `Allows the holder to ${readableAction} ${readableResource} records.`,
  };
}

/**
 * Permissions that grant the ability to move money, change authorisation or
 * read regulated data. Flagged so the API can demand re-authentication before
 * they are granted to a role.
 */
const DANGEROUS_PERMISSIONS = new Set<string>([
  Permission.ALL,
  Permission.PLATFORM_MANAGE,
  Permission.PLATFORM_IMPERSONATE,
  Permission.TENANT_DELETE,
  Permission.TENANT_SUSPEND,
  Permission.USER_DELETE,
  Permission.USER_RESET_PASSWORD,
  Permission.USER_ASSIGN_ROLE,
  Permission.ROLE_CREATE,
  Permission.ROLE_UPDATE,
  Permission.ROLE_DELETE,
  Permission.PAYOUT_MANAGE,
  Permission.EXCHANGE_ACCOUNT_MANAGE,
  Permission.ORDER_MANAGE,
  Permission.KYC_REVIEW,
]);

// -----------------------------------------------------------------------------
// 1. Permission catalogue
// -----------------------------------------------------------------------------

async function seedPermissions(): Promise<Map<string, string>> {
  const keys = Object.values(Permission);
  const ids = new Map<string, string>();

  for (const key of keys) {
    const meta = describePermission(key);

    const permission = await prisma.permission.upsert({
      where: { key },
      create: {
        key,
        resource: meta.resource,
        action: meta.action,
        description: meta.description,
        isDangerous: DANGEROUS_PERMISSIONS.has(key),
      },
      update: {
        resource: meta.resource,
        action: meta.action,
        description: meta.description,
        isDangerous: DANGEROUS_PERMISSIONS.has(key),
      },
      select: { id: true, key: true },
    });

    ids.set(permission.key, permission.id);
  }

  console.log(`  permissions .......... ${ids.size}`);
  return ids;
}

// -----------------------------------------------------------------------------
// 2. Role templates (tenantId = null)
// -----------------------------------------------------------------------------

async function seedRoleTemplates(permissionIds: Map<string, string>): Promise<void> {
  for (const [index, definition] of SYSTEM_ROLE_DEFINITIONS.entries()) {
    // Prisma cannot express `null` inside a compound unique lookup, so the
    // platform-scoped templates (tenantId IS NULL) are matched explicitly.
    const existingTemplate = await prisma.role.findFirst({
      where: { tenantId: null, key: definition.key },
      select: { id: true },
    });

    const role = existingTemplate
      ? await prisma.role.update({
          where: { id: existingTemplate.id },
          data: {
            name: definition.name,
            description: definition.description,
            scope: definition.scope,
            isSystem: true,
            priority: (index + 1) * 10,
            deletedAt: null,
          },
          select: { id: true },
        })
      : await prisma.role.create({
          data: {
            tenantId: null,
            key: definition.key,
            name: definition.name,
            description: definition.description,
            scope: definition.scope,
            isSystem: true,
            isDefault: definition.key === SystemRole.FOLLOWER,
            priority: (index + 1) * 10,
          },
          select: { id: true },
        });

    // Re-project the permission set so template changes propagate on re-seed.
    await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });
    await prisma.rolePermission.createMany({
      data: definition.permissions
        .map((key) => permissionIds.get(key))
        .filter((id): id is string => Boolean(id))
        .map((permissionId) => ({ roleId: role.id, permissionId })),
      skipDuplicates: true,
    });
  }

  console.log(`  role templates ....... ${SYSTEM_ROLE_DEFINITIONS.length}`);
}

// -----------------------------------------------------------------------------
// 3. Platform tenant + its own copy of the tenant-scoped roles
// -----------------------------------------------------------------------------

async function seedPlatformTenant(permissionIds: Map<string, string>): Promise<string> {
  const slug = process.env.DEFAULT_TENANT_SLUG ?? 'platform';

  const tenant = await prisma.tenant.upsert({
    where: { slug },
    create: {
      slug,
      name: process.env.APP_NAME ?? 'Copy Trading Platform',
      legalName: null,
      status: TenantStatus.ACTIVE,
      contactEmail: requireEnv('SEED_SUPER_ADMIN_EMAIL'),
      defaultLocale: process.env.DEFAULT_LOCALE ?? 'en',
      supportedLocales: (process.env.SUPPORTED_LOCALES ?? 'en,es,ar,bn,tr').split(','),
      defaultCurrency: process.env.DEFAULT_CURRENCY ?? 'USD',
      supportedCurrencies: (process.env.SUPPORTED_CURRENCIES ?? 'USD').split(','),
      timezone: 'UTC',
      branding: {
        create: {
          appName: process.env.APP_NAME ?? 'Copy Trading Platform',
        },
      },
    },
    update: {
      status: TenantStatus.ACTIVE,
      deletedAt: null,
    },
    select: { id: true },
  });

  for (const definition of SYSTEM_ROLE_DEFINITIONS) {
    if (definition.scope !== RoleScope.TENANT) {
      continue;
    }

    const role = await prisma.role.upsert({
      where: { tenantId_key: { tenantId: tenant.id, key: definition.key } },
      create: {
        tenantId: tenant.id,
        key: definition.key,
        name: definition.name,
        description: definition.description,
        scope: definition.scope,
        isSystem: true,
        isDefault: definition.key === SystemRole.FOLLOWER,
      },
      update: { name: definition.name, description: definition.description, deletedAt: null },
      select: { id: true },
    });

    await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });
    await prisma.rolePermission.createMany({
      data: definition.permissions
        .map((key) => permissionIds.get(key))
        .filter((id): id is string => Boolean(id))
        .map((permissionId) => ({ roleId: role.id, permissionId })),
      skipDuplicates: true,
    });
  }

  console.log(`  platform tenant ...... ${slug}`);
  return tenant.id;
}

// -----------------------------------------------------------------------------
// 4. Feature flag definitions
// -----------------------------------------------------------------------------

interface FlagSeed {
  key: string;
  name: string;
  description: string;
  isGlobalDefault: boolean;
}

const FEATURE_FLAG_SEEDS: FlagSeed[] = [
  {
    key: FEATURE_FLAG_KEYS.COPY_TRADING,
    name: 'Copy trading',
    description: 'Followers can mirror a trader strategy. Requires exchange integration.',
    isGlobalDefault: false,
  },
  {
    key: FEATURE_FLAG_KEYS.SPOT_TRADING,
    name: 'Spot trading',
    description: 'Enables spot markets for the tenant.',
    isGlobalDefault: false,
  },
  {
    key: FEATURE_FLAG_KEYS.FUTURES_TRADING,
    name: 'Futures trading',
    description: 'Enables derivatives markets. Requires elevated risk controls.',
    isGlobalDefault: false,
  },
  {
    key: FEATURE_FLAG_KEYS.PAPER_TRADING,
    name: 'Paper trading',
    description: 'Simulated execution against live prices. Never touches an exchange.',
    isGlobalDefault: true,
  },
  {
    key: FEATURE_FLAG_KEYS.REFERRAL_PROGRAM,
    name: 'Referral programme',
    description: 'Referral codes and reward tracking.',
    isGlobalDefault: false,
  },
  {
    key: FEATURE_FLAG_KEYS.KYC_REQUIRED,
    name: 'Mandatory KYC',
    description: 'Blocks trading features until identity verification succeeds.',
    isGlobalDefault: true,
  },
  {
    key: FEATURE_FLAG_KEYS.TWO_FACTOR_MANDATORY,
    name: 'Mandatory two-factor authentication',
    description: 'Every user must enrol in 2FA before using the platform.',
    isGlobalDefault: false,
  },
  {
    key: FEATURE_FLAG_KEYS.PUBLIC_REGISTRATION,
    name: 'Public registration',
    description: 'Allows self-service sign-up. Disable for invitation-only brands.',
    isGlobalDefault: true,
  },
  {
    key: FEATURE_FLAG_KEYS.CUSTOM_DOMAIN,
    name: 'Custom domain',
    description: 'Lets the tenant serve the app from its own domain.',
    isGlobalDefault: false,
  },
  {
    key: FEATURE_FLAG_KEYS.MOBILE_APP,
    name: 'Mobile application',
    description: 'Enables the white-label mobile client for the tenant.',
    isGlobalDefault: true,
  },
  {
    key: FEATURE_FLAG_KEYS.ADVANCED_ANALYTICS,
    name: 'Advanced analytics',
    description: 'Extended performance reporting and attribution.',
    isGlobalDefault: false,
  },
  {
    key: FEATURE_FLAG_KEYS.WITHDRAWAL_NOTIFICATIONS,
    name: 'Withdrawal notifications',
    description: 'Alerts users when a withdrawal is detected on a linked account.',
    isGlobalDefault: true,
  },
];

async function seedFeatureFlags(tenantId: string): Promise<void> {
  for (const flag of FEATURE_FLAG_SEEDS) {
    const definition = await prisma.featureFlag.upsert({
      where: { key: flag.key },
      create: {
        key: flag.key,
        name: flag.name,
        description: flag.description,
        isGlobalDefault: flag.isGlobalDefault,
        rolloutPercentage: 100,
      },
      update: { name: flag.name, description: flag.description },
      select: { id: true },
    });

    await prisma.tenantFeatureFlag.upsert({
      where: { tenantId_featureFlagId: { tenantId, featureFlagId: definition.id } },
      create: { tenantId, featureFlagId: definition.id, enabled: flag.isGlobalDefault },
      update: {},
    });
  }

  console.log(`  feature flags ........ ${FEATURE_FLAG_SEEDS.length}`);
}

// -----------------------------------------------------------------------------
// 5. Platform plan catalogue
// -----------------------------------------------------------------------------

interface PlanSeed {
  code: string;
  name: string;
  description: string;
  price: string;
  interval: BillingInterval;
  trialDays: number;
  platformFeeBps: number;
  sortOrder: number;
  limits: Record<string, number | boolean | null>;
  features: string[];
}

// Machine-readable grants are deliberately not mixed into the marketing
// features displayed in the billing portal. These grant the ability to opt in;
// the tenant feature-flag defaults and risk checks still apply independently.
const COMMON_TENANT_FLAG_GRANTS: Record<string, boolean> = {
  tenant_flag_grant_copy_trading: true,
  tenant_flag_grant_spot_trading: true,
  tenant_flag_grant_paper_trading: true,
  tenant_flag_grant_referral_program: true,
  tenant_flag_grant_kyc_required: true,
  tenant_flag_grant_two_factor_mandatory: true,
  tenant_flag_grant_public_registration: true,
  tenant_flag_grant_mobile_app: true,
  tenant_flag_grant_withdrawal_notifications: true,
};

const PLAN_SEEDS: PlanSeed[] = [
  {
    code: 'starter',
    name: 'Starter',
    description: 'For a new brand validating its audience.',
    price: '149.000000',
    interval: BillingInterval.MONTHLY,
    trialDays: 14,
    platformFeeBps: 100,
    sortOrder: 10,
    limits: {
      ...COMMON_TENANT_FLAG_GRANTS,
      developer_applications: 1,
      developer_credentials_per_app: 2,
      developer_redirect_uris: 3,
      developer_webhook_subscriptions: 1,
      developer_webhook_endpoints_per_app: 1,
      developer_rate_burst_per_minute: 120,
      developer_rate_sustained_per_minute: 60,
      developer_pkce_required: 1,
      developer_feature_portfolio_read: true,
      developer_feature_webhooks: true,
      maxUsers: 250,
      maxTraders: 5,
      maxFollowersPerTrader: 100,
      maxExchangeAccountsPerUser: 1,
      maxCopySubscriptionsPerFollower: 2,
      maxApiRequestsPerMinute: 300,
      websocketConnections: 500,
      customDomain: false,
      whiteLabelMobileApp: false,
      prioritySupport: false,
    },
    features: ['Branded web app', 'Email support', 'Standard analytics'],
  },
  {
    code: 'growth',
    name: 'Growth',
    description: 'For an established brand scaling its trader roster.',
    price: '499.000000',
    interval: BillingInterval.MONTHLY,
    trialDays: 14,
    platformFeeBps: 75,
    sortOrder: 20,
    limits: {
      ...COMMON_TENANT_FLAG_GRANTS,
      tenant_flag_grant_custom_domain: true,
      tenant_flag_grant_advanced_analytics: true,
      developer_applications: 5,
      developer_credentials_per_app: 3,
      developer_redirect_uris: 5,
      developer_webhook_subscriptions: 5,
      developer_webhook_endpoints_per_app: 3,
      developer_rate_burst_per_minute: 300,
      developer_rate_sustained_per_minute: 120,
      developer_pkce_required: 1,
      developer_feature_portfolio_read: true,
      developer_feature_webhooks: true,
      maxUsers: 5000,
      maxTraders: 50,
      maxFollowersPerTrader: 1000,
      maxExchangeAccountsPerUser: 3,
      maxCopySubscriptionsPerFollower: 10,
      maxApiRequestsPerMinute: 1200,
      websocketConnections: 5000,
      customDomain: true,
      whiteLabelMobileApp: true,
      prioritySupport: false,
    },
    features: ['Custom domain', 'White-label mobile app', 'Advanced analytics'],
  },
  {
    code: 'enterprise',
    name: 'Enterprise',
    description: 'Unlimited scale with dedicated support and compliance tooling.',
    price: '2499.000000',
    interval: BillingInterval.MONTHLY,
    trialDays: 0,
    platformFeeBps: 50,
    sortOrder: 30,
    limits: {
      ...COMMON_TENANT_FLAG_GRANTS,
      tenant_flag_grant_custom_domain: true,
      tenant_flag_grant_advanced_analytics: true,
      developer_applications: 10,
      developer_credentials_per_app: 5,
      developer_redirect_uris: 10,
      developer_webhook_subscriptions: 20,
      developer_webhook_endpoints_per_app: 5,
      developer_rate_burst_per_minute: 600,
      developer_rate_sustained_per_minute: 120,
      developer_pkce_required: 1,
      developer_reactivation_review: 1,
      developer_feature_portfolio_read: true,
      developer_feature_webhooks: true,
      developer_feature_reporting: true,
      developer_feature_billing: true,
      maxUsers: null,
      maxTraders: null,
      maxFollowersPerTrader: null,
      maxExchangeAccountsPerUser: 10,
      maxCopySubscriptionsPerFollower: null,
      maxApiRequestsPerMinute: 6000,
      websocketConnections: 50000,
      customDomain: true,
      whiteLabelMobileApp: true,
      prioritySupport: true,
    },
    features: [
      'Unlimited users and traders',
      'Dedicated success manager',
      'Compliance exports',
      '99.9% uptime SLA',
    ],
  },
];

async function seedPlans(): Promise<void> {
  for (const plan of PLAN_SEEDS) {
    // Platform catalogue plans have `tenantId = null`, which a compound unique
    // lookup cannot express; match them explicitly instead.
    const existingPlan = await prisma.subscriptionPlan.findFirst({
      where: { tenantId: null, code: plan.code },
      select: { id: true, limits: true },
    });

    if (existingPlan) {
      await prisma.subscriptionPlan.update({
        where: { id: existingPlan.id },
        data: {
          name: plan.name,
          description: plan.description,
          price: new Prisma.Decimal(plan.price),
          limits: {
            ...plan.limits,
            ...(existingPlan.limits && typeof existingPlan.limits === 'object' && !Array.isArray(existingPlan.limits)
              ? existingPlan.limits : {}),
          } as Prisma.InputJsonValue,
          features: plan.features,
          sortOrder: plan.sortOrder,
          deletedAt: null,
        },
      });
    } else {
      await prisma.subscriptionPlan.create({
        data: {
          tenantId: null,
          code: plan.code,
          name: plan.name,
          description: plan.description,
          audience: PlanAudience.TENANT,
          price: new Prisma.Decimal(plan.price),
          currency: 'USD',
          interval: plan.interval,
          trialDays: plan.trialDays,
          platformFeeBps: plan.platformFeeBps,
          performanceFeeBps: 0,
          limits: plan.limits as Prisma.InputJsonValue,
          features: plan.features,
          isActive: true,
          sortOrder: plan.sortOrder,
        },
      });
    }
  }

  console.log(`  subscription plans ... ${PLAN_SEEDS.length}`);
}

// -----------------------------------------------------------------------------
// 6. Super administrator
// -----------------------------------------------------------------------------

async function seedSuperAdmin(tenantId: string): Promise<void> {
  const email = requireEnv('SEED_SUPER_ADMIN_EMAIL').trim().toLowerCase();
  const providedPassword = process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (providedPassword) {
    assertNotPlaceholder('SEED_SUPER_ADMIN_PASSWORD', providedPassword);
    assertPasswordPolicy('SEED_SUPER_ADMIN_PASSWORD', providedPassword, email);
  }
  const password = providedPassword ?? generatePassword();

  const existing = await prisma.user.findUnique({
    where: { tenantId_email: { tenantId, email } },
    select: { id: true },
  });

  const passwordHash = await argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: Number(process.env.ARGON2_MEMORY_COST ?? 65536),
    timeCost: Number(process.env.ARGON2_TIME_COST ?? 3),
    parallelism: Number(process.env.ARGON2_PARALLELISM ?? 4),
  });

  const user = existing
    ? await prisma.user.update({
        where: { id: existing.id },
        data: {
          status: 'ACTIVE',
          isPlatformUser: true,
          deletedAt: null,
          lockedUntil: null,
          failedLoginAttempts: 0,
          // The blind index is derived from BLIND_INDEX_KEY_BASE64, and a re-seed can run against a key
          // that has been rotated since the row was written (`gen-e2e-env.mjs` generates a fresh one on
          // every run). Leaving the old index behind produced an administrator that exists, is ACTIVE,
          // is a platform user, and cannot authenticate: login looks the account up by `emailIndex`, so
          // a stale one reads as INVALID_CREDENTIALS with nothing in the logs to explain it.
          email,
          emailIndex: blindIndex(email),
          // An existing administrator keeps their password unless one was supplied; re-seeding must not
          // silently reset a credential an operator is already using.
          ...(providedPassword ? { passwordHash, passwordChangedAt: new Date() } : {}),
        },
        select: { id: true },
      })
    : await prisma.user.create({
        data: {
          tenantId,
          email,
          emailIndex: blindIndex(email),
          passwordHash,
          status: 'ACTIVE',
          isPlatformUser: true,
          emailVerifiedAt: new Date(),
          passwordChangedAt: new Date(),
          profile: {
            create: {
              firstName: 'Platform',
              lastName: 'Administrator',
              displayName: 'Platform Administrator',
              locale: process.env.DEFAULT_LOCALE ?? 'en',
              preferredCurrency: process.env.DEFAULT_CURRENCY ?? 'USD',
              timezone: 'UTC',
            },
          },
        },
        select: { id: true },
      });

  const superAdminRole = await prisma.role.findFirst({
    where: { tenantId: null, key: SystemRole.SUPER_ADMIN },
    select: { id: true },
  });

  if (superAdminRole) {
    await prisma.userRole.upsert({
      where: { userId_roleId: { userId: user.id, roleId: superAdminRole.id } },
      create: { userId: user.id, roleId: superAdminRole.id, tenantId },
      update: {},
    });
  }

  console.log(`  super administrator .. ${email}`);

  if (!existing && !providedPassword) {
    console.log('');
    console.log('  ----------------------------------------------------------------');
    console.log('  A password was generated for the super administrator.');
    console.log('  It is shown once and is NOT stored anywhere in plaintext.');
    console.log('');
    console.log(`      email:    ${email}`);
    console.log(`      password: ${password}`);
    console.log('');
    console.log('  Store it in your password manager and rotate it after first use.');
    console.log('  ----------------------------------------------------------------');
    console.log('');
  }
}

// -----------------------------------------------------------------------------
// 7. End-to-end operator
// -----------------------------------------------------------------------------

/**
 * The second platform account, reserved for the admin suite.
 *
 * The suite has to prove that a real operator enrols a second factor and that a sensitive action is
 * refused without a step-up proof. It cannot prove that on the super administrator: the other suites
 * sign in as that account, and enrolling a factor on it would lock them out.
 *
 * No second factor is written here. Only the product can issue one (the secret is generated by
 * `beginSetup()` and sealed with the encryption key), so the account is created *without* one and
 * `scripts/enroll-e2e-operator.ts` enrols it through `POST /auth/two-factor/setup` + `/confirm`,
 * storing the secret it was handed. Seeding a TOTP secret here would mean generating crypto material
 * that the API never sees, and the suite would authenticate against a secret no authenticator holds.
 *
 * The fixture's second factor is re-set on every run, for the same reason its password is. The secret
 * is suite-owned state that lives in the environment overlay: `scripts/enroll-e2e-operator.ts` writes it
 * there, and `scripts/gen-e2e-env.mjs` mints fresh per-run secrets, so a rebuilt or regenerated overlay
 * loses it while the database keeps the enrolled account. What is left is an account that demands a
 * factor nobody holds - and nothing can clear it through the product, because `POST /auth/two-factor/
 * disable` is step-up gated on the factor itself. Measured on a rebuilt stack: `--enrol` refused with
 * "already requires a second factor but no E2E_ADMIN_TOTP_SECRET is stored" and told the reader to
 * re-seed, which before this change did not reset anything, so the instruction looped forever. The
 * reset below is the product's own `disable()` semantics (status DISABLED + disabledAt, recovery codes
 * deleted, `twoFactorEnabled` false) and it is scoped to this fixture account only.
 *
 * Absent `E2E_ADMIN_EMAIL`/`E2E_ADMIN_PASSWORD`, this is skipped and says so: a seed run outside the
 * E2E overlay must not create an extra privileged account.
 */
async function seedE2eOperator(tenantId: string): Promise<void> {
  const email = (process.env.E2E_ADMIN_EMAIL ?? '').trim().toLowerCase();
  const password = process.env.E2E_ADMIN_PASSWORD ?? '';

  if (email === '' || password === '') {
    console.log('  e2e operator ......... skipped (E2E_ADMIN_EMAIL/E2E_ADMIN_PASSWORD unset)');
    return;
  }

  assertPasswordPolicy('E2E_ADMIN_PASSWORD', password, email);

  const superAdminRole = await prisma.role.findFirst({
    where: { tenantId: null, key: SystemRole.SUPER_ADMIN },
    select: { id: true },
  });
  if (!superAdminRole) {
    throw new Error('the SUPER_ADMIN role template is missing; seedRoleTemplates() must run first');
  }

  const passwordHash = await argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: Number(process.env.ARGON2_MEMORY_COST ?? 65536),
    timeCost: Number(process.env.ARGON2_TIME_COST ?? 3),
    parallelism: Number(process.env.ARGON2_PARALLELISM ?? 4),
  });

  // The credential is re-derived from the environment on every run, so resetting it on an existing
  // row is the point: a re-seed must leave the account usable with the password the suite was told
  // to use. The second factor is reset below for the same reason - see the comment on this function.
  const attributes = {
    email,
    emailIndex: blindIndex(email),
    passwordHash,
    passwordChangedAt: new Date(),
    status: 'ACTIVE',
    isPlatformUser: true,
    emailVerifiedAt: new Date(),
    deletedAt: null,
    lockedUntil: null,
    failedLoginAttempts: 0,
  } as const;

  const existing = await prisma.user.findUnique({
    where: { tenantId_email: { tenantId, email } },
    select: { id: true },
  });

  const user = existing
    ? await prisma.user.update({ where: { id: existing.id }, data: { ...attributes }, select: { id: true } })
    : await prisma.user.create({
        data: {
          ...attributes,
          tenantId,
          profile: {
            create: {
              firstName: 'E2E',
              lastName: 'Operator',
              displayName: 'E2E Operator',
              locale: process.env.DEFAULT_LOCALE ?? 'en',
              preferredCurrency: process.env.DEFAULT_CURRENCY ?? 'USD',
              timezone: 'UTC',
            },
          },
        },
        select: { id: true },
      });

  await prisma.userRole.upsert({
    where: { userId_roleId: { userId: user.id, roleId: superAdminRole.id } },
    create: { userId: user.id, roleId: superAdminRole.id, tenantId },
    update: {},
  });

  // The same three writes the product's `TwoFactorService.disable()` performs, so the fixture is left in
  // exactly the state a user who turned their factor off would be in - not in a fourth state of our own.
  const clearedFactor = await prisma.twoFactorAuth.updateMany({
    where: { userId: user.id, status: { not: 'DISABLED' } },
    data: { status: 'DISABLED', disabledAt: new Date() },
  });
  await prisma.twoFactorRecoveryCode.deleteMany({ where: { userId: user.id } });
  await prisma.user.update({ where: { id: user.id }, data: { twoFactorEnabled: false } });

  console.log(
    clearedFactor.count > 0
      ? `  e2e operator ......... ${email} (second factor reset: the seeded secret is not in the environment)`
      : `  e2e operator ......... ${email}`,
  );
}

// -----------------------------------------------------------------------------
// Entrypoint
// -----------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('Seeding database...');

  assertSuperAdminCredentials();

  const permissionIds = await seedPermissions();
  await seedRoleTemplates(permissionIds);
  const tenantId = await seedPlatformTenant(permissionIds);
  await seedFeatureFlags(tenantId);
  await seedPlans();
  await seedSuperAdmin(tenantId);
  await seedE2eOperator(tenantId);

  console.log('Seed complete.');
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Seed failed: ${message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
