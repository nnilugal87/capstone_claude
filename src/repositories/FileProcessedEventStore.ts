import { z } from 'zod';
import type { ProcessedEventStore } from './ProcessedEventStore';
import { JsonFileStore } from './JsonFileStore';

/**
 * File-backed processed carrier-event store (FR-11, DR-06, DR-07) on top of JsonFileStore.
 *
 * Document: `{ "<eventId>": "<ISO time first processed>" }`. No PII is stored.
 * `markProcessed` is insert-if-absent inside `store.update` (serialised, fsynced, renamed), so of N
 * concurrent duplicates exactly one resolves true and the record survives a restart. A corrupt file
 * fails closed (default store policy): forgetting processed ids would allow replayed events.
 *
 * Retention (bounded growth). A replayed event is only accepted by the webhook while its timestamp
 * is inside WEBHOOK_MAX_SKEW_SECONDS (default 300 s); the HMAC/timestamp check rejects anything
 * older before dedupe is consulted. An id therefore only needs remembering for about that window.
 * We keep it for DEFAULT_RETENTION_MS = 7 days (about 2000x the default window), which also covers
 * operators raising the skew setting and long clock drift. Entries older than the retention are
 * pruned during `markProcessed`. Optional `maxEntries` (default 100 000) evicts the oldest entries
 * when exceeded, but only entries older than MIN_RETENTION_MS (1 hour, still 12x the default
 * window); newer entries are never evicted, so the cap can be exceeded briefly under a flood but a
 * still-replayable event is never forgotten. `retentionMs` below MIN_RETENTION_MS is rejected.
 *
 * Errors never echo caller-supplied ids.
 */

export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_RETENTION_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_ENTRIES = 100_000;

export interface FileProcessedEventStoreOptions {
  dataDir: string;
  /** Defaults to `processed-events.json`. */
  fileName?: string;
  /** Clock for entry timestamps and pruning (tests). */
  now?: () => Date;
  /** Entries older than this are forgotten. Default 7 days; minimum 1 hour. */
  retentionMs?: number;
  /** Soft cap; oldest entries beyond MIN_RETENTION_MS are evicted first. Default 100 000. */
  maxEntries?: number;
}

const EVENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const docSchema = z.record(z.string().regex(EVENT_ID), z.string().datetime());
type EventDoc = z.infer<typeof docSchema>;

function assertEventId(eventId: unknown): asserts eventId is string {
  if (typeof eventId !== 'string' || !EVENT_ID.test(eventId)) {
    throw new Error('Invalid event id');
  }
}

export async function createFileProcessedEventStore(
  options: FileProcessedEventStoreOptions,
): Promise<ProcessedEventStore> {
  const now = options.now ?? (() => new Date());
  const retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  if (!Number.isFinite(retentionMs) || retentionMs < MIN_RETENTION_MS) {
    throw new Error('Invalid retention for processed event store');
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new Error('Invalid maxEntries for processed event store');
  }

  const store = new JsonFileStore<EventDoc>({
    dataDir: options.dataDir,
    fileName: options.fileName ?? 'processed-events.json',
    defaultValue: () => ({}),
    validate: (raw) => docSchema.parse(raw),
    onCorrupt: 'throw',
  });
  await store.load();

  const isExpired = (recordedAt: string, nowMs: number): boolean =>
    Date.parse(recordedAt) < nowMs - retentionMs;

  /** Returns a new document without expired entries and, if over the cap, the oldest evictable. */
  function prune(doc: EventDoc, nowMs: number): EventDoc {
    const live = Object.entries(doc).filter(([, at]) => !isExpired(at, nowMs));
    const excess = live.length - maxEntries;
    if (excess > 0) {
      const evictable = live
        .filter(([, at]) => Date.parse(at) < nowMs - MIN_RETENTION_MS)
        .sort((x, y) => Date.parse(x[1]) - Date.parse(y[1]))
        .slice(0, excess)
        .map(([id]) => id);
      const drop = new Set(evictable);
      return Object.fromEntries(live.filter(([id]) => !drop.has(id)));
    }
    return Object.fromEntries(live);
  }

  return {
    async markProcessed(eventId: string): Promise<boolean> {
      assertEventId(eventId);
      let first = false;
      await store.update((draft) => {
        const nowMs = now().getTime();
        const pruned = prune(draft, nowMs);
        if (pruned[eventId] === undefined) {
          pruned[eventId] = new Date(nowMs).toISOString();
          first = true;
        }
        return prune(pruned, nowMs);
      });
      return first;
    },

    async hasProcessed(eventId: string): Promise<boolean> {
      assertEventId(eventId);
      const doc = await store.load();
      const recordedAt = doc[eventId];
      return recordedAt !== undefined && !isExpired(recordedAt, now().getTime());
    },
  };
}
