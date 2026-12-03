import type { Logger } from 'pino';
import type { NotificationLedger } from '../repositories/NotificationLedger';

/**
 * Startup reconcile of stale CLAIMED ledger entries (FR-11, DR-08; architecture s6.2).
 *
 * A CLAIMED entry that stays old means the process crashed between claim and mark: the SMS may or
 * may not have been delivered. Under the at-most-once policy it is reported for an operator and left
 * as-is. This module only reads the ledger: it never re-sends, never enqueues and never calls
 * claim or mark. It never throws, so it cannot block startup. Logs carry only orderId, status and
 * age in ms (the ledger holds no contact data); errors are logged by type and code only.
 *
 * Not wired into server.ts here; the startup task calls it.
 */

/** Default age after which a CLAIMED entry is considered stale: 10 minutes. */
export const DEFAULT_STALE_CLAIM_THRESHOLD_MS = 10 * 60 * 1000;

export interface ReconcileStaleClaimsOptions {
  notificationLedger: NotificationLedger;
  logger: Logger;
  /** Invalid values (negative, NaN, infinite) fall back to the default with a warning. */
  olderThanMs?: number;
  /** Clock used to compute ages (tests). */
  now?: () => Date;
}

export interface ReconcileStaleClaimsResult {
  /** Number of stale entries reported; 0 if none or if the ledger could not be read. */
  staleCount: number;
}

export async function reconcileStaleClaims(
  options: ReconcileStaleClaimsOptions,
): Promise<ReconcileStaleClaimsResult> {
  const { notificationLedger, logger } = options;
  const now = options.now ?? (() => new Date());
  let threshold = options.olderThanMs ?? DEFAULT_STALE_CLAIM_THRESHOLD_MS;
  if (!Number.isFinite(threshold) || threshold < 0) {
    logger.warn(
      { defaultMs: DEFAULT_STALE_CLAIM_THRESHOLD_MS },
      'invalid stale claim threshold, using default',
    );
    threshold = DEFAULT_STALE_CLAIM_THRESHOLD_MS;
  }

  try {
    const stale = await notificationLedger.listStaleClaimed(threshold);
    const nowMs = now().getTime();
    for (const { orderId, status, updatedAt } of stale) {
      const ageMs = Math.max(0, nowMs - new Date(updatedAt).getTime());
      logger.warn(
        { orderId, status, ageMs },
        'stale CLAIMED ledger entry left as-is (manual reconcile)',
      );
    }
    if (stale.length > 0) {
      logger.warn({ staleCount: stale.length }, 'stale CLAIMED ledger entries found at startup');
    }
    return { staleCount: stale.length };
  } catch (err) {
    logger.error({ err }, 'stale claim reconcile failed');
    return { staleCount: 0 };
  }
}
