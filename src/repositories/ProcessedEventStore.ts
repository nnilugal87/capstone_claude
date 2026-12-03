/**
 * Dedupe store for carrier event ids (FR-11, DR-06, DR-07).
 *
 * Logging: event ids may be logged; they carry no PII.
 */
export interface ProcessedEventStore {
  /**
   * Atomically record `eventId` as processed.
   * Resolves `true` if this call recorded it first, `false` if it was already seen.
   * Of N concurrent calls with the same id exactly one resolves `true`. The record is
   * durable, so duplicates after restart also resolve `false`.
   */
  markProcessed(eventId: string): Promise<boolean>;

  /** Non-mutating check whether `eventId` has been recorded. */
  hasProcessed(eventId: string): Promise<boolean>;
}
