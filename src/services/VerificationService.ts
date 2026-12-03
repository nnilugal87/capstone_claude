import { randomBytes } from 'node:crypto';
import type { Order } from '../domain/types';
import { isOrderId } from '../domain/status';
import type { OrderRepository } from '../repositories/OrderRepository';
import { classifyContact, contactDigest, digestsEqual } from './contact';

/**
 * Order ownership verification (FR-2, FR-3, FR-14, NFR-3, DR-04).
 *
 * Uniform failure: every negative outcome (malformed order id, malformed contact, unknown order,
 * wrong contact, phone/email type mismatch) returns the same `{ ok: false }` shape with no reason.
 *
 * Equal work: every call computes three HMAC digests (supplied value, stored phone, stored email)
 * and runs two `digestsEqual` (timingSafeEqual on fixed-length digests) calls, against the real
 * order when found or a random dummy record otherwise. Only the repository lookup is skipped for
 * a malformed order id. No strict timing floor (DR-21). A phone input can only match the phone
 * field and an email input only the email field.
 *
 * Repository errors: infrastructure failures propagate unchanged (rejected promise). They are
 * never mapped to success or to the uniform failure; the API layer must turn them into a generic
 * 500. Nothing is logged here, and contacts are never logged anywhere.
 */

export type VerificationResult =
  | { readonly ok: true; readonly order: Order }
  | { readonly ok: false };

export interface VerificationService {
  verify(orderId: unknown, contact: unknown): Promise<VerificationResult>;
}

export interface VerificationServiceDeps {
  readonly orderRepository: OrderRepository;
  readonly defaultRegion: string;
  /** HMAC key. Defaults to a per-process random key; inject only for deterministic tests. */
  readonly digestKey?: string;
}

const KEY_BYTES = 32;
const DUMMY_BYTES = 16;

const FAILURE: VerificationResult = Object.freeze({ ok: false as const });

function randomToken(): string {
  return randomBytes(DUMMY_BYTES).toString('hex');
}

export function createVerificationService(deps: VerificationServiceDeps): VerificationService {
  const key = deps.digestKey ?? randomBytes(KEY_BYTES).toString('hex');
  const dummy = { phone: `+${randomToken()}`, email: `${randomToken()}@dummy.invalid` };

  return {
    async verify(orderId: unknown, rawContact: unknown): Promise<VerificationResult> {
      const classified = classifyContact(rawContact, deps.defaultRegion);
      const order = isOrderId(orderId) ? await deps.orderRepository.findById(orderId) : undefined;

      const supplied = contactDigest(classified?.value ?? randomToken(), key);
      const storedPhone = contactDigest(order?.phoneE164 ?? dummy.phone, key);
      const storedEmail = contactDigest(order?.emailLower ?? dummy.email, key);
      const phoneEqual = digestsEqual(supplied, storedPhone);
      const emailEqual = digestsEqual(supplied, storedEmail);

      const matched =
        order !== undefined &&
        classified !== null &&
        (classified.type === 'phone' ? phoneEqual : emailEqual);

      return matched ? { ok: true, order } : FAILURE;
    },
  };
}
