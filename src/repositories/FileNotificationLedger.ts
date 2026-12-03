import { z } from 'zod';
import { isOrderId, isOrderStatus } from '../domain/status';
import type { OrderStatus } from '../domain/status';
import { LedgerState } from '../domain/types';
import type { LedgerEntry } from '../domain/types';
import type { NotificationLedger } from './NotificationLedger';
import { JsonFileStore } from './JsonFileStore';

/**
 * File-backed notification ledger (FR-11, DR-07, DR-08, DR-16) on top of JsonFileStore.
 *
 * Document: `{ "<orderId>|<status>": { state, updatedAt } }`. No contact data is stored.
 * `claim` is insert-if-absent inside `store.update`, which is serialised and durable (fsync +
 * rename) before it resolves, so the caller only sends after the claim survives a crash. A corrupt
 * file fails closed (default store policy): forgetting the ledger would cause duplicate SMS.
 *
 * `mark` semantics: unknown key rejects; same state is an idempotent no-op (timestamp kept);
 * CLAIMED -> SENT | FAILED | SKIPPED is the only transition; moving to CLAIMED or changing a
 * terminal state to a different one rejects. Stale CLAIMED entries are only listed, never resent.
 *
 * Errors never echo caller-supplied ids or statuses.
 */

export interface FileNotificationLedgerOptions {
  dataDir: string;
  /** Defaults to `notification-ledger.json`. */
  fileName?: string;
  /** Clock for entry timestamps (tests). */
  now?: () => Date;
}

const stateSchema = z.enum(['CLAIMED', 'SENT', 'FAILED', 'SKIPPED']);
const KEY = /^(ORD-[A-Za-z0-9]{6,12})\|([A-Z_]+)$/;
const recordSchema = z.object({ state: stateSchema, updatedAt: z.string().datetime() });
const docSchema = z.record(
  z.string().refine((key) => {
    const match = KEY.exec(key);
    return match !== null && isOrderStatus(match[2]);
  }),
  recordSchema,
);
type LedgerDoc = z.infer<typeof docSchema>;

function keyOf(orderId: string, status: OrderStatus): string {
  return `${orderId}|${status}`;
}

function assertKey(orderId: unknown, status: unknown): asserts status is OrderStatus {
  if (!isOrderId(orderId)) throw new Error('Invalid order id for notification ledger');
  if (!isOrderStatus(status)) throw new Error('Invalid order status for notification ledger');
}

function isLedgerState(value: unknown): value is LedgerState {
  return stateSchema.safeParse(value).success;
}

export async function createFileNotificationLedger(
  options: FileNotificationLedgerOptions,
): Promise<NotificationLedger> {
  const now = options.now ?? (() => new Date());
  const store = new JsonFileStore<LedgerDoc>({
    dataDir: options.dataDir,
    fileName: options.fileName ?? 'notification-ledger.json',
    defaultValue: () => ({}),
    validate: (raw) => docSchema.parse(raw),
    onCorrupt: 'throw',
  });
  await store.load();

  return {
    async claim(orderId: string, status: OrderStatus): Promise<boolean> {
      assertKey(orderId, status);
      const key = keyOf(orderId, status);
      let won = false;
      await store.update((draft) => {
        if (draft[key] !== undefined) return;
        draft[key] = { state: LedgerState.CLAIMED, updatedAt: now().toISOString() };
        won = true;
      });
      return won;
    },

    async mark(orderId: string, status: OrderStatus, state: LedgerState): Promise<void> {
      assertKey(orderId, status);
      if (!isLedgerState(state)) throw new Error('Invalid ledger state');
      const key = keyOf(orderId, status);
      await store.update((draft) => {
        const record = draft[key];
        if (record === undefined) throw new Error('No claimed entry for this ledger key');
        if (state === LedgerState.CLAIMED) throw new Error('Invalid ledger transition');
        if (record.state === state) return;
        if (record.state !== LedgerState.CLAIMED) {
          throw new Error('Invalid ledger transition');
        }
        draft[key] = { state, updatedAt: now().toISOString() };
      });
    },

    async listStaleClaimed(olderThanMs: number): Promise<readonly LedgerEntry[]> {
      if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
        throw new Error('olderThanMs must be a non-negative finite number');
      }
      const cutoff = now().getTime() - olderThanMs;
      const doc = await store.load();
      const entries: LedgerEntry[] = [];
      for (const [key, record] of Object.entries(doc)) {
        if (record.state !== LedgerState.CLAIMED) continue;
        if (new Date(record.updatedAt).getTime() > cutoff) continue;
        const match = KEY.exec(key);
        const status = match?.[2];
        if (match?.[1] === undefined || !isOrderStatus(status)) continue;
        entries.push({
          orderId: match[1],
          status,
          state: LedgerState.CLAIMED,
          updatedAt: record.updatedAt,
        });
      }
      return entries;
    },
  };
}
