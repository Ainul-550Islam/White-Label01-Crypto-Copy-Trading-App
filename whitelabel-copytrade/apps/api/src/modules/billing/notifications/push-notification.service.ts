// # Responsibility: lazily load the optional FCM SDK and send tenant-scoped push notifications without exposing credentials.
import { Injectable, Logger } from '@nestjs/common';
import { createRequire } from 'node:module';
import { INotificationProvider, SendNotificationInput, SendNotificationResult, ProviderDeliveryResultType } from './notification-provider.interface';
import { NotificationChannel } from './billing-notification.types';

interface FirebasePushMessage {
  token: string;
  notification: { title: string; body: string };
  data: Record<string, string>;
}

interface FirebaseMessagingClient {
  send(message: FirebasePushMessage): Promise<string>;
}

interface FirebaseAdminRuntime {
  default?: FirebaseAdminRuntime;
  apps?: readonly unknown[];
  credential?: {
    cert?: (serviceAccount: { projectId: string; clientEmail: string; privateKey: string }) => unknown;
  };
  messaging?: () => FirebaseMessagingClient;
  initializeApp?: (options?: { credential?: unknown; projectId?: string }) => unknown;
}

const loadOptionalDependency = createRequire(__filename);

function errorField(error: unknown, key: string): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  return (error as Record<string, unknown>)[key];
}

/** FCM reports the rejection code either on the error or on its `errorInfo`. */
function providerErrorCode(error: unknown): string {
  const direct = errorField(error, 'code');
  const info = errorField(error, 'errorInfo');
  const nested = typeof info === 'object' && info !== null ? errorField(info, 'code') : undefined;
  const value = direct ?? nested;
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function providerErrorMessage(error: unknown): string {
  const value = errorField(error, 'message');
  return typeof value === 'string' ? value : '';
}

/**
 * Push notification integration abstraction/adapter using existing mobile
 * notification infrastructure where configured.
 * Handles invalid device/token, retry classification, no device secrets storage.
 */
@Injectable()
export class PushNotificationService implements INotificationProvider {
  readonly providerName = 'push_notification';
  readonly supportedChannels = [NotificationChannel.PUSH] as NotificationChannel[];
  private readonly logger = new Logger(PushNotificationService.name);

  isAvailable(): boolean {
    return !!(
      process.env.FCM_SERVER_KEY ||
      process.env.FIREBASE_CONFIG ||
      process.env.PUSH_ENABLED === 'true' ||
      PushNotificationService.serviceAccountFromEnv()
    );
  }

  /**
   * Explicit service account from FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL /
   * FIREBASE_PRIVATE_KEY_BASE64 (the variables .env.example documents). Null
   * unless all three are set; otherwise firebase-admin falls back to
   * application default credentials (GOOGLE_APPLICATION_CREDENTIALS, workload
   * identity) with FIREBASE_CONFIG for the project settings.
   */
  static serviceAccountFromEnv(): { projectId: string; clientEmail: string; privateKey: string } | null {
    const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
    const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
    const keyB64 = (process.env.FIREBASE_PRIVATE_KEY_BASE64 || '').trim();
    if (!projectId || !clientEmail || !keyB64) return null;
    const privateKey = Buffer.from(keyB64, 'base64').toString('utf8');
    if (!privateKey.includes('PRIVATE KEY')) return null;
    return { projectId, clientEmail, privateKey };
  }

  async send(input: SendNotificationInput): Promise<SendNotificationResult> {
    if (!this.isAvailable()) {
      return {
        accepted: false,
        providerReference: null,
        resultType: ProviderDeliveryResultType.PERMANENT_FAILURE,
        retryable: false,
        errorCode: 'PUSH_NOT_CONFIGURED',
        failureReason: 'Push provider not configured. Set FCM_SERVER_KEY or FIREBASE_CONFIG.',
      };
    }

    if (!input.recipientUserId) {
      return {
        accepted: false,
        providerReference: null,
        resultType: ProviderDeliveryResultType.PERMANENT_FAILURE,
        retryable: false,
        errorCode: 'INVALID_RECIPIENT',
        failureReason: 'Recipient user ID required for push notification',
      };
    }

    // Sanitize payload - no secrets
    const sanitizedSubject = this.sanitizeContent(input.subject);
    const sanitizedBody = this.sanitizeContent(input.body);

    try {
      // Delivery goes through firebase-admin (FCM, which also fronts APNs).
      // Anything short of an actual FCM send is reported as a failure: a
      // push that was only logged must never be recorded as delivered.
      // `safePayload` is a `Record<string, unknown>` by contract: the token is narrowed, not cast.
      const rawToken = input.safePayload?.deviceToken;
      const token = typeof rawToken === 'string' && rawToken.length > 0 ? rawToken : null;
      if (!token) {
        return {
          accepted: false,
          providerReference: null,
          resultType: ProviderDeliveryResultType.PERMANENT_FAILURE,
          retryable: false,
          errorCode: 'NO_DEVICE_TOKEN',
          failureReason: 'No device token supplied for push delivery',
        };
      }
      if (token.length < 10) {
        return {
          accepted: false,
          providerReference: null,
          resultType: ProviderDeliveryResultType.PERMANENT_FAILURE,
          retryable: false,
          errorCode: 'INVALID_DEVICE_TOKEN',
          failureReason: 'Invalid device token',
        };
      }

      const messaging = await this.resolveMessaging();
      if (!messaging) {
        return {
          accepted: false,
          providerReference: null,
          resultType: ProviderDeliveryResultType.PERMANENT_FAILURE,
          retryable: false,
          errorCode: 'PUSH_PROVIDER_UNAVAILABLE',
          failureReason:
            'Push is enabled but firebase-admin is not installed or not initialised ' +
            '(install firebase-admin and set GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_CONFIG).',
        };
      }

      try {
        const messageId: string = await messaging.send({
          token,
          notification: { title: sanitizedSubject, body: sanitizedBody.substring(0, 1000) },
          data: { tenantId: String(input.tenantId ?? '') },
        });
        this.logger.log(`Push sent via FCM tenant=${input.tenantId} user=${input.recipientUserId} id=${messageId}`);
        return {
          accepted: true,
          providerReference: messageId,
          resultType: ProviderDeliveryResultType.ACCEPTED,
          retryable: false,
          deliveredAt: new Date().toISOString(),
        };
      } catch (e) {
        const code = providerErrorCode(e);
        const message = providerErrorMessage(e);
        const isInvalidToken =
          code.includes('registration-token-not-registered') ||
          code.includes('invalid-registration-token') ||
          message.toLowerCase().includes('not registered');
        if (isInvalidToken) {
          return {
            accepted: false,
            providerReference: null,
            resultType: ProviderDeliveryResultType.PERMANENT_FAILURE,
            retryable: false,
            errorCode: 'INVALID_DEVICE_TOKEN',
            failureReason: 'Push provider rejected the device registration.',
          };
        }
        return {
          accepted: false,
          providerReference: null,
          resultType: ProviderDeliveryResultType.TEMPORARY_FAILURE,
          retryable: true,
          errorCode: 'PUSH_TEMPORARY_FAILURE',
          failureReason: 'Push provider temporarily unavailable.',
        };
      }
    } catch (error) {
      this.logger.error(`Push provider error: ${providerErrorMessage(error) || 'unknown'}`);
      return {
        accepted: false,
        providerReference: null,
        resultType: ProviderDeliveryResultType.TEMPORARY_FAILURE,
        retryable: true,
        errorCode: 'PUSH_PROVIDER_ERROR',
        failureReason: 'Push provider error.',
      };
    }
  }

  /**
   * firebase-admin is declared in apps/api optionalDependencies (so a
   * platform where it fails to install still builds). Returns its messaging
   * client when the package is present; initialises the default app from the
   * environment (GOOGLE_APPLICATION_CREDENTIALS / FIREBASE_CONFIG) on first
   * use. Returns null when unavailable - the caller reports a failure.
   */
  private async resolveMessaging(): Promise<FirebaseMessagingClient | null> {
    try {
      const mod = loadOptionalDependency('firebase-admin') as FirebaseAdminRuntime;
      const admin = mod.default ?? mod;
      if (typeof admin.messaging !== 'function') return null;
      if (Array.isArray(admin.apps) && admin.apps.length === 0 && typeof admin.initializeApp === 'function') {
        const serviceAccount = PushNotificationService.serviceAccountFromEnv();
        if (serviceAccount && admin.credential && typeof admin.credential.cert === 'function') {
          admin.initializeApp({ credential: admin.credential.cert(serviceAccount), projectId: serviceAccount.projectId });
        } else {
          admin.initializeApp();
        }
      }
      return admin.messaging();
    } catch {
      this.logger.warn('firebase-admin unavailable');
      return null;
    }
  }

  private sanitizeContent(content: string): string {
    if (!content) return '';
    const forbidden = ['secret', 'privateKey', 'apiKey', 'password', 'token', 'credential'];
    let sanitized = content;
    for (const pattern of forbidden) {
      const regex = new RegExp(pattern, 'gi');
      if (regex.test(sanitized)) {
        sanitized = sanitized.replace(regex, '[REDACTED]');
      }
    }
    return sanitized;
  }
}
