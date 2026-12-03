import { z } from 'zod';
import { maskPhone, normalisePhone } from '../../services/contact';
import { parseJsonBody, verifyWebhook } from '../webhookSignature';
import {
  PermanentSmsError,
  RetryableSmsError,
  type InboundSms,
  type RawInboundRequest,
  type SendResult,
  type SmsProvider,
} from './SmsProvider';

/** Longest inbound SMS body accepted (a few concatenated segments). */
export const MAX_INBOUND_BODY_LENGTH = 1600;

const inboundSchema = z.strictObject({
  from: z.string().min(1).max(32),
  body: z.string().max(MAX_INBOUND_BODY_LENGTH),
});

export type FailureKind = 'retryable' | 'permanent';

export interface MockSmsProviderOptions {
  readonly webhookSecret: string;
  readonly maxSkewSeconds: number;
  readonly defaultRegion: string;
  readonly nowMs?: () => number;
}

/** Message as recorded for test assertions. Contains PII: never log it. */
export interface SentMessage {
  readonly providerMessageId: string;
  readonly to: string;
  readonly body: string;
}

/** Log-safe view of a sent message. */
export interface MaskedSentMessage {
  readonly providerMessageId: string;
  readonly to: string;
}

type FailurePredicate = (to: string, body: string) => FailureKind | undefined;

function failureFor(kind: FailureKind): Error {
  return kind === 'retryable'
    ? new RetryableSmsError('Mock SMS provider transient failure')
    : new PermanentSmsError('Mock SMS provider permanent failure');
}

/** In-memory SmsProvider for tests and local runs (NFR-7, NFR-11, DR-15). No network calls. */
export class MockSmsProvider implements SmsProvider {
  private readonly outbox: SentMessage[] = [];
  private pendingFailures: FailureKind[] = [];
  private predicate: FailurePredicate | undefined;
  private counter = 0;

  constructor(private readonly options: MockSmsProviderOptions) {}

  /** Fail the next `count` sends with the given kind, then succeed. Replaces queued failures. */
  failNext(count: number, kind: FailureKind): void {
    this.pendingFailures = Array.from({ length: Math.max(0, Math.floor(count)) }, () => kind);
  }

  /** Fail any send for which the predicate returns a kind; pass undefined to clear. */
  failWhen(predicate: FailurePredicate | undefined): void {
    this.predicate = predicate;
  }

  send(to: string, body: string): Promise<SendResult> {
    const kind = this.pendingFailures.shift() ?? this.predicate?.(to, body);
    if (kind !== undefined) return Promise.reject(failureFor(kind));
    this.counter += 1;
    const providerMessageId = `mock-sms-${this.counter}`;
    this.outbox.push({ providerMessageId, to, body });
    return Promise.resolve({ providerMessageId });
  }

  /** Test-only: full recorded messages (PII). Never pass to a logger. */
  sentMessages(): readonly SentMessage[] {
    return [...this.outbox];
  }

  /** Log-safe view: masked destination and id only. */
  maskedSentMessages(): readonly MaskedSentMessage[] {
    return this.outbox.map((m) => ({
      providerMessageId: m.providerMessageId,
      to: maskPhone(m.to),
    }));
  }

  clear(): void {
    this.outbox.length = 0;
    this.pendingFailures = [];
    this.predicate = undefined;
  }

  verifyAndParseInbound(request: RawInboundRequest): InboundSms | null {
    try {
      const { webhookSecret, maxSkewSeconds, defaultRegion, nowMs } = this.options;
      if (!verifyWebhook(request, { secret: webhookSecret, maxSkewSeconds, nowMs })) return null;
      const parsed = inboundSchema.safeParse(parseJsonBody(request.rawBody));
      if (!parsed.success) return null;
      const fromE164 = normalisePhone(parsed.data.from, defaultRegion);
      return fromE164 === null ? null : { fromE164, body: parsed.data.body };
    } catch {
      return null;
    }
  }
}
