import { z } from 'zod';
import { isOrderId, mapCarrierState } from '../../domain/status';
import { parseJsonBody, verifyWebhook } from '../webhookSignature';
import type { RawInboundRequest } from '../sms/SmsProvider';
import type { CarrierFeed, CarrierStatusEvent } from './CarrierFeed';

/** Same charset and length as FileProcessedEventStore accepts. */
const EVENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_STATE_LENGTH = 64;

const payloadSchema = z
  .strictObject({
    eventId: z.string().regex(EVENT_ID),
    orderId: z.string().refine(isOrderId),
    status: z.string().min(1).max(MAX_STATE_LENGTH),
    eta: z.string().datetime({ offset: true }).optional(),
    lat: z.number().min(-90).max(90).optional(),
    lon: z.number().min(-180).max(180).optional(),
  })
  .refine((p) => (p.lat === undefined) === (p.lon === undefined));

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
      const parsed = payloadSchema.safeParse(parseJsonBody(request.rawBody));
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
