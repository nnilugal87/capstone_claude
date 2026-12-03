import { z } from 'zod';
import { isOrderId } from '../../domain/status';

/** Same charset and length as FileProcessedEventStore accepts. */
export const EVENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const MAX_CARRIER_STATE_LENGTH = 64;

/**
 * Carrier event payload (architecture s6.2, DR-20). `status` is the RAW carrier state: callers
 * map it with `mapCarrierState` and treat `undefined` (unknown state) as invalid.
 * lat and lon must be given together; zod rejects NaN and Infinity for numbers.
 */
export const carrierEventSchema = z
  .strictObject({
    eventId: z.string().regex(EVENT_ID_PATTERN),
    orderId: z.string().refine(isOrderId),
    status: z.string().min(1).max(MAX_CARRIER_STATE_LENGTH),
    eta: z.string().datetime({ offset: true }).optional(),
    lat: z.number().min(-90).max(90).optional(),
    lon: z.number().min(-180).max(180).optional(),
  })
  .refine((p) => (p.lat === undefined) === (p.lon === undefined));

export type CarrierEventPayload = z.infer<typeof carrierEventSchema>;
