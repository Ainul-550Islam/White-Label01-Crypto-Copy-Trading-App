// # Responsibility: create Stripe payment sessions, retrieve provider state, and verify callbacks without exposing secrets.
import { Injectable, Logger } from '@nestjs/common';
import { PaymentProvider, PaymentStatus, TransactionState, PaymentMethodType } from './payment.types';
import type {
  IPaymentProvider,
  CreateCheckoutInput,
  CreateCheckoutResult,
  RetrievePaymentInput,
  VerifyWebhookInput,
  VerifyWebhookResult,
  NormalizeEventInput,
  ProviderCapabilities,
} from './payment-provider.interface';
import type { NormalizedPaymentResult, PaymentAmount } from './payment.types';
import { WebhookEventCategory } from './webhook.types';
import type { NormalizedWebhookEvent } from './webhook.types';
import { BillingInterval } from '@wlct/shared-types';
import type Stripe from 'stripe';
import { PaymentConfigService, STRIPE_API_VERSION } from './payment.config';
import { Decimal } from '../../../common/decimal-string';
import { AppException } from '../../../common/errors/app.exception';
import { ErrorCode } from '@wlct/shared-types';

/**
 * Real Stripe integration adapter.
 *
 * Implements the common provider contract for Stripe:
 *  - Checkout/session creation using canonical plan price from billing catalog
 *  - Payment state retrieval
 *  - Webhook signature verification using Stripe's official method
 *  - Event normalization into internal payment states
 *  - Status mapping
 *
 * Never stores raw card numbers, CVV, or secrets in logs.
 * Never exposes provider secrets through API responses.
 */

/**
 * The subset of a Stripe Checkout Session / PaymentIntent that this adapter reads.
 *
 * Stripe returns both resource kinds from the same retrieval path, so the adapter narrows them into one
 * view instead of reaching for `any`: every field below exists on at least one of the two resources, and
 * nothing outside this list is trusted. Anything a webhook delivers is narrowed with {@link readStripeEvent}
 * before it is read at all.
 */
interface StripeObjectView {
  id: string;
  object?: string;
  status?: string | null;
  amount?: number | null;
  amount_total?: number | null;
  currency?: string | null;
  created?: number;
  url?: string | null;
  payment_intent?: string | { id?: string } | null;
  customer?: string | { id?: string } | null;
  client_reference_id?: string | null;
  success_url?: string | null;
  cancel_url?: string | null;
  metadata?: Record<string, string | undefined> | null;
  refunded?: boolean;
  payment_status?: string | null;
}

/** A Stripe event envelope, narrowed to the envelope and object fields the adapter reads. */
interface StripeEventView {
  id: string;
  type: string;
  created?: number;
  data?: { object?: StripeObjectView };
}

const STRIPE_SECRET_FIELDS = ['client_secret', 'card', 'source', 'payment_method'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Expand a Stripe id-or-expanded-object field into its id, or `undefined` when Stripe sent neither. */
function providerId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.length > 0 ? value : undefined;
  }
  if (isRecord(value) && typeof value.id === 'string' && value.id.length > 0) {
    return value.id;
  }
  return undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Narrow one Stripe resource (session, payment intent, or an event's `data.object`) into a view. */
function readStripeObject(value: unknown): StripeObjectView | undefined {
  if (!isRecord(value) || typeof value.id !== 'string') {
    return undefined;
  }
  return value as unknown as StripeObjectView;
}

/**
 * Narrow a webhook payload into an event envelope.
 *
 * The payload arrives as `unknown` from the raw request body, so the id and type are checked rather than
 * assumed - a malformed body must fail as a validation error, not as a `TypeError` on `rawEvent.data.object`.
 */
function readStripeEvent(value: unknown): StripeEventView {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.type !== 'string') {
    throw new AppException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Invalid Stripe event structure',
    });
  }
  const data = isRecord(value.data) ? value.data : undefined;
  return {
    id: value.id,
    type: value.type,
    created: typeof value.created === 'number' ? value.created : undefined,
    data: data === undefined ? undefined : { object: readStripeObject(data.object) },
  };
}

/** Map a stored/provider interval string onto the canonical enum, rejecting anything unrecognized. */
function toBillingInterval(value: unknown): BillingInterval | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  return Object.values(BillingInterval).find((interval) => interval === value);
}

@Injectable()
export class StripeAdapter implements IPaymentProvider {
  private readonly logger = new Logger(StripeAdapter.name);
  readonly provider = PaymentProvider.STRIPE;

  readonly capabilities: ProviderCapabilities = {
    supportsCheckout: true,
    supportsPaymentIntents: true,
    supportsRefunds: true,
    supportsPartialRefunds: true,
    supportsWebhooks: true,
    supportsRecurring: true,
    supportsCrypto: false,
    supportedCurrencies: ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD'],
  };

  constructor(private readonly config: PaymentConfigService) {}

  async createCheckout(input: CreateCheckoutInput): Promise<CreateCheckoutResult> {
    this.validateCheckoutInput(input);
    const amountInMinorUnits = this.parseAmountToMinorUnits(input.price, input.currency);

    const stripeSecretKey = this.config.getStripeSecretKey();

    // Use dynamic import to avoid hard dependency if stripe not installed
    // In production, stripe SDK should be installed: npm install stripe
    let stripe: InstanceType<typeof Stripe>;
    try {
      const Stripe = await this.loadStripeSdk();
      stripe = new Stripe(stripeSecretKey, {
        apiVersion: this.config.stripe?.apiVersion || STRIPE_API_VERSION,
        maxNetworkRetries: this.config.stripe?.maxNetworkRetries || 2,
        timeout: this.config.stripe?.timeoutMs || 30000,
      });
    } catch (error) {
      this.logger.error(`Failed to load Stripe SDK: ${(error as Error).message}`);
      throw new AppException({
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: 'Stripe SDK not available',
      });
    }

    try {
      // input.price comes from the canonical billing plan catalog and has been exactly scaled above.
      const sessionParams: Stripe.Checkout.SessionCreateParams = {
        payment_method_types: ['card'],
        line_items: [
          {
            price_data: {
              currency: input.currency.toLowerCase(),
              product_data: {
                name: input.planName,
                description: `Subscription to ${input.planName} - ${input.interval}`,
                metadata: {
                  planId: input.planId,
                  planCode: input.planCode,
                  tenantId: input.tenantId,
                },
              },
              unit_amount: amountInMinorUnits,
              recurring: input.interval !== 'LIFETIME' ? {
                interval: this.mapIntervalToStripeInterval(input.interval),
              } : undefined,
            },
            quantity: 1,
          },
        ],
        mode: input.interval === 'LIFETIME' ? 'payment' : 'subscription',
        success_url: this.buildSuccessUrl(input.successUrl, '{CHECKOUT_SESSION_ID}'),
        cancel_url: input.cancelUrl,
        client_reference_id: input.references.orderId || input.idempotencyKey,
        metadata: {
          tenantId: input.tenantId,
          planId: input.planId,
          planCode: input.planCode,
          subscriptionId: input.subscriptionId || '',
          userId: input.userId || '',
          idempotencyKey: input.idempotencyKey,
          orderId: input.references.orderId || '',
        },
        customer_email: undefined,
        expires_at: Math.floor(Date.now() / 1000) + this.config.checkout.expirationMinutes * 60,
      };

      // Idempotency key passed via header
      const session = await stripe.checkout.sessions.create(sessionParams, {
        idempotencyKey: input.idempotencyKey,
      });

      if (session.url === null) {
        throw new AppException({
          code: ErrorCode.SERVICE_UNAVAILABLE,
          message: 'Stripe returned a checkout session without a hosted URL',
          context: { provider: PaymentProvider.STRIPE, planId: input.planId },
        });
      }

      this.logger.log(`Stripe checkout session created: ${session.id} for tenant ${input.tenantId}, plan ${input.planCode}`);

      return {
        providerCheckoutId: session.id,
        providerSessionId: session.id,
        providerPaymentId: providerId(session.payment_intent) ?? session.id,
        providerCustomerId: providerId(session.customer),
        checkoutUrl: session.url,
        expiresAt: session.expires_at ? new Date(session.expires_at * 1000) : undefined,
        rawResponse: this.sanitizeRawResponse(session),
      };
    } catch (error) {
      if (error instanceof AppException) {
        throw error;
      }
      this.logger.error(`Stripe checkout creation failed for tenant ${input.tenantId}: ${(error as Error).message}`);
      throw new AppException({
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: 'Failed to create Stripe checkout session',
        context: { provider: PaymentProvider.STRIPE, planId: input.planId },
      });
    }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<NormalizedPaymentResult> {
    const stripeSecretKey = this.config.getStripeSecretKey();
    let stripe: InstanceType<typeof Stripe>;
    try {
      const Stripe = await this.loadStripeSdk();
      stripe = new Stripe(stripeSecretKey, {
        apiVersion: this.config.stripe?.apiVersion || STRIPE_API_VERSION,
      });
    } catch {
      throw new AppException({
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: 'Stripe SDK not available',
      });
    }

    try {
      let stripeObject: StripeObjectView;
      let objectType: 'session' | 'payment_intent' = 'session';

      const checkoutId = input.providerSessionId ?? input.providerCheckoutId;

      if (checkoutId !== undefined) {
        const session = await stripe.checkout.sessions.retrieve(checkoutId);
        stripeObject = readStripeObject(session) ?? { id: session.id };
        objectType = 'session';
      } else if (input.providerPaymentId !== undefined) {
        const paymentId = input.providerPaymentId;
        try {
          const intent = await stripe.paymentIntents.retrieve(paymentId);
          stripeObject = readStripeObject(intent) ?? { id: intent.id };
          objectType = 'payment_intent';
        } catch {
          // Not a PaymentIntent id - Stripe checkouts are retrieved by session id, so fall back to one.
          const session = await stripe.checkout.sessions.retrieve(paymentId);
          stripeObject = readStripeObject(session) ?? { id: session.id };
          objectType = 'session';
        }
      } else {
        throw new AppException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Provider payment ID or checkout ID required',
        });
      }

      return this.normalizeStripeObjectToPaymentResult(stripeObject, objectType);
    } catch (error) {
      if (error instanceof AppException) {
        throw error;
      }
      this.logger.error(`Stripe payment retrieval failed: ${(error as Error).message}`);
      throw new AppException({
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: 'Failed to retrieve Stripe payment',
      });
    }
  }

  async verifyWebhookSignature(input: VerifyWebhookInput): Promise<VerifyWebhookResult> {
    try {
      const webhookSecret = this.config.getStripeWebhookSecret();
      const rawBody = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8');

      let stripe: InstanceType<typeof Stripe>;
      try {
        const Stripe = await this.loadStripeSdk();
        stripe = new Stripe(this.config.getStripeSecretKey(), {
          apiVersion: this.config.stripe?.apiVersion || STRIPE_API_VERSION,
        });
      } catch {
        return {
          verified: false,
          failureReason: 'Stripe SDK not available',
        };
      }

      const event = stripe.webhooks.constructEvent(rawBody, input.signature, webhookSecret);

      return {
        verified: true,
        eventId: event.id,
        eventType: event.type,
        rawEvent: event,
      };
    } catch (error) {
      this.logger.warn(`Stripe webhook signature verification failed: ${(error as Error).message}`);
      return {
        verified: false,
        failureReason: (error as Error).message,
      };
    }
  }

  async normalizeWebhookEvent(input: NormalizeEventInput): Promise<NormalizedWebhookEvent> {
    const rawEvent = readStripeEvent(input.rawEvent);
    const eventObject = rawEvent.data?.object;
    const eventCategory = this.mapStripeEventToCategory(rawEvent.type);
    const paymentStatus = this.mapStripeEventToPaymentStatus(rawEvent.type, eventObject);
    const amountTotal = eventObject?.amount_total;
    const amount = amountTotal === null || amountTotal === undefined
      ? undefined
      : {
          amount: stripeMinorUnitsToDecimalString(amountTotal, eventObject?.currency),
          currency: normalizeStripeCurrency(eventObject?.currency),
          amountInSmallestUnit: stripeMinorUnitNumber(amountTotal),
        };

    return {
      provider: PaymentProvider.STRIPE,
      providerEventId: rawEvent.id,
      eventType: rawEvent.type,
      eventCategory,
      paymentStatus,
      providerPaymentId: providerId(eventObject?.payment_intent) ?? eventObject?.id,
      providerCheckoutId: eventObject?.id,
      providerSessionId: rawEvent.type.includes('checkout') ? eventObject?.id : undefined,
      amount,
      metadata: {
        tenantId: eventObject?.metadata?.tenantId,
        planId: eventObject?.metadata?.planId,
        subscriptionId: eventObject?.metadata?.subscriptionId,
        idempotencyKey: eventObject?.metadata?.idempotencyKey,
      },
      rawEvent: this.sanitizeRawResponse(rawEvent),
      receivedAt: new Date(),
      providerCreatedAt: rawEvent.created !== undefined && Number.isSafeInteger(rawEvent.created)
        ? new Date(rawEvent.created * 1000)
        : null,
    };
  }

  mapProviderStatusToInternalStatus(providerStatus: string | null | undefined): PaymentStatus {
    const statusMap: Record<string, PaymentStatus> = {
      'open': PaymentStatus.PENDING,
      'complete': PaymentStatus.SUCCEEDED,
      'expired': PaymentStatus.EXPIRED,
      'requires_payment_method': PaymentStatus.PENDING,
      'requires_confirmation': PaymentStatus.PENDING,
      'requires_action': PaymentStatus.PENDING,
      'processing': PaymentStatus.PROCESSING,
      'requires_capture': PaymentStatus.PROCESSING,
      'canceled': PaymentStatus.CANCELLED,
      'succeeded': PaymentStatus.SUCCEEDED,
      'failed': PaymentStatus.FAILED,
      'refunded': PaymentStatus.REFUNDED,
      'partially_refunded': PaymentStatus.PARTIALLY_REFUNDED,
    };

    const key = providerStatus?.toLowerCase();
    return (key === undefined ? undefined : statusMap[key]) ?? PaymentStatus.UNKNOWN;
  }

  mapProviderStatusToTransactionState(providerStatus: string | null | undefined): TransactionState {
    const stateMap: Record<string, TransactionState> = {
      'open': TransactionState.INITIALIZED,
      'complete': TransactionState.CAPTURED,
      'expired': TransactionState.FAILED,
      'requires_payment_method': TransactionState.INITIALIZED,
      'requires_confirmation': TransactionState.INITIALIZED,
      'requires_action': TransactionState.INITIALIZED,
      'processing': TransactionState.AUTHORIZED,
      'requires_capture': TransactionState.AUTHORIZED,
      'canceled': TransactionState.VOIDED,
      'succeeded': TransactionState.CAPTURED,
      'failed': TransactionState.FAILED,
      'refunded': TransactionState.REFUNDED,
      'partially_refunded': TransactionState.REFUNDED,
    };

    const key = providerStatus?.toLowerCase();
    return (key === undefined ? undefined : stateMap[key]) ?? TransactionState.FAILED;
  }

  private validateCheckoutInput(input: CreateCheckoutInput): void {
    if (!input.planId) {
      throw new AppException({ code: ErrorCode.VALIDATION_ERROR, message: 'Plan ID required' });
    }
    if (!input.tenantId) {
      throw new AppException({ code: ErrorCode.VALIDATION_ERROR, message: 'Tenant ID required' });
    }
    if (!input.price) {
      throw new AppException({ code: ErrorCode.VALIDATION_ERROR, message: 'Plan price required - must come from catalog' });
    }
    if (!input.idempotencyKey) {
      throw new AppException({ code: ErrorCode.VALIDATION_ERROR, message: 'Idempotency key required' });
    }
  }

  private parseAmountToMinorUnits(price: string, currency: string): number {
    try {
      return stripeDecimalToMinorUnits(price, currency);
    } catch {
      throw new AppException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Price must be a non-negative exact decimal representable in the currency minor unit',
      });
    }
  }

  private mapIntervalToStripeInterval(interval: string): 'day' | 'week' | 'month' | 'year' {
    switch (interval?.toUpperCase()) {
      case 'MONTHLY':
        return 'month';
      case 'QUARTERLY':
        return 'month';
      case 'YEARLY':
      case 'ANNUAL':
        return 'year';
      case 'LIFETIME':
        return 'year';
      default:
        return 'month';
    }
  }

  private buildSuccessUrl(baseUrl: string, sessionIdPlaceholder: string): string {
    if (baseUrl.includes('{CHECKOUT_SESSION_ID}')) {
      return baseUrl.replace('{CHECKOUT_SESSION_ID}', sessionIdPlaceholder);
    }
    const separator = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${separator}session_id=${sessionIdPlaceholder}`;
  }

  private mapStripeEventToCategory(eventType: string): WebhookEventCategory {
    if (eventType.includes('checkout.session.completed') || eventType.includes('payment_intent.succeeded')) {
      return WebhookEventCategory.PAYMENT_SUCCEEDED;
    }
    if (eventType.includes('checkout.session.expired') || eventType.includes('payment_intent.payment_failed')) {
      return WebhookEventCategory.PAYMENT_FAILED;
    }
    if (eventType.includes('charge.refunded')) {
      return WebhookEventCategory.PAYMENT_REFUNDED;
    }
    if (eventType.includes('checkout.session.async_payment_succeeded')) {
      return WebhookEventCategory.PAYMENT_SUCCEEDED;
    }
    if (eventType.includes('checkout.session.async_payment_failed')) {
      return WebhookEventCategory.PAYMENT_FAILED;
    }
    return WebhookEventCategory.PAYMENT_PENDING;
  }

  private mapStripeEventToPaymentStatus(eventType: string, object: StripeObjectView | undefined): PaymentStatus {
    if (eventType === 'checkout.session.completed') {
      const paymentStatus = object?.payment_status;
      if (paymentStatus === 'paid' || paymentStatus === 'no_payment_required') {
        return PaymentStatus.SUCCEEDED;
      }
      return PaymentStatus.PENDING;
    }
    if (eventType === 'checkout.session.expired') {
      return PaymentStatus.EXPIRED;
    }
    if (eventType === 'payment_intent.succeeded') {
      return PaymentStatus.SUCCEEDED;
    }
    if (eventType === 'payment_intent.payment_failed') {
      return PaymentStatus.FAILED;
    }
    if (eventType === 'payment_intent.canceled') {
      return PaymentStatus.CANCELLED;
    }
    if (eventType === 'charge.refunded') {
      return object?.refunded ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED;
    }
    return PaymentStatus.PENDING;
  }

  private normalizeStripeObjectToPaymentResult(
    stripeObject: StripeObjectView,
    objectType: 'session' | 'payment_intent',
  ): NormalizedPaymentResult {
    const isSession = objectType === 'session';
    const amountTotal = isSession ? stripeObject.amount_total : stripeObject.amount;
    const currency = normalizeStripeCurrency(stripeObject.currency);

    const amount: PaymentAmount = {
      amount: stripeMinorUnitsToDecimalString(amountTotal, currency),
      currency,
      amountInSmallestUnit: stripeMinorUnitNumber(amountTotal),
    };

    const status = isSession
      ? this.mapProviderStatusToInternalStatus(stripeObject.status)
      : this.mapProviderStatusToInternalStatus(stripeObject.status);

    const transactionState = isSession
      ? this.mapProviderStatusToTransactionState(stripeObject.status)
      : this.mapProviderStatusToTransactionState(stripeObject.status);

    return {
      internalPaymentId: stripeObject.metadata?.internalPaymentId || stripeObject.id,
      provider: PaymentProvider.STRIPE,
      status,
      transactionState,
      amount,
      providerReference: {
        provider: PaymentProvider.STRIPE,
        providerPaymentId: isSession ? providerId(stripeObject.payment_intent) ?? stripeObject.id : stripeObject.id,
        providerCheckoutId: isSession ? stripeObject.id : null,
        providerSessionId: isSession ? stripeObject.id : null,
        providerCustomerId: providerId(stripeObject.customer),
        checkoutUrl: isSession ? stripeObject.url : null,
      },
      references: {
        tenantId: stripeObject.metadata?.tenantId || '',
        planId: stripeObject.metadata?.planId || '',
        subscriptionId: stripeObject.metadata?.subscriptionId || null,
        userId: stripeObject.metadata?.userId || null,
        idempotencyKey: stripeObject.metadata?.idempotencyKey || '',
        orderId: stripeObject.metadata?.orderId || stripeObject.client_reference_id || null,
      },
      metadata: {
        planCode: stripeObject.metadata?.planCode,
        billingInterval: toBillingInterval(stripeObject.metadata?.billingInterval),
        successUrl: optionalString(stripeObject.success_url),
        cancelUrl: optionalString(stripeObject.cancel_url),
      },
      paymentMethod: PaymentMethodType.CARD,
      createdAt: new Date((stripeObject.created ?? 0) * 1000).toISOString(),
      updatedAt: new Date().toISOString(),
      rawProviderStatus: stripeObject.status ?? undefined,
    };
  }

  private sanitizeRawResponse(response: unknown): Record<string, unknown> | null {
    if (!isRecord(response)) return null;
    // Never include secrets, card numbers, etc
    const sanitized: Record<string, unknown> = Object.assign({}, response);
    for (const field of STRIPE_SECRET_FIELDS) {
      delete sanitized[field];
    }
    return sanitized;
  }

  private async loadStripeSdk(): Promise<typeof import('stripe').default> {
    // Load on demand so a missing optional runtime install is reported at the provider boundary.
    try {
      return (await import('stripe')).default;
    } catch {
      throw new Error('Stripe SDK not installed. Run: npm install stripe');
    }
  }
}

const STRIPE_ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG',
  'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);
const STRIPE_TWO_DECIMAL_CURRENCIES = new Set(['AUD', 'CAD', 'EUR', 'GBP', 'USD']);
const STRIPE_THREE_DECIMAL_CURRENCIES = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);
const STRIPE_FOUR_DECIMAL_CURRENCIES = new Set(['CLF', 'UYW']);

function normalizeStripeCurrency(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Stripe currency must be a string');
  const currency = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError('Stripe currency must be a three-letter code');
  return currency;
}

function stripeCurrencyMinorUnitScale(currencyValue: unknown): number {
  const currency = normalizeStripeCurrency(currencyValue);
  if (STRIPE_ZERO_DECIMAL_CURRENCIES.has(currency)) return 0;
  if (STRIPE_FOUR_DECIMAL_CURRENCIES.has(currency)) return 4;
  if (STRIPE_THREE_DECIMAL_CURRENCIES.has(currency)) return 3;
  if (STRIPE_TWO_DECIMAL_CURRENCIES.has(currency)) return 2;
  throw new TypeError('Stripe currency minor-unit exponent is not configured');
}

function stripeMinorUnitNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Stripe amount must be a non-negative safe integer in minor units');
  }
  return value;
}

export function stripeMinorUnitsToDecimalString(value: unknown, currencyValue: unknown): string {
  const minorUnits = stripeMinorUnitNumber(value);
  const scale = stripeCurrencyMinorUnitScale(currencyValue);
  return Decimal.fromUnscaled(BigInt(minorUnits), scale).toString();
}

function stripeDecimalToMinorUnits(price: string, currencyValue: unknown): number {
  if (typeof price !== 'string') throw new TypeError('Stripe price must be an exact decimal string');
  const scale = stripeCurrencyMinorUnitScale(currencyValue);
  const minorUnits = Decimal.parse(price).toScaledBigInt(scale);
  if (minorUnits < 0n || minorUnits > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Stripe amount exceeds the exact safe integer minor-unit range');
  }
  return Number(minorUnits);
}
