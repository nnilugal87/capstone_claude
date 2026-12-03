import type { Logger } from 'pino';
import { isOrderId, isOrderStatus, type OrderStatus } from '../domain/status';
import { LedgerState } from '../domain/types';
import { buildStatusSms } from '../domain/messages';
import {
  PermanentSmsError,
  RetryableSmsError,
  type SmsProvider,
} from '../providers/sms/SmsProvider';
import type { ConsentRepository } from '../repositories/ConsentRepository';
import type { NotificationLedger } from '../repositories/NotificationLedger';
import { maskPhone } from './contact';

/**
 * Async SMS dispatcher (NFR-7, FR-10, FR-11, DR-07, DR-08, DR-09, DR-17).
 *
 * Per job: claim the ledger entry first (loser does nothing), then up to `maxAttempts` attempts.
 * Before EVERY attempt consent is re-read; an opt-out marks SKIPPED and sends nothing.
 *
 * At-most-once policy: only RetryableSmsError is retried (the provider contract says it means the
 * message was not accepted). PermanentSmsError and any unknown error are treated as final (FAILED, no
 * retry), because an unknown failure may be ambiguous (the message may have been delivered) and a
 * duplicate SMS is worse than a missed one. A crash leaves the ledger CLAIMED and is never auto-resent.
 * If marking the ledger fails after a send, it is logged and the message is never re-sent.
 *
 * Backoff before retry n (1-based): base * 2^(n-1) * (1 + JITTER_RATIO * random()), i.e. between 1x and
 * 1.25x of the exponential step (random is clamped to [0, 1)).
 *
 * Concurrency: at most `maxConcurrency` jobs are processed at once, so a burst cannot open unbounded
 * parallel sends. `enqueue` never throws; `flush` never rejects.
 *
 * Logging: orderId, status, attempt and masked phone only; never the message body or full phone.
 */

export const DEFAULT_MAX_CONCURRENCY = 4;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_BASE_DELAY_MS = 200;
const JITTER_RATIO = 0.25;
const E164 = /^\+[1-9]\d{6,14}$/;

export interface SmsJob {
  readonly orderId: string;
  readonly status: OrderStatus;
  readonly toPhoneE164: string;
}

export interface SmsDispatcher {
  /** Queue a job and return immediately. Never throws; invalid input is logged (masked) and dropped. */
  enqueue(job: SmsJob): void;
  /** Resolves when the queue is empty and no job is in flight. Never rejects. */
  flush(): Promise<void>;
  /** Jobs queued or in flight. */
  pending(): number;
}

export interface SmsDispatcherDeps {
  readonly smsProvider: SmsProvider;
  readonly consentRepository: ConsentRepository;
  readonly notificationLedger: NotificationLedger;
  readonly logger: Logger;
  readonly trackingBaseUrl: string;
  readonly maxConcurrency?: number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  /** Returns a number in [0, 1); injectable for deterministic tests. */
  readonly random?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

interface ValidJob extends SmsJob {
  readonly message: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

export function createSmsDispatcher(deps: SmsDispatcherDeps): SmsDispatcher {
  const { smsProvider, consentRepository, notificationLedger, logger, trackingBaseUrl } = deps;
  const maxConcurrency = positiveInt(deps.maxConcurrency, DEFAULT_MAX_CONCURRENCY);
  const maxAttempts = positiveInt(deps.maxAttempts, DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs =
    typeof deps.baseDelayMs === 'number' &&
    Number.isFinite(deps.baseDelayMs) &&
    deps.baseDelayMs >= 0
      ? deps.baseDelayMs
      : DEFAULT_BASE_DELAY_MS;
  const random = deps.random ?? Math.random;
  const sleep = deps.sleep ?? defaultSleep;

  const queue: ValidJob[] = [];
  let active = 0;
  let idleWaiters: Array<() => void> = [];

  function backoffMs(failedAttempt: number): number {
    const r = Math.min(Math.max(Number(random()) || 0, 0), 0.999999);
    return Math.round(baseDelayMs * 2 ** (failedAttempt - 1) * (1 + JITTER_RATIO * r));
  }

  async function mark(job: ValidJob, state: LedgerState): Promise<void> {
    try {
      await notificationLedger.mark(job.orderId, job.status, state);
    } catch (err) {
      logger.error(
        {
          err,
          orderId: job.orderId,
          status: job.status,
          state,
          maskedPhone: maskPhone(job.toPhoneE164),
        },
        'sms ledger mark failed',
      );
    }
  }

  /** True when sending is allowed. A consent read failure fails closed (no send). */
  async function mayContact(job: ValidJob): Promise<boolean | 'error'> {
    try {
      const consent = await consentRepository.getConsent(job.toPhoneE164);
      return consent?.optedOut !== true;
    } catch (err) {
      logger.error(
        { err, orderId: job.orderId, status: job.status, maskedPhone: maskPhone(job.toPhoneE164) },
        'sms consent check failed',
      );
      return 'error';
    }
  }

  async function process(job: ValidJob): Promise<void> {
    const base = {
      orderId: job.orderId,
      status: job.status,
      maskedPhone: maskPhone(job.toPhoneE164),
    };
    let claimed: boolean;
    try {
      claimed = await notificationLedger.claim(job.orderId, job.status);
    } catch (err) {
      logger.error({ err, ...base }, 'sms ledger claim failed');
      return;
    }
    if (!claimed) {
      logger.debug(base, 'sms already claimed; skipping');
      return;
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const allowed = await mayContact(job);
      if (allowed === 'error') {
        await mark(job, LedgerState.FAILED);
        return;
      }
      if (!allowed) {
        logger.info({ ...base, attempt }, 'sms skipped: recipient opted out');
        await mark(job, LedgerState.SKIPPED);
        return;
      }
      try {
        await smsProvider.send(job.toPhoneE164, job.message);
      } catch (err) {
        if (err instanceof RetryableSmsError && attempt < maxAttempts) {
          const delayMs = backoffMs(attempt);
          logger.warn({ err, ...base, attempt, delayMs }, 'sms send failed; will retry');
          await sleep(delayMs);
          continue;
        }
        const kind =
          err instanceof RetryableSmsError
            ? 'retries exhausted'
            : err instanceof PermanentSmsError
              ? 'permanent failure'
              : 'unexpected error';
        logger.error({ err, ...base, attempt }, `sms send failed: ${kind}`);
        await mark(job, LedgerState.FAILED);
        return;
      }
      logger.info({ ...base, attempt }, 'sms sent');
      await mark(job, LedgerState.SENT);
      return;
    }
  }

  function settleIfIdle(): void {
    if (active === 0 && queue.length === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  function pump(): void {
    while (active < maxConcurrency && queue.length > 0) {
      const job = queue.shift() as ValidJob;
      active += 1;
      process(job)
        .catch((err: unknown) => {
          logger.error({ err, orderId: job.orderId, status: job.status }, 'sms job crashed');
        })
        .finally(() => {
          active -= 1;
          pump();
          settleIfIdle();
        });
    }
  }

  function validate(job: unknown): ValidJob | undefined {
    if (typeof job !== 'object' || job === null) return undefined;
    const { orderId, status, toPhoneE164 } = job as Partial<SmsJob>;
    if (!isOrderId(orderId) || !isOrderStatus(status)) return undefined;
    if (typeof toPhoneE164 !== 'string' || !E164.test(toPhoneE164)) return undefined;
    try {
      return {
        orderId,
        status,
        toPhoneE164,
        message: buildStatusSms({ status, orderId, trackingBaseUrl }),
      };
    } catch {
      return undefined;
    }
  }

  return {
    enqueue(job: SmsJob): void {
      try {
        const valid = validate(job);
        if (valid === undefined) {
          const raw = (job ?? {}) as { toPhoneE164?: unknown };
          logger.warn(
            { maskedPhone: maskPhone(raw.toPhoneE164) },
            'sms job rejected: invalid input',
          );
          return;
        }
        queue.push(valid);
        pump();
      } catch (err) {
        try {
          logger.error({ err }, 'sms enqueue failed');
        } catch {
          // never throw to the caller
        }
      }
    },
    flush(): Promise<void> {
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        settleIfIdle();
      });
    },
    pending(): number {
      return queue.length + active;
    },
  };
}
