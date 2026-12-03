import { z } from 'zod';
import { ORDER_ID_PATTERN } from '../../domain/status';

export const MIN_CONTACT_LENGTH = 3;
export const MAX_CONTACT_LENGTH = 254;
const MAX_ORDER_ID_LENGTH = 16; // 'ORD-' + 12; rejects huge strings before the regex runs
/** C0/C1 control characters and invisible format characters (bidi overrides, zero-width). */
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

/** POST /api/track body (architecture s6.1). Format of `contact` is checked by verification. */
export const trackRequestSchema = z.strictObject({
  orderId: z.string().max(MAX_ORDER_ID_LENGTH).regex(ORDER_ID_PATTERN),
  contact: z
    .string()
    .trim()
    .min(MIN_CONTACT_LENGTH)
    .max(MAX_CONTACT_LENGTH)
    .refine((c) => !CONTROL_OR_FORMAT.test(c)),
});

export type TrackRequest = z.infer<typeof trackRequestSchema>;

export type TrackParseResult =
  { readonly ok: true; readonly value: TrackRequest } | { readonly ok: false };

/** The single failure value: no issues, paths or echoed input (NFR-1, FR-14). */
export const TRACK_FAILURE: { readonly ok: false } = Object.freeze({ ok: false as const });

/**
 * Parses a track request body. Every failure (shape, field, extra key, prototype keys) yields the
 * same TRACK_FAILURE so the HTTP layer can answer identically to a wrong contact. Never throws.
 */
export function parseTrackRequest(body: unknown): TrackParseResult {
  try {
    const parsed = trackRequestSchema.safeParse(body);
    if (!parsed.success) return TRACK_FAILURE;
    return { ok: true, value: parsed.data };
  } catch {
    return TRACK_FAILURE;
  }
}
