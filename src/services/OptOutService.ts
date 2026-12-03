import type { Logger } from 'pino';
import { buildStopConfirmationSms } from '../domain/messages';
import type { SmsProvider } from '../providers/sms/SmsProvider';
import type { ConsentRepository } from '../repositories/ConsentRepository';
import { maskPhone, normalisePhone } from './contact';

/**
 * Inbound STOP handling (FR-12, FR-13, AC3, DR-10, DR-11).
 *
 * The body is coerced to a string, trimmed, stripped of trailing punctuation/whitespace and
 * upper-cased, then matched against {@link STOP_KEYWORDS} as a WHOLE body. Anything else
 * ("please stop", "STOP 123", "stopping", empty, non-string, oversized) is acknowledged and ignored.
 * `from` must already be E.164 (the provider adapter normalises); anything else is ignored.
 * Re-opt-in (START/UNSTOP) is deferred (DR-11) and deliberately NOT handled here.
 *
 * Confirmation is sent DIRECTLY via `smsProvider.send`, not through SmsDispatcher: the dispatcher
 * handles status jobs only and re-checks consent before every attempt, so a confirmation would be
 * SKIPPED because the number has just opted out. It is sent exactly once per state change
 * (`setOptOut` resolves true only for the call that changed state, so repeated or concurrent STOPs
 * yield one confirmation) with at most ONE attempt and no retry loop, because a retry after an
 * ambiguous failure could duplicate the message. If it fails, the masked error is logged and the
 * result reports `confirmationSent: false`; the recorded opt-out is what matters.
 *
 * Never throws: consent and provider errors are caught and logged by error code with a masked phone
 * (`maskedPhone` key). The message body and full phone are never logged.
 */

export const STOP_KEYWORDS: ReadonlySet<string> = new Set([
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
]);

/** Longest body worth inspecting; the longest keyword is 11 chars plus room for punctuation. */
const MAX_BODY_LENGTH = 64;
const DEFAULT_REGION = 'US';
const TRAILING_NOISE = /[\s\p{P}\p{S}]+$/u;

export interface InboundMessage {
  readonly from: unknown;
  readonly body: unknown;
}

export interface OptOutResult {
  /** True when this message was a STOP keyword and the phone is now opted out (new or existing). */
  readonly optedOut: boolean;
  /** True only when this call changed state and the single confirmation SMS was accepted. */
  readonly confirmationSent: boolean;
}

export interface OptOutService {
  /** Never throws. The HTTP layer answers 200 with an empty ack regardless of the result. */
  handleInbound(message: InboundMessage): Promise<OptOutResult>;
}

export interface OptOutServiceDeps {
  readonly consentRepository: ConsentRepository;
  readonly smsProvider: SmsProvider;
  readonly logger: Logger;
  /** Region used only to validate that `from` is already canonical E.164. Defaults to US. */
  readonly defaultRegion?: string;
}

const IGNORED: OptOutResult = { optedOut: false, confirmationSent: false };

export function isStopKeyword(body: unknown): boolean {
  if (typeof body !== 'string' || body.length > MAX_BODY_LENGTH) return false;
  const normalised = body.trim().replace(TRAILING_NOISE, '').toUpperCase();
  return STOP_KEYWORDS.has(normalised);
}

export function createOptOutService(deps: OptOutServiceDeps): OptOutService {
  const { consentRepository, smsProvider, logger } = deps;
  const region = deps.defaultRegion ?? DEFAULT_REGION;

  async function handle(message: InboundMessage): Promise<OptOutResult> {
    const from = message?.from;
    if (typeof from !== 'string' || normalisePhone(from, region) !== from) {
      logger.warn({ maskedPhone: maskPhone(from) }, 'inbound sms ignored: invalid sender');
      return IGNORED;
    }
    if (!isStopKeyword(message.body)) {
      logger.debug({ maskedPhone: maskPhone(from) }, 'inbound sms ignored: not a stop keyword');
      return IGNORED;
    }

    const maskedPhone = maskPhone(from);
    let changed: boolean;
    try {
      changed = await consentRepository.setOptOut(from);
    } catch (err) {
      logger.error({ err, maskedPhone }, 'opt-out failed');
      return IGNORED;
    }
    if (!changed) {
      logger.info({ maskedPhone }, 'opt-out already recorded; no confirmation sent');
      return { optedOut: true, confirmationSent: false };
    }
    logger.info({ maskedPhone }, 'opt-out recorded');

    try {
      await smsProvider.send(from, buildStopConfirmationSms());
    } catch (err) {
      logger.error({ err, maskedPhone }, 'stop confirmation send failed; not retried');
      return { optedOut: true, confirmationSent: false };
    }
    logger.info({ maskedPhone }, 'stop confirmation sent');
    return { optedOut: true, confirmationSent: true };
  }

  return {
    async handleInbound(message: InboundMessage): Promise<OptOutResult> {
      try {
        return await handle(message);
      } catch (err) {
        try {
          logger.error({ err }, 'inbound sms handling failed');
        } catch {
          // never throw to the caller
        }
        return IGNORED;
      }
    },
  };
}
