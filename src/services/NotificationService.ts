import type { Logger } from 'pino';
import { isOrderId, isOrderStatus, isSmsEligible, type OrderStatus } from '../domain/status';
import type { ConsentRepository } from '../repositories/ConsentRepository';
import type { OrderRepository } from '../repositories/OrderRepository';
import { maskPhone } from './contact';
import type { SmsDispatcher } from './SmsDispatcher';

/**
 * Status-change notification gate (FR-7..FR-11, DR-07, DR-08).
 *
 * `onStatusChanged` decides whether a status change should produce an SMS and, if so, enqueues one
 * job on the dispatcher. Effective opt-in = `order.smsOptIn` (checkout) AND phone not opted out.
 *
 * Where the claim lives: this service deliberately does NOT call `notificationLedger.claim`. The
 * SmsDispatcher claims the (orderId, status) ledger entry atomically per job; if this service
 * claimed first, the dispatcher's own claim would lose and nothing would ever be sent. Exactly one
 * SMS per transition is therefore guaranteed by the dispatcher's claim, and this service only does
 * the cheap eligibility gating (order exists, opted in, not opted out, status eligible).
 *
 * The destination is always the order's stored E.164 phone, never a value from the event.
 * Consent is re-checked by the dispatcher before every send attempt.
 *
 * Never throws: repository or dispatcher failures are logged (orderId, status, error code, masked
 * phone only) and the call resolves without sending (fail closed).
 */

export interface StatusChangedEvent {
  readonly orderId: string;
  readonly status: OrderStatus;
}

export interface NotificationService {
  onStatusChanged(event: StatusChangedEvent): Promise<void>;
}

export interface NotificationServiceDeps {
  readonly orderRepository: OrderRepository;
  readonly consentRepository: ConsentRepository;
  readonly smsDispatcher: SmsDispatcher;
  readonly notifyOnDelivered: boolean;
  readonly logger: Logger;
}

function errorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const { code, name } = err as { code?: unknown; name?: unknown };
    if (typeof code === 'string' || typeof code === 'number') return String(code);
    if (typeof name === 'string') return name;
  }
  return 'UNKNOWN';
}

export function createNotificationService(deps: NotificationServiceDeps): NotificationService {
  const { orderRepository, consentRepository, smsDispatcher, notifyOnDelivered, logger } = deps;

  function safeLog(fields: Record<string, unknown>, message: string): void {
    try {
      logger.error(fields, message);
    } catch {
      // logging must never break the caller
    }
  }

  return {
    async onStatusChanged(event: StatusChangedEvent): Promise<void> {
      const orderId = event?.orderId;
      const status = event?.status;
      if (!isOrderId(orderId) || !isOrderStatus(status)) return;
      if (!isSmsEligible(status, notifyOnDelivered)) return;

      let maskedPhone: string | undefined;
      try {
        const order = await orderRepository.findById(orderId);
        if (order === undefined || !order.smsOptIn) return;
        maskedPhone = maskPhone(order.phoneE164);
        const consent = await consentRepository.getConsent(order.phoneE164);
        if (consent?.optedOut === true) return;
        smsDispatcher.enqueue({ orderId, status, toPhoneE164: order.phoneE164 });
      } catch (err) {
        safeLog(
          { orderId, status, errorCode: errorCode(err), maskedPhone },
          'notification gating failed; no sms enqueued',
        );
      }
    },
  };
}
