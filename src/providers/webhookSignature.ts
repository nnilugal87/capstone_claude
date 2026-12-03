import { createHmac, timingSafeEqual } from 'node:crypto';
import type { RawInboundRequest } from './sms/SmsProvider';

/**
 * Webhook authentication shared by the SMS and carrier adapters (NFR-4, NFR-5, DR-06).
 *
 * Wire format: the sender puts a Unix timestamp in SECONDS in `x-webhook-timestamp` and
 * the hex HMAC-SHA256 of `${timestamp}.${rawBody}` in `x-webhook-signature`.
 * Each integration uses its own secret. Nothing here throws or logs; failure is `false`.
 */

export const WEBHOOK_TIMESTAMP_HEADER = 'x-webhook-timestamp';
export const WEBHOOK_SIGNATURE_HEADER = 'x-webhook-signature';

const TIMESTAMP_PATTERN = /^\d{1,15}$/;
const SIGNATURE_PATTERN = /^[0-9a-fA-F]{64}$/;

export interface WebhookVerifyOptions {
  readonly secret: string;
  readonly maxSkewSeconds: number;
  /** Clock in epoch milliseconds; injectable for tests. */
  readonly nowMs?: () => number;
}

function digest(secret: string, timestamp: string, rawBody: Buffer | string): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
}

/** Hex signature for a webhook body. For tests and tools; production senders are external. */
export function signWebhook(
  secret: string,
  timestamp: string | number,
  rawBody: Buffer | string,
): string {
  return digest(secret, String(timestamp), rawBody).toString('hex');
}

/** Case-insensitive single-value header lookup; missing or duplicated yields undefined. */
function singleHeader(request: RawInboundRequest, name: string): string | undefined {
  let found: string | undefined;
  let count = 0;
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() !== name || value === undefined) continue;
    count += Array.isArray(value) ? value.length : 1;
    found = Array.isArray(value) ? value[0] : value;
  }
  return count === 1 ? found : undefined;
}

/** True only for an authentic, fresh request. Never throws. */
export function verifyWebhook(request: RawInboundRequest, options: WebhookVerifyOptions): boolean {
  try {
    const { secret, maxSkewSeconds } = options;
    if (typeof secret !== 'string' || secret.length === 0) return false;
    const timestamp = singleHeader(request, WEBHOOK_TIMESTAMP_HEADER);
    const signature = singleHeader(request, WEBHOOK_SIGNATURE_HEADER);
    if (timestamp === undefined || signature === undefined) return false;
    if (!TIMESTAMP_PATTERN.test(timestamp) || !SIGNATURE_PATTERN.test(signature)) return false;
    const nowSeconds = (options.nowMs ?? Date.now)() / 1000;
    if (Math.abs(nowSeconds - Number(timestamp)) > maxSkewSeconds) return false;
    const expected = digest(secret, timestamp, request.rawBody);
    return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

/** Parses a JSON body; undefined when it is not valid JSON. Never throws. */
export function parseJsonBody(rawBody: Buffer | string): unknown {
  try {
    return JSON.parse(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8'));
  } catch {
    return undefined;
  }
}
