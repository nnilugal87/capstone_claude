import type { LedgerEntry, LedgerState } from '../domain/types';
import type { OrderStatus } from '../domain/status';

/**
 * Notification ledger giving at-most-once SMS per (orderId, status) (FR-11, DR-07, DR-08).
 * States: CLAIMED -> SENT | FAILED | SKIPPED.
 *
 * Logging: ids and statuses only; never message bodies or phone numbers.
 */
export interface NotificationLedger {
  /**
   * Atomic insert-if-absent of a CLAIMED entry for (orderId, status).
   * Resolves `true` only for the single caller that created the entry; every other
   * concurrent or later caller (including after restart) gets `false` and must send
   * nothing. The claim must be durable before the caller sends, so a crash leaves
   * CLAIMED and the message is never auto-resent.
   */
  claim(orderId: string, status: OrderStatus): Promise<boolean>;

  /**
   * Move an existing entry to a new state (SENT, FAILED or SKIPPED).
   * Idempotent for the same state. Rejects if there is no claimed entry for the key,
   * which indicates a programming error.
   */
  mark(orderId: string, status: OrderStatus, state: LedgerState): Promise<void>;

  /**
   * Entries still CLAIMED and older than `olderThanMs`, for startup logging and
   * manual reconcile. Never triggers a resend.
   */
  listStaleClaimed(olderThanMs: number): Promise<readonly LedgerEntry[]>;
}
