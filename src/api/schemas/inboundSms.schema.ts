import { z } from 'zod';
import { normalisePhone } from '../../services/contact';

/** Longest inbound SMS body accepted (a few concatenated segments). */
export const MAX_INBOUND_BODY_LENGTH = 1600;
const MAX_FROM_LENGTH = 32;

/** Inbound SMS webhook payload (architecture s6.3). */
export const inboundSmsSchema = z.strictObject({
  from: z.string().min(1).max(MAX_FROM_LENGTH),
  body: z.string().max(MAX_INBOUND_BODY_LENGTH),
});

export type InboundSmsPayload = z.infer<typeof inboundSmsSchema>;

export interface ParsedInboundSms {
  readonly fromE164: string;
  readonly body: string;
}

/** Validates the payload and normalises `from` to E.164; null on any failure. Never throws. */
export function parseInboundSms(payload: unknown, defaultRegion: string): ParsedInboundSms | null {
  const parsed = inboundSmsSchema.safeParse(payload);
  if (!parsed.success) return null;
  const fromE164 = normalisePhone(parsed.data.from, defaultRegion);
  return fromE164 === null ? null : { fromE164, body: parsed.data.body };
}
