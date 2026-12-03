import type { Order } from '../domain/types';
import { OrderStatus, STATUS_ORDER } from '../domain/status';
import type { VerificationService } from './VerificationService';

/**
 * Tracking view model (FR-4, FR-5, FR-6, NFR-5, DR-18).
 *
 * Output minimisation: the view is built field by field from a whitelist (status, step states,
 * timestamps, ETA, coordinates). No other Order field is ever copied, and the contact is not echoed.
 *
 * Failure: verification failure is returned as the same uniform `{ found: false }` with no reason.
 * Repository errors from verification propagate as rejections (never mapped to not found).
 *
 * Timeline semantics (DR-18): every status is listed in order, each marked completed, current or
 * upcoming. A timestamp is shown only for reached steps (completed or current) and only when stored.
 * ETA is suppressed (null) once DELIVERED because it is no longer meaningful.
 */

export type StepState = 'completed' | 'current' | 'upcoming';

export interface TrackingStep {
  readonly status: OrderStatus;
  readonly label: string;
  readonly state: StepState;
  readonly completedAt: string | null;
}

export interface TrackingView {
  readonly orderId: string;
  readonly currentStatus: OrderStatus;
  readonly steps: readonly TrackingStep[];
  readonly estimatedDelivery: string | null;
  readonly location: { readonly lat: number; readonly lon: number } | null;
}

export type TrackingResult =
  | { readonly found: false }
  | { readonly found: true; readonly view: TrackingView };

export interface TrackingService {
  track(orderId: unknown, contact: unknown): Promise<TrackingResult>;
}

export interface TrackingServiceDeps {
  readonly verificationService: VerificationService;
}

const LABELS: Readonly<Record<OrderStatus, string>> = {
  CONFIRMED: 'Confirmed',
  SHIPPED: 'Shipped',
  OUT_FOR_DELIVERY: 'Out for Delivery',
  DELIVERED: 'Delivered',
};

const MAX_ABS_LAT = 90;
const MAX_ABS_LON = 180;

function toIso(value: string | undefined | null): string | null {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function buildLocation(order: Order): TrackingView['location'] {
  const { lat, lon } = order;
  if (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= MAX_ABS_LAT &&
    Math.abs(lon) <= MAX_ABS_LON
  ) {
    return { lat, lon };
  }
  return null;
}

function buildView(order: Order): TrackingView {
  const currentIndex = STATUS_ORDER.indexOf(order.status);
  const steps = STATUS_ORDER.map((status, i): TrackingStep => {
    const state: StepState = i < currentIndex ? 'completed' : i === currentIndex ? 'current' : 'upcoming';
    return {
      status,
      label: LABELS[status],
      state,
      completedAt: state === 'upcoming' ? null : toIso(order.statusTimestamps?.[status]),
    };
  });
  return {
    orderId: order.id,
    currentStatus: order.status,
    steps,
    estimatedDelivery: order.status === OrderStatus.DELIVERED ? null : toIso(order.eta),
    location: buildLocation(order),
  };
}

export function createTrackingService(deps: TrackingServiceDeps): TrackingService {
  return {
    async track(orderId: unknown, contact: unknown): Promise<TrackingResult> {
      const result = await deps.verificationService.verify(orderId, contact);
      if (!result.ok) return { found: false };
      return { found: true, view: buildView(result.order) };
    },
  };
}
