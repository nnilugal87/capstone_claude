import { readFileSync } from 'node:fs';
import type { Order } from '../domain/types';
import { isForward, isOrderId, isOrderStatus, type OrderStatus } from '../domain/status';
import { normaliseEmail, normalisePhone } from '../services/contact';
import type { OrderRepository, TrackingUpdate } from './OrderRepository';

/**
 * In-memory order store backed by seed data (architecture s3, DR-07).
 *
 * Atomicity: each method body is synchronous (no await between check and write), and Node runs
 * one callback at a time, so `updateStatus` cannot interleave with another update.
 *
 * Seed validation errors name the field and array index only. They never include contact values.
 */

/** Region used only to validate that seed phones are already E.164 (the `+` makes it moot). */
const SEED_PHONE_REGION = 'US';
const MAX_ABS_LAT = 90;
const MAX_ABS_LON = 180;

export class InMemoryOrderRepository implements OrderRepository {
  private readonly orders = new Map<string, Order>();

  /** Validates every order; throws on the first invalid one. Stores private copies. */
  constructor(seed: readonly unknown[]) {
    seed.forEach((raw, index) => {
      const order = validateSeedOrder(raw, index);
      if (this.orders.has(order.id)) {
        throw new Error(`Invalid seed: duplicate order id at index ${index}`);
      }
      this.orders.set(order.id, order);
    });
  }

  async findById(id: string): Promise<Order | undefined> {
    const found = this.orders.get(id);
    if (found === undefined) return undefined;
    return found.statusTimestamps === undefined
      ? { ...found }
      : { ...found, statusTimestamps: { ...found.statusTimestamps } };
  }

  async updateStatus(
    id: string,
    from: OrderStatus,
    to: OrderStatus,
    tracking?: TrackingUpdate,
  ): Promise<boolean> {
    // Validate before touching state so a malformed update changes nothing.
    const trackingFields = tracking === undefined ? {} : toTrackingFields(tracking);
    const current = this.orders.get(id);
    if (current === undefined || current.status !== from || !isForward(from, to)) return false;
    // Replace rather than mutate so copies handed out earlier are never affected.
    this.orders.set(id, {
      ...current,
      ...trackingFields,
      status: to,
      statusTimestamps: { ...current.statusTimestamps, [to]: new Date().toISOString() },
    });
    return true;
  }
}

/** Validates a tracking update and returns a fresh object holding only the provided fields. */
function toTrackingFields(tracking: TrackingUpdate): Partial<Pick<Order, 'eta' | 'lat' | 'lon'>> {
  const { eta, lat, lon } = tracking;
  const invalid = (): never => {
    throw new Error('Invalid tracking update');
  };
  if (eta !== undefined && eta !== null && !isIsoParseable(eta)) invalid();
  if ((lat === undefined) !== (lon === undefined)) invalid();
  if (lat !== undefined && lon !== undefined && !areValidCoordinates(lat, lon)) invalid();
  return {
    ...(eta !== undefined && { eta }),
    ...(lat !== undefined && lon !== undefined && { lat, lon }),
  };
}

export function createInMemoryOrderRepository(orders: readonly unknown[]): InMemoryOrderRepository {
  return new InMemoryOrderRepository(orders);
}

/** Reads and validates a seed JSON file. Returns validated orders. Errors never echo contacts. */
export function loadSeedOrders(filePath: string): Order[] {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    throw new Error('Seed file could not be read');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Seed file is not valid JSON');
  }
  if (!Array.isArray(parsed)) throw new Error('Seed file must contain a JSON array');
  return parsed.map((raw, index) => validateSeedOrder(raw, index));
}

function fail(index: number, field: string): never {
  throw new Error(`Invalid seed order at index ${index}: invalid ${field}`);
}

function isIsoParseable(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !Number.isNaN(Date.parse(value));
}

function areValidCoordinates(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= MAX_ABS_LAT &&
    Math.abs(lon) <= MAX_ABS_LON
  );
}

function validateCoordinates(lat: unknown, lon: unknown, index: number): void {
  if (lat === null && lon === null) return;
  const valid = typeof lat === 'number' && typeof lon === 'number' && areValidCoordinates(lat, lon);
  if (!valid) fail(index, 'coordinates (lat and lon must both be set and in range, or both null)');
}

function validateSeedOrder(raw: unknown, index: number): Order {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Invalid seed order at index ${index}: expected an object`);
  }
  const o = raw as Record<string, unknown>;

  if (!isOrderId(o.id)) fail(index, 'id');
  if (!isOrderStatus(o.status)) fail(index, 'status');
  if (
    typeof o.phoneE164 !== 'string' ||
    normalisePhone(o.phoneE164, SEED_PHONE_REGION) !== o.phoneE164
  ) {
    fail(index, 'phone (must be valid E.164)');
  }
  if (typeof o.emailLower !== 'string' || normaliseEmail(o.emailLower) !== o.emailLower) {
    fail(index, 'email (must be valid and lower-case)');
  }
  if (o.eta !== null && !isIsoParseable(o.eta)) fail(index, 'eta');
  validateCoordinates(o.lat, o.lon, index);
  if (typeof o.smsOptIn !== 'boolean') fail(index, 'smsOptIn');
  if (o.smsOptIn ? !isIsoParseable(o.optInAt) : o.optInAt !== null && !isIsoParseable(o.optInAt)) {
    fail(index, 'optInAt (required when smsOptIn is true)');
  }

  const statusTimestamps = validateTimestamps(o.statusTimestamps, index);

  return {
    id: o.id,
    phoneE164: o.phoneE164,
    emailLower: o.emailLower,
    status: o.status,
    eta: o.eta as string | null,
    lat: o.lat as number | null,
    lon: o.lon as number | null,
    smsOptIn: o.smsOptIn,
    optInAt: o.optInAt as string | null,
    ...(statusTimestamps === undefined ? {} : { statusTimestamps }),
  };
}

/** Optional map of known status -> parseable ISO datetime. Absent is allowed. */
function validateTimestamps(
  raw: unknown,
  index: number,
): Partial<Record<OrderStatus, string>> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    fail(index, 'statusTimestamps');
  const out: Partial<Record<OrderStatus, string>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isOrderStatus(key) || !isIsoParseable(value)) fail(index, 'statusTimestamps');
    out[key] = value;
  }
  return out;
}
