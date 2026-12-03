import type { Order } from '../../src/domain/types';
import { InMemoryOrderRepository } from '../../src/repositories/InMemoryOrderRepository';
import { createVerificationService } from '../../src/services/VerificationService';
import type { VerificationService } from '../../src/services/VerificationService';
import { createTrackingService } from '../../src/services/TrackingService';

const PHONE = '+14155552671';
const EMAIL = 'jane.doe@example.com';

const TS = {
  CONFIRMED: '2026-12-01T09:00:00.000Z',
  SHIPPED: '2026-12-02T10:00:00.000Z',
  OUT_FOR_DELIVERY: '2026-12-03T07:30:00.000Z',
  DELIVERED: '2026-12-03T15:00:00.000Z',
} as const;

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'ORD-100001',
    phoneE164: PHONE,
    emailLower: EMAIL,
    status: 'CONFIRMED',
    eta: '2026-12-10',
    lat: 41.8781,
    lon: -87.6298,
    smsOptIn: true,
    optInAt: '2026-11-28T14:05:00.000Z',
    statusTimestamps: { ...TS },
    ...overrides,
  };
}

function build(order: Order) {
  const repo = new InMemoryOrderRepository([order]);
  const verificationService = createVerificationService({
    orderRepository: repo,
    defaultRegion: 'US',
    digestKey: 'k-test',
  });
  return { repo, service: createTrackingService({ verificationService }) };
}

async function view(order: Order, contact: string = EMAIL) {
  const result = await build(order).service.track(order.id, contact);
  if (!result.found) throw new Error('expected found');
  return result.view;
}

describe('TrackingService', () => {
  const labels = ['Confirmed', 'Shipped', 'Out for Delivery', 'Delivered'];
  const statuses = ['CONFIRMED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;

  it.each(statuses.map((s, i) => [s, i] as const))('timeline for %s', async (status, idx) => {
    const v = await view(makeOrder({ status }));
    expect(v.orderId).toBe('ORD-100001');
    expect(v.currentStatus).toBe(status);
    expect(v.steps.map((s) => s.status)).toEqual([...statuses]);
    expect(v.steps.map((s) => s.label)).toEqual(labels);
    v.steps.forEach((step, i) => {
      const state = i < idx ? 'completed' : i === idx ? 'current' : 'upcoming';
      expect(step.state).toBe(state);
      // Timestamps only for completed and current (reached) steps.
      expect(step.completedAt).toBe(i <= idx ? TS[statuses[i] as keyof typeof TS] : null);
    });
  });

  it('does not expose a timestamp for steps not yet reached even if stored', async () => {
    const v = await view(makeOrder({ status: 'SHIPPED' }));
    expect(v.steps[2]?.completedAt).toBeNull();
    expect(v.steps[3]?.completedAt).toBeNull();
  });

  it('gives null completedAt when no timestamps are stored', async () => {
    const order = makeOrder({ status: 'SHIPPED' });
    const bare: Order = { ...order };
    delete (bare as { statusTimestamps?: unknown }).statusTimestamps;
    const v = await view(bare);
    expect(v.steps.map((s) => s.completedAt)).toEqual([null, null, null, null]);
    expect(v.steps.map((s) => s.state)).toEqual(['completed', 'current', 'upcoming', 'upcoming']);
  });

  it('returns ETA as ISO date string', async () => {
    const v = await view(makeOrder({ eta: '2026-12-10' }));
    expect(v.estimatedDelivery).toBe('2026-12-10T00:00:00.000Z');
  });

  it('returns null ETA when missing', async () => {
    expect((await view(makeOrder({ eta: null }))).estimatedDelivery).toBeNull();
  });

  it('returns null ETA when unparseable', async () => {
    const stub: VerificationService = {
      verify: async () => ({ ok: true, order: makeOrder({ eta: 'not-a-date' }) }),
    };
    const r = await createTrackingService({ verificationService: stub }).track('x', 'y');
    expect(r.found && r.view.estimatedDelivery).toBeNull();
  });

  it('suppresses ETA once delivered', async () => {
    const v = await view(makeOrder({ status: 'DELIVERED', eta: '2026-12-10' }));
    expect(v.estimatedDelivery).toBeNull();
  });

  it('returns location when both coordinates are present', async () => {
    expect((await view(makeOrder())).location).toEqual({ lat: 41.8781, lon: -87.6298 });
  });

  it('returns null location when coordinates are missing', async () => {
    expect((await view(makeOrder({ lat: null, lon: null }))).location).toBeNull();
  });

  it.each([
    ['lat only', { lat: 10, lon: null }],
    ['lon only', { lat: null, lon: 10 }],
    ['lat out of range', { lat: 91, lon: 10 }],
    ['lon out of range', { lat: 10, lon: -181 }],
    ['non finite', { lat: Number.NaN, lon: 10 }],
  ])('returns null location for %s', async (_n, coords) => {
    const stub: VerificationService = {
      verify: async () => ({ ok: true, order: makeOrder(coords) }),
    };
    const r = await createTrackingService({ verificationService: stub }).track('x', 'y');
    expect(r.found && r.view.location).toBeNull();
  });

  it('contains no contact or other order fields', async () => {
    const v = await view(makeOrder({ status: 'OUT_FOR_DELIVERY' }), PHONE);
    const json = JSON.stringify(v);
    expect(json).not.toContain('4155552671');
    expect(json).not.toContain(EMAIL);
    expect(json).not.toContain('example.com');
    const keys: string[] = [];
    const walk = (x: unknown): void => {
      if (Array.isArray(x)) x.forEach(walk);
      else if (typeof x === 'object' && x !== null) {
        for (const [k, val] of Object.entries(x)) {
          keys.push(k.toLowerCase());
          walk(val);
        }
      }
    };
    walk(v);
    for (const banned of ['phone', 'email', 'contact', 'name', 'address', 'digest', 'smsoptin', 'optinat']) {
      expect(keys.some((k) => k.includes(banned))).toBe(false);
    }
    expect(Object.keys(v).sort()).toEqual(
      ['currentStatus', 'estimatedDelivery', 'location', 'orderId', 'steps'].sort(),
    );
  });

  it('returns the uniform failure unchanged for wrong contact, unknown order and malformed input', async () => {
    const { service } = build(makeOrder());
    expect(await service.track('ORD-100001', 'other@example.com')).toEqual({ found: false });
    expect(await service.track('ORD-999999', EMAIL)).toEqual({ found: false });
    expect(await service.track(42, {})).toEqual({ found: false });
    expect(Object.keys(await service.track('ORD-100001', 'x'))).toEqual(['found']);
  });

  it('propagates repository errors instead of mapping to found:false', async () => {
    const boom = new Error('disk gone');
    const verificationService: VerificationService = {
      verify: async () => {
        throw boom;
      },
    };
    await expect(
      createTrackingService({ verificationService }).track('ORD-100001', EMAIL),
    ).rejects.toBe(boom);
  });

  it('returns a fresh object that does not alias the repository', async () => {
    const { repo, service } = build(makeOrder({ status: 'SHIPPED' }));
    const r = await service.track('ORD-100001', EMAIL);
    if (!r.found) throw new Error('expected found');
    (r.view.steps[0] as { state: string }).state = 'hacked';
    (r.view as { currentStatus: string }).currentStatus = 'DELIVERED';
    if (r.view.location) (r.view.location as { lat: number }).lat = 0;
    const again = await service.track('ORD-100001', EMAIL);
    expect(again.found && again.view.currentStatus).toBe('SHIPPED');
    expect(again.found && again.view.steps[0]?.state).toBe('completed');
    expect(again.found && again.view.location?.lat).toBe(41.8781);
    expect((await repo.findById('ORD-100001'))?.status).toBe('SHIPPED');
  });
});
