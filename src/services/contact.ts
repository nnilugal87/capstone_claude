import { createHmac, timingSafeEqual } from 'node:crypto';
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

/**
 * Contact normalisation and digest helpers (FR-3, A3, NFR-3, DR-04).
 * No function here throws on bad input (digest key misuse excepted: a programming error).
 */

export type ContactType = 'phone' | 'email';

export interface ClassifiedContact {
  type: ContactType;
  value: string;
}

/** Longest sensible raw phone input (E.164 is 15 digits; allows punctuation and spacing). */
const MAX_PHONE_INPUT_LENGTH = 32;
/** RFC 5321 maximum address length. */
const MAX_EMAIL_LENGTH = 254;
const PHONE_CHARS = /^[+\d\s().-]+$/;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const REGION_CODE = /^[A-Z]{2}$/;
const MASK_PREFIX = '***';
const VISIBLE_DIGITS = 4;

/** Returns E.164 (e.g. `+14155552671`) or null. Never throws. */
export function normalisePhone(raw: unknown, defaultRegion: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_PHONE_INPUT_LENGTH || !PHONE_CHARS.test(trimmed)) {
    return null;
  }
  if (typeof defaultRegion !== 'string' || !REGION_CODE.test(defaultRegion)) return null;
  try {
    const parsed = parsePhoneNumberFromString(trimmed, defaultRegion as CountryCode);
    return parsed?.isValid() ? parsed.number : null;
  } catch {
    return null;
  }
}

/** Returns trimmed lowercase email or null for clearly invalid input. Never throws. */
export function normaliseEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length > MAX_EMAIL_LENGTH || !EMAIL_SHAPE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

/** Picks phone or email; null when neither (callers cannot tell which check failed). */
export function classifyContact(raw: unknown, defaultRegion: string): ClassifiedContact | null {
  const phone = normalisePhone(raw, defaultRegion);
  if (phone !== null) return { type: 'phone', value: phone };
  const email = normaliseEmail(raw);
  if (email !== null) return { type: 'email', value: email };
  return null;
}

/**
 * Fixed-length (32 byte) HMAC-SHA256 digest so comparisons are length-independent (DR-04).
 * The key is injected by the caller (no config variable is defined for it in architecture s9;
 * VerificationService should supply a per-process random or configured secret). Never hardcode.
 */
export function contactDigest(value: string, key: string): Buffer {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('A non-empty digest key is required');
  }
  return createHmac('sha256', key)
    .update(typeof value === 'string' ? value : '')
    .digest();
}

/** Constant-time digest comparison; false (never throws) on length mismatch or bad input. */
export function digestsEqual(a: Buffer, b: Buffer): boolean {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** `***1234`: last four digits only; `***` for anything that is not phone-shaped. Never throws. */
export function maskPhone(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_PHONE_INPUT_LENGTH) return MASK_PREFIX;
  const trimmed = value.trim();
  if (!PHONE_CHARS.test(trimmed)) return MASK_PREFIX;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length <= VISIBLE_DIGITS) return MASK_PREFIX;
  return `${MASK_PREFIX}${digits.slice(-VISIBLE_DIGITS)}`;
}
