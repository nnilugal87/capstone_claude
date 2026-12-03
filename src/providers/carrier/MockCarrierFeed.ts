import { carrierEventSchema } from '../../api/schemas/carrierEvent.schema';
import { mapCarrierState } from '../../domain/status';
import { parseJsonBody, verifyWebhook } from '../webhookSignature';
import type { RawInboundRequest } from '../sms/SmsProvider';
import type { CarrierFeed, CarrierStatusEvent } from './CarrierFeed';

export interface MockCarrierFeedOptions {
  readonly webhookSecret: string;
  readonly maxSkewSeconds: number;
  readonly nowMs?: () => number;
}

/**
 * CarrierFeed for tests and local runs (FR-5, FR-6, NFR-11, DR-15). Payload is JSON
 * `{eventId, orderId, status, eta?, lat?, lon?}` where `status` is the raw carrier state.
 * `StatusEvent.at` is the receipt time (the signed timestamp is only a freshness proof).
 */
export class MockCarrierFeed implements CarrierFeed {
  constructor(private readonly options: MockCarrierFeedOptions) {}

  verifyAndParse(request: RawInboundRequest): CarrierStatusEvent | null {
    try {
      const { webhookSecret, maxSkewSeconds, nowMs } = this.options;
      if (!verifyWebhook(request, { secret: webhookSecret, maxSkewSeconds, nowMs })) return null;
      const parsed = carrierEventSchema.safeParse(parseJsonBody(request.rawBody));
      if (!parsed.success) return null;
      const { eventId, orderId, status: rawState, eta, lat, lon } = parsed.data;
      const status = mapCarrierState(rawState);
      if (status === undefined) return null;
      const at = new Date((nowMs ?? Date.now)()).toISOString();
      return {
        eventId,
        orderId,
        status,
        at,
        ...(eta !== undefined && { eta }),
        ...(lat !== undefined && lon !== undefined && { lat, lon }),
      };
    } catch {
      return null;
    }
  }
}
