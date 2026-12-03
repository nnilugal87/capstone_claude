import path from 'node:path';
import request from 'supertest';
import { loadConfig } from '../../src/config';
import { createLogger } from '../../src/logger';
import { buildApp } from '../../src/api/buildApp';
import {
  createInMemoryOrderRepository,
  loadSeedOrders,
} from '../../src/repositories/InMemoryOrderRepository';
import type { OrderRepository } from '../../src/repositories/OrderRepository';

const SEED = path.resolve(__dirname, '..', '..', 'data', 'orders.seed.json');
const GENERIC_MESSAGE = "We couldn't find an order matching those details";
const WINDOW = 15 * 60 * 1000;

function build(opts: { env?: Record<string, string>; repo?: OrderRepository } = {}) {
  let t = 9_000_000;
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (chunk: string) => void lines.push(chunk) },
  });
  const config = loadConfig({
    SMS_WEBHOOK_SECRET: 'sms-secret-value-AAAA',
    CARRIER_WEBHOOK_SECRET: 'carrier-secret-value-BBBB',
    ...opts.env,
  });
  const orderRepository =
    opts.repo ?? createInMemoryOrderRepository(loadSeedOrders(SEED));
  const app = buildApp({ config, logger, orderRepository }, { now: () => t });
  return { app, lines, advance: (ms: number) => void (t += ms) };
}

const track = (app: ReturnType<typeof build>['app'], body: unknown, ip?: string) => {
  const req = request(app).post('/api/track');
  if (ip) void req.set('X-Forwarded-For', ip);
  return req.send(body as object);
};

/** Status, headers and body with per-request values removed. */
function normalised(res: request.Response) {
  const headers = { ...res.headers };
  delete headers['date'];
  delete headers['etag'];
  delete headers['x-request-id'];
  delete headers['content-length'];
  const body = { ...(res.body as Record<string, unknown>) };
  delete body.requestId;
  return { status: res.status, headers, body, text: JSON.stringify(body) };
}

describe('POST /api/track success', () => {
  it.each(['(415) 555-0100', '415-555-0100', '+1 415 555 0100', '4155550100', '+14155550100'])(
    'verifies phone format %s and returns the whitelisted view',
    async (contact) => {
      const { app } = build();
      const res = await track(app, { orderId: 'ORD-DEMO0001', contact });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.body).toEqual({
        orderId: 'ORD-DEMO0001',
        currentStatus: 'CONFIRMED',
        steps: [
          { status: 'CONFIRMED', label: 'Confirmed', state: 'current', completedAt: '2026-12-01T09:00:00.000Z' },
          { status: 'SHIPPED', label: 'Shipped', state: 'upcoming', completedAt: null },
          { status: 'OUT_FOR_DELIVERY', label: 'Out for Delivery', state: 'upcoming', completedAt: null },
          { status: 'DELIVERED', label: 'Delivered', state: 'upcoming', completedAt: null },
        ],
        estimatedDelivery: null,
        location: null,
      });
    },
  );

  it('verifies email case-insensitively', async () => {
    const { app } = build();
    const res = await track(app, { orderId: 'ORD-DEMO0003', contact: '  Buyer.Three@Example.COM ' });
    expect(res.status).toBe(200);
    expect(res.body.currentStatus).toBe('SHIPPED');
    expect(res.body.estimatedDelivery).toBe('2026-12-08T00:00:00.000Z');
    expect(res.body.location).toEqual({ lat: 41.8781, lon: -87.6298 });
    expect(res.body.steps.map((s: { state: string }) => s.state)).toEqual([
      'completed',
      'current',
      'upcoming',
      'upcoming',
    ]);
  });

  it.each([
    ['ORD-DEMO0002', 'CONFIRMED'],
    ['ORD-DEMO0003', 'SHIPPED'],
    ['ORD-DEMO0005', 'OUT_FOR_DELIVERY'],
    ['ORD-DEMO0007', 'DELIVERED'],
  ])('returns all four statuses (%s -> %s)', async (orderId, status) => {
    const { app } = build();
    const repo = createInMemoryOrderRepository(loadSeedOrders(SEED));
    const order = await repo.findById(orderId);
    const res = await track(app, { orderId, contact: order?.emailLower });
    expect(res.status).toBe(200);
    expect(res.body.currentStatus).toBe(status);
    expect(res.body.steps).toHaveLength(4);
  });

  it('suppresses ETA once delivered and returns null location when unknown', async () => {
    const { app } = build();
    const delivered = await track(app, { orderId: 'ORD-DEMO0007', contact: 'buyer.seven@example.com' });
    expect(delivered.body.estimatedDelivery).toBeNull();
    const noLoc = await track(app, { orderId: 'ORD-DEMO0006', contact: 'buyer.six@example.com' });
    expect(noLoc.body.location).toBeNull();
    expect(noLoc.body.estimatedDelivery).toBeNull();
  });

  it('never leaks contact, digests, opt-in, name or address', async () => {
    const { app } = build();
    const res = await track(app, { orderId: 'ORD-DEMO0003', contact: '+12125550102' });
    expect(Object.keys(res.body).sort()).toEqual(
      ['currentStatus', 'estimatedDelivery', 'location', 'orderId', 'steps'].sort(),
    );
    const text = JSON.stringify(res.body).toLowerCase();
    for (const forbidden of [
      '12125550102', '212', 'buyer.three', '@example', 'phone', 'email', 'digest',
      'smsoptin', 'optin', 'name', 'address', 'contact',
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe('POST /api/track uniform failure', () => {
  const causes: Array<[string, unknown]> = [
    ['wrong contact', { orderId: 'ORD-DEMO0001', contact: '4155559999' }],
    ['wrong contact type (phone of other order)', { orderId: 'ORD-DEMO0001', contact: 'buyer.two@example.com' }],
    ['unknown order', { orderId: 'ORD-ZZZZ9999', contact: '4155550100' }],
    ['malformed order id', { orderId: 'nope', contact: '4155550100' }],
    ['missing field', { orderId: 'ORD-DEMO0001' }],
    ['non-string contact', { orderId: 'ORD-DEMO0001', contact: 4155550100 }],
    ['extra field', { orderId: 'ORD-DEMO0001', contact: '4155550100', extra: 1 }],
    ['array body', []],
  ];

  it('returns byte-identical 404 (status, headers, body) for every failure cause', async () => {
    const results = [];
    for (const [, body] of causes) {
      const { app } = build(); // fresh limiter per attempt
      results.push(normalised(await track(app, body)));
    }
    const [first] = results as [ReturnType<typeof normalised>];
    const rest = results.slice(1);
    expect(first.status).toBe(404);
    expect(first.body).toEqual({ error: 'order_not_found', message: GENERIC_MESSAGE });
    expect(first.headers['cache-control']).toBe('no-store');
    for (const r of rest) expect(r).toEqual(first);
  });

  it.each(causes)('counts exactly one failure for: %s', async (_name, body) => {
    const { app } = build();
    for (let i = 0; i < 4; i++) expect((await track(app, body)).status).toBe(404);
    // 4 failures counted: a 5th failure is allowed to answer 404 and the 6th is blocked.
    expect((await track(app, body)).status).toBe(404);
    expect((await track(app, body)).status).toBe(429);
  });

  it('does not echo the request in the error body', async () => {
    const { app } = build();
    const res = await track(app, { orderId: 'ORD-DEMO0001', contact: 'secret.person@example.com' });
    expect(JSON.stringify(res.body)).not.toMatch(/secret\.person|ORD-DEMO0001/);
  });
});

describe('POST /api/track rate limiting', () => {
  const bad = { orderId: 'ORD-DEMO0001', contact: '4155559999' };
  const good = { orderId: 'ORD-DEMO0001', contact: '4155550100' };

  it('successes do not count', async () => {
    const { app } = build();
    for (let i = 0; i < 10; i++) expect((await track(app, good)).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await track(app, bad)).status).toBe(404);
    expect((await track(app, bad)).status).toBe(429);
  });

  it('blocks the 6th request even with the correct contact, with Retry-After', async () => {
    const { app } = build();
    for (let i = 0; i < 5; i++) await track(app, bad);
    const res = await track(app, good);
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe(String(WINDOW / 1000));
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ error: 'too_many_requests', requestId: expect.any(String) });
  });

  it('blocked requests are not counted again (window expiry unblocks on schedule)', async () => {
    const { app, advance } = build();
    for (let i = 0; i < 5; i++) await track(app, bad);
    for (let i = 0; i < 20; i++) expect((await track(app, bad)).status).toBe(429);
    advance(WINDOW + 1);
    expect((await track(app, good)).status).toBe(200);
  });

  it('real and non-existent orders produce identical 429', async () => {
    const real = build();
    const fake = build();
    for (let i = 0; i < 5; i++) {
      await track(real.app, bad);
      await track(fake.app, { orderId: 'ORD-ZZZZ9999', contact: '4155559999' });
    }
    const a = normalised(await track(real.app, bad));
    const b = normalised(await track(fake.app, { orderId: 'ORD-ZZZZ9999', contact: '4155559999' }));
    expect(a.status).toBe(429);
    expect(a).toEqual(b);
  });

  it('ignores spoofed X-Forwarded-For when trustProxy is false', async () => {
    const { app } = build();
    for (let i = 0; i < 5; i++) await track(app, bad, `203.0.113.${i + 1}`);
    expect((await track(app, bad, '198.51.100.77')).status).toBe(429);
  });

  it('honours per-IP limits across different orders', async () => {
    const { app } = build();
    for (let i = 1; i <= 5; i++) {
      await track(app, { orderId: `ORD-DEMO000${i}`, contact: '4155559999' });
    }
    expect((await track(app, good)).status).toBe(429);
  });
});

describe('POST /api/track request hardening', () => {
  it('rejects wrong content type with 415', async () => {
    const { app } = build();
    const res = await request(app).post('/api/track').set('Content-Type', 'text/plain').send('x');
    expect(res.status).toBe(415);
  });

  it('rejects oversized bodies with 413', async () => {
    const { app } = build();
    const res = await track(app, { orderId: 'ORD-DEMO0001', contact: 'a'.repeat(5000) });
    expect(res.status).toBe(413);
  });

  it('answers unparseable JSON with 400 (known small distinguishability, T-24)', async () => {
    const { app } = build();
    const res = await request(app)
      .post('/api/track')
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
  });

  it('includes security headers from T-24', async () => {
    const { app } = build();
    const res = await track(app, { orderId: 'ORD-DEMO0001', contact: '4155550100' });
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('only accepts POST on /api/track', async () => {
    const { app } = build();
    expect((await request(app).get('/api/track')).status).toBe(404);
  });
});

describe('POST /api/track infrastructure errors', () => {
  function failingRepo(): OrderRepository {
    const real = createInMemoryOrderRepository(loadSeedOrders(SEED));
    return Object.assign(Object.create(real), {
      findById: () => Promise.reject(new Error('disk exploded for 4155550100')),
    }) as OrderRepository;
  }

  it('returns generic 500 without stack, not 404, and does not consume budget', async () => {
    const { app, lines } = build({ repo: failingRepo() });
    for (let i = 0; i < 8; i++) {
      const res = await track(app, { orderId: 'ORD-DEMO0001', contact: '4155550100' });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'internal_error', requestId: expect.any(String) });
      expect(JSON.stringify(res.body)).not.toMatch(/exploded|stack|\.ts/);
    }
    expect(lines.join('')).not.toMatch(/4155550100|exploded/);
  });
});

describe('POST /api/track logging', () => {
  it('logs no contact data for success, failure or blocked requests', async () => {
    const { app, lines } = build();
    await track(app, { orderId: 'ORD-DEMO0001', contact: '4155550100' });
    for (let i = 0; i < 6; i++) {
      await track(app, { orderId: 'ORD-DEMO0001', contact: 'someone.else@example.com' });
    }
    const out = lines.join('');
    expect(out.length).toBeGreaterThan(0);
    expect(out).not.toMatch(/4155550100|555-0100|someone\.else|buyer\.one|@example/i);
  });
});
