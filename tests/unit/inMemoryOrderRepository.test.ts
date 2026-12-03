import path from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  InMemoryOrderRepository,
  createInMemoryOrderRepository,
  loadSeedOrders,
} from '../../src/repositories/InMemoryOrderRepository';
import { OrderStatus } from '../../src/domain/status';
import type { Order } from '../../src/domain/types';

const SEED_PATH = path.join(__dirname, '..', '..', 'data', 'orders.seed.json');

const SECRET_PHONE = '+14155550177';
const SECRET_EMAIL = 'leak.check@example.com';

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'ORD-TEST0001',
    phoneE164: '+14155550100',
    emailLower: 'a@example.com',
    status: OrderStatus.CONFIRMED,
    eta: '2026-12-10',
    lat: 10,
    lon: 20,
    smsOptIn: true,
    optInAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function expectRejectedWithoutLeak(order: unknown, messagePart: RegExp): void {
  let message = '';
  try {
    createInMemoryOrderRepository([order as Order]);
  } catch (err) {
    message = (err as Error).message;
  }
  expect(message).toMatch(messagePart);
  expect(message).not.toContain(SECRET_PHONE);
  expect(message).not.toContain(SECRET_EMAIL);
}

describe('InMemoryOrderRepository.findById', () => {
  it('returns the order when present', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    expect(await repo.findById('ORD-TEST0001')).toEqual(makeOrder());
  });

  it('returns undefined for an unknown id', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    expect(await repo.findById('ORD-NOPE0000')).toBeUndefined();
  });

  it('returns undefined for prototype-ish keys and empty input', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    expect(await repo.findById('__proto__')).toBeUndefined();
    expect(await repo.findById('constructor')).toBeUndefined();
    expect(await repo.findById('')).toBeUndefined();
  });

  it('returns a copy so callers cannot corrupt the store', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    const first = (await repo.findById('ORD-TEST0001')) as { status: string; phoneE164: string };
    first.status = 'DELIVERED';
    first.phoneE164 = '+10000000000';
    const second = await repo.findById('ORD-TEST0001');
    expect(second?.status).toBe(OrderStatus.CONFIRMED);
    expect(second?.phoneE164).toBe('+14155550100');
  });

  it('is not affected by later mutation of the input array objects', async () => {
    const input = { ...makeOrder() } as { status: string } & Order;
    const repo = createInMemoryOrderRepository([input]);
    input.status = 'DELIVERED';
    expect((await repo.findById('ORD-TEST0001'))?.status).toBe(OrderStatus.CONFIRMED);
  });
});

describe('InMemoryOrderRepository.updateStatus', () => {
  it('applies a forward change once and fails on stale from', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    expect(
      await repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.SHIPPED),
    ).toBe(true);
    expect(
      await repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.SHIPPED),
    ).toBe(false);
    expect((await repo.findById('ORD-TEST0001'))?.status).toBe(OrderStatus.SHIPPED);
  });

  it('fails when from is stale even if to is forward of the stored status', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    await repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.SHIPPED);
    expect(
      await repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.DELIVERED),
    ).toBe(false);
    expect((await repo.findById('ORD-TEST0001'))?.status).toBe(OrderStatus.SHIPPED);
  });

  it('allows skipping forward steps', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    expect(
      await repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.DELIVERED),
    ).toBe(true);
  });

  it('rejects same-status transitions', async () => {
    const repo = createInMemoryOrderRepository([makeOrder({ status: OrderStatus.SHIPPED })]);
    expect(await repo.updateStatus('ORD-TEST0001', OrderStatus.SHIPPED, OrderStatus.SHIPPED)).toBe(
      false,
    );
  });

  it('rejects backward transitions and leaves status unchanged', async () => {
    const repo = createInMemoryOrderRepository([makeOrder({ status: OrderStatus.SHIPPED })]);
    expect(
      await repo.updateStatus('ORD-TEST0001', OrderStatus.SHIPPED, OrderStatus.CONFIRMED),
    ).toBe(false);
    expect((await repo.findById('ORD-TEST0001'))?.status).toBe(OrderStatus.SHIPPED);
  });

  it('returns false for an unknown order', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    expect(
      await repo.updateStatus('ORD-NOPE0000', OrderStatus.CONFIRMED, OrderStatus.SHIPPED),
    ).toBe(false);
  });

  it('does not mutate an object handed out earlier', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    const before = await repo.findById('ORD-TEST0001');
    await repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.SHIPPED);
    expect(before?.status).toBe(OrderStatus.CONFIRMED);
  });

  it('yields exactly one winner for concurrent identical updates', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.SHIPPED),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('yields exactly one winner for concurrent conflicting targets from the same from', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    const results = await Promise.all([
      repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.SHIPPED),
      repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.OUT_FOR_DELIVERY),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results[0]).toBe(true);
    expect((await repo.findById('ORD-TEST0001'))?.status).toBe(OrderStatus.SHIPPED);
  });

  it('only one of two orderings wins when the reverse order arrives first', async () => {
    const repo = createInMemoryOrderRepository([makeOrder()]);
    const results = await Promise.all([
      repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.OUT_FOR_DELIVERY),
      repo.updateStatus('ORD-TEST0001', OrderStatus.CONFIRMED, OrderStatus.SHIPPED),
    ]);
    expect(results).toEqual([true, false]);
    expect((await repo.findById('ORD-TEST0001'))?.status).toBe(OrderStatus.OUT_FOR_DELIVERY);
  });
});

describe('seed validation', () => {
  it('rejects a malformed id', () => {
    expectRejectedWithoutLeak(makeOrder({ id: 'ORD-12' }), /id/i);
    expectRejectedWithoutLeak(makeOrder({ id: 'XYZ-123456' }), /id/i);
  });

  it('rejects duplicate ids', () => {
    expect(() => createInMemoryOrderRepository([makeOrder(), makeOrder()])).toThrow(/duplicate/i);
  });

  it('rejects an unknown status', () => {
    expectRejectedWithoutLeak({ ...makeOrder(), status: 'LOST' }, /status/i);
  });

  it('rejects a non-normalised phone without echoing it', () => {
    expectRejectedWithoutLeak(makeOrder({ phoneE164: '(415) 555-0177' }), /phone/i);
    expectRejectedWithoutLeak(makeOrder({ phoneE164: '+1415555017' }), /phone/i);
  });

  it('rejects a non-normalised email without echoing it', () => {
    expectRejectedWithoutLeak(makeOrder({ emailLower: 'Leak.Check@Example.com' }), /email/i);
    expectRejectedWithoutLeak(makeOrder({ emailLower: 'not-an-email' }), /email/i);
  });

  it('rejects a lone coordinate and out-of-range coordinates', () => {
    expectRejectedWithoutLeak(makeOrder({ lat: 10, lon: null }), /coordinates/i);
    expectRejectedWithoutLeak(makeOrder({ lat: null, lon: 10 }), /coordinates/i);
    expectRejectedWithoutLeak(makeOrder({ lat: 91, lon: 0 }), /coordinates/i);
    expectRejectedWithoutLeak(makeOrder({ lat: 0, lon: -181 }), /coordinates/i);
    expectRejectedWithoutLeak(makeOrder({ lat: Number.NaN, lon: 0 }), /coordinates/i);
  });

  it('rejects an unparseable eta', () => {
    expectRejectedWithoutLeak(makeOrder({ eta: 'next tuesday' }), /eta/i);
    expectRejectedWithoutLeak(makeOrder({ eta: '' }), /eta/i);
  });

  it('rejects opt-in without optInAt and a bad optInAt', () => {
    expectRejectedWithoutLeak(makeOrder({ smsOptIn: true, optInAt: null }), /optIn/i);
    expectRejectedWithoutLeak(makeOrder({ smsOptIn: true, optInAt: 'yesterday' }), /optIn/i);
  });

  it('rejects non-object entries and non-boolean smsOptIn', () => {
    expectRejectedWithoutLeak(null, /object/i);
    expectRejectedWithoutLeak({ ...makeOrder(), smsOptIn: 'yes' }, /smsOptIn/i);
  });

  it('never leaks contact values even when several fields are invalid', () => {
    expectRejectedWithoutLeak(
      makeOrder({
        phoneE164: SECRET_PHONE.replace('+1', '0'),
        emailLower: SECRET_EMAIL.toUpperCase(),
      }),
      /invalid/i,
    );
  });

  it('accepts an order with no coordinates, no eta, opted out', () => {
    expect(() =>
      createInMemoryOrderRepository([
        makeOrder({ eta: null, lat: null, lon: null, smsOptIn: false, optInAt: null }),
      ]),
    ).not.toThrow();
  });
});

describe('loadSeedOrders', () => {
  it('loads and validates the shipped seed file', async () => {
    const orders = loadSeedOrders(SEED_PATH);
    expect(orders.length).toBeGreaterThanOrEqual(8);
    expect(new Set(orders.map((o) => o.status))).toEqual(
      new Set(['CONFIRMED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED']),
    );
    expect(orders.some((o) => o.eta === null)).toBe(true);
    expect(orders.some((o) => o.eta !== null)).toBe(true);
    expect(orders.some((o) => o.lat === null)).toBe(true);
    expect(orders.some((o) => o.lat !== null)).toBe(true);
    expect(orders.some((o) => o.smsOptIn)).toBe(true);
    expect(orders.some((o) => !o.smsOptIn)).toBe(true);
    const phones = orders.map((o) => o.phoneE164);
    expect(new Set(phones).size).toBeLessThan(phones.length);
    const repo = new InMemoryOrderRepository(orders);
    expect(await repo.findById('ORD-DEMO0001')).toEqual(orders[0]);
  });

  function writeTemp(content: string): string {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'seed-')), 'seed.json');
    writeFileSync(file, content);
    return file;
  }

  it('throws a clear error for a missing file without echoing the path contents', () => {
    expect(() => loadSeedOrders(path.join(tmpdir(), 'does-not-exist-seed.json'))).toThrow(/seed/i);
  });

  it('throws for invalid JSON', () => {
    expect(() => loadSeedOrders(writeTemp('{not json'))).toThrow(/json/i);
  });

  it('throws when the top level is not an array', () => {
    expect(() => loadSeedOrders(writeTemp('{}'))).toThrow(/array/i);
  });

  it('rejects an invalid seed file without leaking contact values', () => {
    const bad = [{ ...makeOrder(), phoneE164: SECRET_PHONE.slice(1), emailLower: SECRET_EMAIL }];
    let message = '';
    try {
      loadSeedOrders(writeTemp(JSON.stringify(bad)));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/phone/i);
    expect(message).not.toContain(SECRET_PHONE.slice(1));
    expect(message).not.toContain(SECRET_EMAIL);
  });
});

describe('statusTimestamps (T-19)', () => {
  const base = {
    id: 'ORD-TS0001',
    phoneE164: '+14155552671',
    emailLower: 'a@example.com',
    status: 'CONFIRMED',
    eta: null,
    lat: null,
    lon: null,
    smsOptIn: false,
    optInAt: null,
  };

  it('accepts a valid optional map and rejects invalid ones', () => {
    const ok = new InMemoryOrderRepository([
      { ...base, statusTimestamps: { CONFIRMED: '2026-12-01T09:00:00.000Z' } },
    ]);
    expect(ok).toBeDefined();
    for (const bad of [[], 'x', { BOGUS: '2026-12-01T09:00:00.000Z' }, { SHIPPED: 'nope' }]) {
      expect(() => new InMemoryOrderRepository([{ ...base, statusTimestamps: bad }])).toThrow(
        /statusTimestamps/,
      );
    }
  });

  it('records a timestamp on a forward update without touching earlier copies', async () => {
    const repo = new InMemoryOrderRepository([
      { ...base, statusTimestamps: { CONFIRMED: '2026-12-01T09:00:00.000Z' } },
    ]);
    const before = await repo.findById('ORD-TS0001');
    expect(await repo.updateStatus('ORD-TS0001', 'CONFIRMED', 'SHIPPED')).toBe(true);
    const after = await repo.findById('ORD-TS0001');
    expect(Object.keys(after?.statusTimestamps ?? {})).toEqual(['CONFIRMED', 'SHIPPED']);
    expect(Object.keys(before?.statusTimestamps ?? {})).toEqual(['CONFIRMED']);
  });
});
