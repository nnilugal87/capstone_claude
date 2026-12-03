import {
  INVALID_ORDER_KEY,
  createFailedAttemptLimiter,
  normaliseOrderKey,
} from '../../src/services/FailedAttemptLimiter';

const WINDOW = 15 * 60 * 1000;
const ORDER = 'ORD-ABC12345';

type Limiter = ReturnType<typeof createFailedAttemptLimiter>;

function build(overrides: { maxKeys?: number; maxPerIp?: number } = {}) {
  let t = 1_000_000;
  const limiter = createFailedAttemptLimiter({
    maxPerIp: 5,
    maxPerOrderIp: 5,
    maxPerOrderGlobal: 20,
    windowMs: WINDOW,
    now: () => t,
    ...overrides,
  });
  return { limiter, advance: (ms: number) => void (t += ms) };
}

function fail(l: Limiter, ip: string | undefined, orderId: unknown, n: number) {
  for (let i = 0; i < n; i++) l.recordFailure({ ip, orderId });
}

describe('normaliseOrderKey', () => {
  it('trims and upper-cases well-formed ids', () => {
    expect(normaliseOrderKey(' ord-abc12345 ')).toBe(ORDER);
  });
  it.each([undefined, null, 42, {}, 'nope', 'ORD-1', 'x'.repeat(100_000), [ORDER]])(
    'maps malformed value %p to the invalid key',
    (value) => {
      expect(normaliseOrderKey(value)).toBe(INVALID_ORDER_KEY);
    },
  );
});

describe('FailedAttemptLimiter thresholds', () => {
  it('blocks per IP at exactly 5 failures, not before', () => {
    const { limiter } = build();
    for (let i = 0; i < 4; i++) fail(limiter, '1.1.1.1', `ORD-AAAAAA0${i}`, 1);
    expect(limiter.isBlocked({ ip: '1.1.1.1', orderId: 'ORD-ZZZZZZ99' }).blocked).toBe(false);
    fail(limiter, '1.1.1.1', 'ORD-AAAAAA09', 1);
    expect(limiter.isBlocked({ ip: '1.1.1.1', orderId: 'ORD-ZZZZZZ99' }).blocked).toBe(true);
    expect(limiter.isBlocked({ ip: '2.2.2.2', orderId: 'ORD-ZZZZZZ99' }).blocked).toBe(false);
  });

  it('blocks per (order, IP) at exactly 5 and not the same IP on other orders', () => {
    const { limiter } = build({ maxPerIp: 100 });
    fail(limiter, '1.1.1.1', ORDER, 4);
    expect(limiter.isBlocked({ ip: '1.1.1.1', orderId: ORDER }).blocked).toBe(false);
    fail(limiter, '1.1.1.1', ORDER, 1);
    expect(limiter.isBlocked({ ip: '1.1.1.1', orderId: ORDER }).blocked).toBe(true);
    expect(limiter.isBlocked({ ip: '1.1.1.1', orderId: 'ORD-OTHER123' }).blocked).toBe(false);
  });

  it('normalises the order id so case and whitespace variants share counters', () => {
    const { limiter } = build();
    fail(limiter, '1.1.1.1', 'ord-abc12345', 1);
    fail(limiter, '1.1.1.1', ' ORD-ABC12345', 1);
    fail(limiter, '1.1.1.1', ORDER, 3);
    expect(limiter.isBlocked({ ip: '1.1.1.1', orderId: ORDER }).blocked).toBe(true);
  });

  it('attacker IPs cannot block the owner below the global cap; at 20 everyone is blocked', () => {
    const { limiter } = build();
    const owner = { ip: '10.0.0.1', orderId: ORDER };
    fail(limiter, '9.9.9.1', ORDER, 5);
    expect(limiter.isBlocked({ ip: '9.9.9.1', orderId: ORDER }).blocked).toBe(true);
    expect(limiter.isBlocked(owner).blocked).toBe(false);
    fail(limiter, '9.9.9.2', ORDER, 5);
    fail(limiter, '9.9.9.3', ORDER, 5);
    expect(limiter.isBlocked(owner).blocked).toBe(false); // 15 < 20
    fail(limiter, '9.9.9.4', ORDER, 4);
    expect(limiter.isBlocked(owner).blocked).toBe(false); // 19
    fail(limiter, '9.9.9.5', ORDER, 1);
    expect(limiter.isBlocked(owner).blocked).toBe(true); // 20
    expect(limiter.isBlocked({ ip: '10.0.0.1', orderId: 'ORD-OTHER123' }).blocked).toBe(false);
  });

  it('isBlocked never increments', () => {
    const { limiter } = build();
    for (let i = 0; i < 50; i++) limiter.isBlocked({ ip: '1.1.1.1', orderId: ORDER });
    expect(limiter.size()).toBe(0);
  });

  it('treats a missing IP as one shared bucket', () => {
    const { limiter } = build();
    fail(limiter, undefined, ORDER, 5);
    expect(limiter.isBlocked({ ip: undefined, orderId: ORDER }).blocked).toBe(true);
  });
});

describe('FailedAttemptLimiter window', () => {
  it('reports a decreasing integer retryAfterSeconds and resets after windowMs', () => {
    const { limiter, advance } = build();
    const key = { ip: '1.1.1.1', orderId: ORDER };
    fail(limiter, '1.1.1.1', ORDER, 5);
    expect(limiter.isBlocked(key)).toEqual({ blocked: true, retryAfterSeconds: 900 });
    advance(100_000);
    expect(limiter.isBlocked(key).retryAfterSeconds).toBe(800);
    advance(WINDOW - 100_000 - 1);
    expect(limiter.isBlocked(key)).toEqual({ blocked: true, retryAfterSeconds: 1 });
    advance(1);
    expect(limiter.isBlocked(key)).toEqual({ blocked: false, retryAfterSeconds: 0 });
  });

  it('starts a fresh count after expiry', () => {
    const { limiter, advance } = build();
    fail(limiter, '1.1.1.1', ORDER, 4);
    advance(WINDOW);
    fail(limiter, '1.1.1.1', ORDER, 4);
    expect(limiter.isBlocked({ ip: '1.1.1.1', orderId: ORDER }).blocked).toBe(false);
  });
});

describe('FailedAttemptLimiter memory bounds', () => {
  it('garbage order ids share one key (size stays constant)', () => {
    const { limiter } = build();
    for (let i = 0; i < 1000; i++) fail(limiter, '1.1.1.1', `garbage-${i}-${'x'.repeat(50)}`, 1);
    fail(limiter, '1.1.1.1', 'y'.repeat(1_000_000), 1);
    expect(limiter.size()).toBe(3); // ip, invalid|ip, invalid
  });

  it('prunes expired windows when the cap is reached', () => {
    const { limiter, advance } = build({ maxKeys: 3 });
    fail(limiter, '1.1.1.1', ORDER, 1);
    fail(limiter, '1.1.1.2', ORDER, 1);
    fail(limiter, '1.1.1.3', ORDER, 1);
    expect(limiter.size()).toBe(3 + 3 + 1);
    advance(WINDOW);
    fail(limiter, '1.1.1.4', ORDER, 5);
    expect(limiter.isBlocked({ ip: '1.1.1.4', orderId: ORDER }).blocked).toBe(true);
    expect(limiter.size()).toBe(3); // old windows pruned: ip, order|ip, order
  });

  it('never evicts live entries: a full map refuses new keys but keeps existing blocks', () => {
    const { limiter } = build({ maxKeys: 2 });
    fail(limiter, '1.1.1.1', ORDER, 5);
    fail(limiter, '1.1.1.2', 'ORD-OTHER123', 1);
    fail(limiter, '1.1.1.3', 'ORD-OTHER123', 10); // per-IP map full: untracked
    expect(limiter.isBlocked({ ip: '1.1.1.1', orderId: ORDER }).blocked).toBe(true);
    expect(limiter.isBlocked({ ip: '1.1.1.3', orderId: 'ORD-OTHER123' }).blocked).toBe(false);
    expect(limiter.size()).toBeLessThanOrEqual(6);
  });
});
