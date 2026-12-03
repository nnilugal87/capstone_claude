import { MAX_TRACKING_BASE_URL_LENGTH } from '../config';
import { OrderStatus, isOrderId } from './status';

/**
 * Pure SMS text builders (FR-9, FR-12, DR-19).
 *
 * Guarantees: GSM-7 basic-set characters only (no extension characters, so every character costs
 * exactly one septet), total length <= 160 for the longest Order ID (16 chars) with the longest
 * allowed tracking base URL (60 chars), Order ID validated before use so no hostile text can reach
 * a message, and no contact data anywhere.
 */

export const SMS_MAX_LENGTH = 160;

const STOP_HINT = 'Reply STOP to opt out';

/** GSM 03.38 basic character set. Extension-table characters (e.g. { } [ ] ~ ^ | \ and euro) are excluded on purpose. */
const GSM7_BASIC_CHARS = new Set(
  '@£$¥èéùìòÇ\nØø\rÅå' +
    'Δ_ΦΓΛΩΠΨΣΘΞÆæßÉ' +
    ' !"#¤%&\'()*+,-./0123456789:;<=>?' +
    '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§' +
    '¿abcdefghijklmnopqrstuvwxyzäöñüà',
);

/** True when every character is in the GSM-7 basic set (so one char = one septet, 160 per segment). */
export function isGsm7(text: string): boolean {
  for (const char of text) {
    if (!GSM7_BASIC_CHARS.has(char)) return false;
  }
  return true;
}

function assertOrderId(orderId: unknown): asserts orderId is string {
  if (!isOrderId(orderId)) {
    // Never echo the rejected value: it is untrusted and could carry contact data.
    throw new Error('Invalid Order ID: expected ORD- followed by 6-12 letters or digits');
  }
}

function assertBaseUrl(baseUrl: unknown): asserts baseUrl is string {
  if (
    typeof baseUrl !== 'string' ||
    baseUrl.length === 0 ||
    baseUrl.length > MAX_TRACKING_BASE_URL_LENGTH ||
    /[?#\s]/.test(baseUrl)
  ) {
    throw new Error(
      `Invalid tracking base URL: must be 1-${MAX_TRACKING_BASE_URL_LENGTH} chars with no query, fragment or whitespace`,
    );
  }
}

/** `${base}?order=<id>`; the Order ID is the only data in the link (FR-9). */
export function buildTrackingLink(baseUrl: string, orderId: string): string {
  assertBaseUrl(baseUrl);
  assertOrderId(orderId);
  return `${baseUrl}?order=${encodeURIComponent(orderId)}`;
}

export interface StatusSmsInput {
  status: OrderStatus;
  orderId: string;
  trackingBaseUrl: string;
}

const STATUS_PHRASES: Partial<Record<OrderStatus, string>> = {
  [OrderStatus.SHIPPED]: 'has shipped',
  [OrderStatus.OUT_FOR_DELIVERY]: 'is out for delivery',
  [OrderStatus.DELIVERED]: 'was delivered',
};

/**
 * Text for a status-change SMS. Documented behaviour for statuses that never get an SMS
 * (CONFIRMED, or any unknown value): throws an Error. Callers gate on `isSmsEligible` first, so
 * reaching this is a programming error that must not silently send an empty message.
 */
export function buildStatusSms({ status, orderId, trackingBaseUrl }: StatusSmsInput): string {
  const phrase = STATUS_PHRASES[status];
  if (phrase === undefined) {
    throw new Error(`No SMS template for status ${String(status)}`);
  }
  const link = buildTrackingLink(trackingBaseUrl, orderId);
  const text = `Order ${orderId} ${phrase}. Track: ${link} ${STOP_HINT}`;
  assertDeliverable(text);
  return text;
}

/** Single confirmation sent after an opt-out. Static: contains no contact data and no link. */
export function buildStopConfirmationSms(): string {
  return 'You are unsubscribed and will get no more order text messages.';
}

/** Defence in depth: configuration or template drift must fail loudly, not send 70-char UCS-2 or 2 segments. */
function assertDeliverable(text: string): void {
  if (text.length > SMS_MAX_LENGTH) {
    throw new Error(`SMS text exceeds ${SMS_MAX_LENGTH} characters`);
  }
  if (!isGsm7(text)) {
    throw new Error('SMS text contains non-GSM-7 characters');
  }
}
