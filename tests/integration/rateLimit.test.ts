import type { Request, Response } from 'express';
import request from 'supertest';
import { loadConfig } from '../../src/config';
import { createLogger } from '../../src/logger';
import { createApp } from '../../src/api/app';
import { trackRateLimit } from '../../src/api/middleware/trackRateLimit';
import { createFailedAttemptLimiter } from '../../src/services/FailedAttemptLimiter';

const WINDOW = 15 * 60 * 1000;
const ORDER = 'ORD-ABC12345';
const CONTACT = '4155552671';

function build(env: Record<string, string> = {}) {
  let t = 5_000_000;
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (chunk: string) => void lines.push(chunk) },
  });
  const limiter = createFailedAttemptLimiter({
    maxPerIp: 5,
    maxPerOrderIp: 5,
    maxPerOrderGlobal: 20,
    windowMs: WINDOW,
    now: () => t,
  });
  const limit = trackRateLimit({ limiter, logger });
  const app = createApp({
    config: loadConfig({
      SMS_WEBHOOK_SECRET: 'sms-secret-value-AAAA',
      CARRIER_WEBHOOK_SECRET: 'carrier-secret-value-BBBB',
      ...env,
    }),
    logger,
    registerRoutes: (a) => {
      // TEST-ONLY route: guard, then a fake verification (contact 'good' succeeds).
      a.post('/api/test-track', limit.guard, (req: Request, res: Response) => {
        const body = req.body as { contact?: unknown };
        if (body.contact === 'good') {
          res.json({ ok: true });
          return;
        }
        limit.recordFailure(req);
        res.status(404).json({ error: 'not_found', requestId: req.id });
      });
    },
  });
  return { app, limiter, lines, advance: (ms: number) => void (t += ms) };
}

type App = ReturnType<typeof build>['app'];
const attempt = (app: App, orderId: unknown, contact = 'bad', forwardedFor?: string) => {
  const req = request(app).post('/api/test-track');
  if (forwardedFor) void req.set('X-Forwarded-For', forwardedFor);
  return req.send({ orderId, contact });
};

describe('track rate limit (integration)', () => {
  it('allows 5 failures then returns generic 429 with Retry-After and no-store', async () => {
    const { app } = build();
    for (let i = 0; i < 5; i++) expect((await attempt(app, ORDER)).status).toBe(404);
    const res = await attempt(app, ORDER);
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: 'too_many_requests', requestId: expect.any(String) });
    expect(res.headers['retry-after']).toMatch(/^\d+$/);
    expect(Number(res.headers['retry-after'])).toBe(900);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('successes do not count: blocked only after the 5th failure', async () => {
    const { app } = build();
    for (let i = 0; i < 4; i++) {
      expect((await attempt(app, ORDER)).status).toBe(404);
      expect((await attempt(app, ORDER, 'good')).status).toBe(200);
    }
    expect((await attempt(app, ORDER, 'good')).status).toBe(200);
    expect((await attempt(app, ORDER)).status).toBe(404); // 5th failure
    expect((await attempt(app, ORDER, 'good')).status).toBe(429);
  });

  it('window reset restores access and Retry-After decreases', async () => {
    const { app, advance } = build();
    for (let i = 0; i < 5; i++) await attempt(app, ORDER);
    const first = await attempt(app, ORDER);
    advance(60_000);
    const second = await attempt(app, ORDER);
    expect(Number(second.headers['retry-after'])).toBeLessThan(
      Number(first.headers['retry-after']),
    );
    advance(WINDOW);
    expect((await attempt(app, ORDER, 'good')).status).toBe(200);
  });

  it('real and non-existent order ids give identical 429 bodies and headers', async () => {
    const { app } = build({ TRUST_PROXY: '1' });
    for (let i = 0; i < 5; i++) await attempt(app, 'ORD-REAL1234', 'bad', '203.0.113.1');
    for (let i = 0; i < 5; i++) await attempt(app, 'ORD-NOPE9999', 'bad', '203.0.113.2');
    const a = await attempt(app, 'ORD-REAL1234', 'bad', '203.0.113.1');
    const b = await attempt(app, 'ORD-NOPE9999', 'bad', '203.0.113.2');
    expect(a.status).toBe(429);
    expect(b.status).toBe(429);
    const strip = (r: typeof a) => {
      const headers = { ...r.headers };
      delete headers['x-request-id'];
      delete headers['date'];
      delete headers['etag']; // derived from the body, which carries the requestId
      return { headers, body: { ...r.body, requestId: '' } };
    };
    expect(strip(a)).toEqual(strip(b));
    expect(Object.keys(a.body).sort()).toEqual(['error', 'requestId']);
  });

  it('ignores spoofed X-Forwarded-For when TRUST_PROXY=false', async () => {
    const { app } = build({ TRUST_PROXY: 'false' });
    for (let i = 0; i < 5; i++) await attempt(app, ORDER, 'bad', `203.0.113.${i + 1}`);
    expect((await attempt(app, ORDER, 'bad', '203.0.113.99')).status).toBe(429);
  });

  it('counts distinct client IPs separately when a proxy hop is trusted', async () => {
    const { app } = build({ TRUST_PROXY: '1' });
    for (let i = 0; i < 5; i++) await attempt(app, ORDER, 'bad', '203.0.113.1');
    expect((await attempt(app, ORDER, 'bad', '203.0.113.1')).status).toBe(429);
    expect((await attempt(app, ORDER, 'good', '203.0.113.2')).status).toBe(200);
  });

  it('attacker IPs cannot lock out the owner below the global cap; at 20 everyone is blocked', async () => {
    const { app } = build({ TRUST_PROXY: '1' });
    for (let ip = 1; ip <= 3; ip++) {
      for (let i = 0; i < 5; i++) await attempt(app, ORDER, 'bad', `198.51.100.${ip}`);
    }
    expect((await attempt(app, ORDER, 'good', '192.0.2.50')).status).toBe(200);
    for (let i = 0; i < 5; i++) await attempt(app, ORDER, 'bad', '198.51.100.4');
    expect((await attempt(app, ORDER, 'good', '192.0.2.50')).status).toBe(429);
  });

  it('malformed and huge order ids share the invalid key and keep memory bounded', async () => {
    const { app, limiter } = build();
    await attempt(app, 12345);
    await attempt(app, 'x'.repeat(5000));
    await attempt(app, { $ne: 1 });
    await request(app).post('/api/test-track').send({});
    expect(limiter.size()).toBe(3);
    const res = await request(app)
      .post('/api/test-track')
      .set('Content-Type', 'application/json')
      .send('[1]');
    expect(res.status).not.toBe(500);
  });

  it('logs and 429 body contain no order id or contact data', async () => {
    const { app, lines } = build();
    for (let i = 0; i < 5; i++) await attempt(app, ORDER, CONTACT);
    const res = await attempt(app, ORDER, CONTACT);
    expect(res.status).toBe(429);
    expect(JSON.stringify(res.body)).not.toContain(ORDER);
    const logs = lines.join('');
    expect(logs).toContain('rate limited');
    expect(logs).not.toContain(CONTACT);
    expect(logs).not.toContain(ORDER);
  });
});
