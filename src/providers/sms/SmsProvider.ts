/**
 * Outbound/inbound SMS provider contract (NFR-7, NFR-11, DR-08, DR-15).
 *
 * Tests use a mock behind this interface; no real network calls.
 * Logging: `to` and `body` are PII. Never log them; log masked phone and ids only.
 */

/** Raw inbound HTTP request, kept unparsed so signatures can be verified over exact bytes. */
export interface RawInboundRequest {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly rawBody: Buffer | string;
}

/** Parsed inbound SMS (e.g. a STOP reply). `fromE164` is PII. */
export interface InboundSms {
  readonly fromE164: string;
  readonly body: string;
}

export interface SendResult {
  readonly providerMessageId: string;
}

export interface SmsProvider {
  /**
   * Send one SMS. `to` must be E.164. Resolves with the provider message id.
   * Rejects with {@link RetryableSmsError} for transient failures (timeouts, 5xx,
   * rate limit) and {@link PermanentSmsError} for failures that will not succeed on
   * retry (invalid number, rejected content). Any other rejection is treated by callers
   * as permanent. Implementations must not retry internally; the dispatcher owns retries.
   */
  send(to: string, body: string): Promise<SendResult>;

  /**
   * Verify the HMAC signature and timestamp of an inbound webhook, then parse it.
   * Resolves `null` when the signature or timestamp is missing, invalid or stale, or the
   * payload is malformed; it must not throw for bad input and must compare signatures in
   * constant time. Returns the parsed message only for authentic requests.
   */
  verifyAndParseInbound(request: RawInboundRequest): InboundSms | null;
}

/** Base for typed SMS failures. Messages must be static or id-based and carry no PII. */
abstract class SmsError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = new.target.name;
  }
}

/** Transient failure; the dispatcher may retry with backoff. */
export class RetryableSmsError extends SmsError {}

/** Non-recoverable failure; must not be retried. */
export class PermanentSmsError extends SmsError {}
