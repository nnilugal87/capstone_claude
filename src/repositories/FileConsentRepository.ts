import { z } from 'zod';
import type { Consent } from '../domain/types';
import { maskPhone } from '../services/contact';
import type { ConsentRepository } from './ConsentRepository';
import { JsonFileStore } from './JsonFileStore';

/**
 * File-backed consent store (FR-7, FR-10, FR-13, NFR-6, A1, DR-16) on top of JsonFileStore.
 *
 * Keys are E.164 phone numbers; callers normalise first and non-E.164 keys are rejected (never
 * guessed). Phones are stored as keys in the data file (unavoidable), so errors and logs only
 * ever carry maskPhone output. A corrupt file fails closed (default store policy): forgetting
 * opt-outs would re-enable SMS to opted-out numbers.
 *
 * DR-11 (re-opt-in deferred): `setOptIn` NEVER clears an opt-out; it resolves `false` always,
 * both for opted-out phones (state intentionally unchanged) and for phones with no record
 * (nothing to clear, nothing recorded). Opted-out stays blocked until a future START design (T-46).
 */

export interface FileConsentRepositoryOptions {
  dataDir: string;
  /** Defaults to `consent.json`. */
  fileName?: string;
  /** Clock for opt-out timestamps (tests). */
  now?: () => Date;
}

const E164 = /^\+[1-9]\d{6,14}$/;

const recordSchema = z.object({ optedOut: z.boolean(), optedOutAt: z.string().nullable() });
const docSchema = z.record(z.string().regex(E164), recordSchema);
type ConsentDoc = z.infer<typeof docSchema>;

function assertE164(phone: unknown): asserts phone is string {
  if (typeof phone !== 'string' || !E164.test(phone)) {
    throw new Error(`Consent key must be an E.164 phone number (got ${maskPhone(phone)})`);
  }
}

export async function createFileConsentRepository(
  options: FileConsentRepositoryOptions,
): Promise<ConsentRepository> {
  const now = options.now ?? (() => new Date());
  const store = new JsonFileStore<ConsentDoc>({
    dataDir: options.dataDir,
    fileName: options.fileName ?? 'consent.json',
    defaultValue: () => ({}),
    validate: (raw) => docSchema.parse(raw),
    onCorrupt: 'throw',
  });
  await store.load();

  return {
    async getConsent(phoneE164: string): Promise<Consent | undefined> {
      assertE164(phoneE164);
      const record = (await store.load())[phoneE164];
      return record ? { phoneE164, ...record } : undefined;
    },

    async setOptOut(phoneE164: string): Promise<boolean> {
      assertE164(phoneE164);
      let changed = false;
      // Mutator runs inside the store's serialised queue, so the check-and-set is atomic.
      await store.update((draft) => {
        if (draft[phoneE164]?.optedOut) return;
        draft[phoneE164] = { optedOut: true, optedOutAt: now().toISOString() };
        changed = true;
      });
      return changed;
    },

    async setOptIn(phoneE164: string): Promise<boolean> {
      assertE164(phoneE164);
      return false;
    },
  };
}
