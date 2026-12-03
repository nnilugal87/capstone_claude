import type { StatusEvent } from '../../domain/types';
import type { RawInboundRequest } from '../sms/SmsProvider';

/** Carrier status event: the domain event plus optional tracking data. */
export interface CarrierStatusEvent extends StatusEvent {
  /** ISO date string. */
  readonly eta?: string;
  readonly lat?: number;
  readonly lon?: number;
}

/**
 * Inbound carrier adapter (FR-5, FR-6, NFR-11, DR-06, DR-15).
 *
 * Isolates the carrier wire format and authentication from the rest of the app.
 * Logging: events carry order ids and coordinates; never log raw bodies or secrets.
 */
export interface CarrierFeed {
  /**
   * Verify the HMAC signature and timestamp of a carrier webhook (constant-time compare),
   * validate the payload at the boundary, and map it to a {@link CarrierStatusEvent}.
   * Resolves `null` for a missing/invalid/stale signature or malformed payload (unknown
   * status, bad coordinates, missing eventId); it must not throw for bad input.
   * Pure: it does not dedupe (see ProcessedEventStore) or touch the order store.
   */
  verifyAndParse(request: RawInboundRequest): CarrierStatusEvent | null;
}
