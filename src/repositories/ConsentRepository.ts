import type { Consent } from '../domain/types';

/**
 * SMS consent store (FR-7, FR-10, FR-13, NFR-6, A1).
 *
 * Consent is keyed by E.164 normalised phone number, not by order, so an opt-out applies
 * to every order sharing that phone, including phones that have no order.
 * Callers must normalise before calling; implementations must not guess.
 *
 * Logging: the phone number is PII. Never log it unmasked.
 */
export interface ConsentRepository {
  /**
   * Current consent for a phone. Resolves `undefined` when nothing is recorded
   * (callers must treat that as "no recorded opt-out"; order-level opt-in is separate).
   */
  getConsent(phoneE164: string): Promise<Consent | undefined>;

  /**
   * Record an opt-out with a timestamp. Idempotent.
   * Resolves `true` if state changed (was not opted out), `false` if already opted out
   * so callers send the confirmation message only once. Must be atomic under
   * concurrent calls: exactly one caller observes `true`.
   */
  setOptOut(phoneE164: string): Promise<boolean>;

  /**
   * Clear a previous opt-out after an explicit new opt-in. Idempotent.
   * Resolves `true` if state changed (was opted out), `false` otherwise.
   */
  setOptIn(phoneE164: string): Promise<boolean>;
}
