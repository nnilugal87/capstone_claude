import type { OrderStatus } from './status';

/** Order record (architecture s5). Contact values are stored normalised; no name or address. */
export interface Order {
  readonly id: string;
  /** E.164 normalised phone. */
  readonly phoneE164: string;
  /** Lower-cased, trimmed email. */
  readonly emailLower: string;
  readonly status: OrderStatus;
  /** ISO date string or null when unknown. */
  readonly eta: string | null;
  readonly lat: number | null;
  readonly lon: number | null;
  readonly smsOptIn: boolean;
  /** ISO datetime of opt-in, or null if never opted in. */
  readonly optInAt: string | null;
  /** Optional ISO datetime at which each status was reached. Absent entries render as null (T-19). */
  readonly statusTimestamps?: Readonly<Partial<Record<OrderStatus, string>>>;
}

export interface StatusEvent {
  readonly orderId: string;
  readonly status: OrderStatus;
  /** ISO datetime. */
  readonly at: string;
  readonly eventId: string;
}

/** Opt-out is keyed by phone, not order (A1, FR-13). */
export interface Consent {
  readonly phoneE164: string;
  readonly optedOut: boolean;
  readonly optedOutAt: string | null;
}

/** Ledger states: CLAIMED -> SENT | FAILED | SKIPPED. Unique key is (orderId, status). */
export const LedgerState = {
  CLAIMED: 'CLAIMED',
  SENT: 'SENT',
  FAILED: 'FAILED',
  SKIPPED: 'SKIPPED',
} as const;

export type LedgerState = (typeof LedgerState)[keyof typeof LedgerState];

export interface LedgerEntry {
  readonly orderId: string;
  readonly status: OrderStatus;
  readonly state: LedgerState;
  readonly updatedAt: string;
}

export interface ProcessedEvent {
  readonly eventId: string;
  readonly at: string;
}
