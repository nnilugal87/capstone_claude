import express from 'express';
import request from 'supertest';
import { loadConfig, type AppConfig } from '../../src/config';
import { createLogger } from '../../src/logger';
import { createApp } from '../../src/api/app';
import { rawBodyJson } from '../../src/api/middleware/bodyParsers';
import { buildCspDirectives, tileOrigin } from '../../src/api/middleware/securityHeaders';

const SECRET = 'super-secret-value-ZZZ';
const PHONE = '4155552671';

function configWith(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    SMS_WEBHOOK_SECRET: 'sms-secret-value-AAAA',
    CARRIER_WEBHOOK_SECRET: 'carrier-secret-value-BBBB',
    ...env,
  });
}

function build(env: Record<string, string> = {}) {
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (chunk: string) => void lines.push(chunk) },
  });
  const app = createApp({
    config: configWith(env),
    logger,
    registerRoutes: (a) => {
      a.get('/api/boom', () => {
        throw Object.assign(new Error(`failure for ${PHONE} ${SECRET}`), { code: 'E_BOOM' });
      });
      a.get('/api/ip', (req, res) => {
        res.json({ ip: req.ip });
      });
      a.post('/api/echo', (req, res) => {
        res.json({ received: req.body });
      });
      a.post('/api/carrier/events', rawBodyJson(), (req, res) => {
        res.json({ raw: req.rawBody?.toString('utf8'), parsed: req.body });
      });
      a.get('/plain', (_req, res) => {
        res.send('ok');
      });
    },
  });
  return { app, lines, output: () => lines.join('') };
}

function expectGenericError(body: unknown, code: string): void {
  expect(body).toEqual({ error: code, requestId: expect.any(String) });
}

describe('security headers (NFR-1, DR-13)', () => {
  it('sets the architecture CSP exactly', async () => {
    const { app } = build();
    const res = await request(app).get('/plain');
    const csp = res.headers['content-security-policy'] as string;
    expect(csp.split(';').sort()).toEqual(
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data: https://tile.openstreetmap.org",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
      ].sort(),
    );
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('upgrade-insecure-requests');
  });

  it('derives the tile origin from MAP_TILE_URL for img-src only', async () => {
    const { app } = build({ MAP_TILE_URL: 'https://tiles.example.com/maps/{z}/{x}/{y}.png' });
    const csp = (await request(app).get('/plain')).headers['content-security-policy'] as string;
    expect(csp).toContain("img-src 'self' data: https://tiles.example.com");
    expect(csp.match(/tiles\.example\.com/g)).toHaveLength(1);
    expect(csp).not.toContain('openstreetmap');
  });

  it('turns a {s} subdomain token into a wildcard host', () => {
    expect(tileOrigin('https://{s}.tile.example.org/{z}/{x}/{y}.png')).toBe('https://*.tile.example.org');
    expect(buildCspDirectives('https://t.example.org/{z}/{x}/{y}.png')['img-src']).toContain(
      'https://t.example.org',
    );
  });

  it('sets Referrer-Policy and HSTS, hides X-Powered-By, and grants no CORS', async () => {
    const { app } = build();
    const res = await request(app)
      .get('/api/ip')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'GET');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['strict-transport-security']).toMatch(/max-age=\d+/);
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(Object.keys(res.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);

    const preflight = await request(app).options('/api/echo').set('Origin', 'https://evil.example');
    expect(Object.keys(preflight.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
  });

  it('sets Cache-Control: no-store on /api responses including errors', async () => {
    const { app } = build();
    expect((await request(app).get('/api/ip')).headers['cache-control']).toBe('no-store');
    expect((await request(app).get('/api/missing')).headers['cache-control']).toBe('no-store');
    expect((await request(app).get('/api/boom')).headers['cache-control']).toBe('no-store');
  });
});

describe('body handling (NFR-1, NFR-5)', () => {
  it('parses application/json within the 2 kb limit', async () => {
    const { app } = build();
    const res = await request(app).post('/api/echo').send({ a: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: { a: 1 } });
  });

  it('rejects an oversized JSON body with a generic 413', async () => {
    const { app } = build();
    const res = await request(app)
      .post('/api/echo')
      .send({ contact: PHONE, pad: 'x'.repeat(3000) });
    expect(res.status).toBe(413);
    expectGenericError(res.body, 'payload_too_large');
    expect(res.text).not.toContain(PHONE);
  });

  it('rejects a non-JSON content type with a generic 415', async () => {
    const { app } = build();
    const res = await request(app).post('/api/echo').set('Content-Type', 'text/plain').send('hello');
    expect(res.status).toBe(415);
    expectGenericError(res.body, 'unsupported_media_type');
    const form = await request(app).post('/api/echo').type('form').send({ a: '1' });
    expect(form.status).toBe(415);
  });

  it('rejects a body with no content type with 415', async () => {
    const { app } = build();
    const res = await request(app).post('/api/echo').unset('Content-Type').send('{"a":1}');
    expect(res.status).toBe(415);
  });

  it('rejects malformed JSON with a generic 400 that echoes nothing', async () => {
    const { app } = build();
    const res = await request(app)
      .post('/api/echo')
      .set('Content-Type', 'application/json')
      .send(`{"contact": "${PHONE}", `);
    expect(res.status).toBe(400);
    expectGenericError(res.body, 'invalid_request');
    expect(res.text).not.toContain(PHONE);
    expect(res.text).not.toMatch(/Unexpected|JSON|position/);
  });

  it('captures the exact raw bytes on webhook routes (8 kb limit)', async () => {
    const { app } = build();
    const raw = '{ "eventId":"e1",  "pad":"' + 'y'.repeat(4000) + '" }';
    const res = await request(app)
      .post('/api/carrier/events')
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(res.status).toBe(200);
    expect(res.body.raw).toBe(raw);
    expect(res.body.parsed.eventId).toBe('e1');
  });

  it('rejects webhook bodies over 8 kb and wrong content types', async () => {
    const { app } = build();
    const big = await request(app)
      .post('/api/carrier/events')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ pad: 'z'.repeat(9000) }));
    expect(big.status).toBe(413);
    const wrong = await request(app)
      .post('/api/carrier/events')
      .set('Content-Type', 'text/plain')
      .send('x');
    expect(wrong.status).toBe(415);
    expectGenericError(wrong.body, 'unsupported_media_type');
  });

  it('rawBodyJson accepts a custom limit', async () => {
    const app = express();
    app.post('/w', rawBodyJson('20b'), (_req, res) => {
      res.sendStatus(200);
    });
    app.use(((err, _req, res, _next) => {
      res.status((err as { status?: number }).status ?? 500).end();
    }) as express.ErrorRequestHandler);
    const res = await request(app)
      .post('/w')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ pad: 'p'.repeat(50) }));
    expect(res.status).toBe(413);
  });
});

describe('404 and 500 handling (FR-15)', () => {
  it('returns a generic 404 without echoing the path', async () => {
    const { app } = build();
    const res = await request(app).get('/api/secret-path-ABC123?contact=jane@example.com');
    expect(res.status).toBe(404);
    expectGenericError(res.body, 'not_found');
    expect(res.text).not.toContain('secret-path');
    expect(res.text).not.toContain('jane');
  });

  it('returns a generic 500 with no stack, message or secret, and logs only type/code', async () => {
    const { app, output } = build();
    const res = await request(app).get('/api/boom');
    expect(res.status).toBe(500);
    expectGenericError(res.body, 'internal_error');
    expect(res.text).not.toMatch(/stack|at |Error|failure|E_BOOM/);
    expect(res.text).not.toContain(SECRET);
    expect(res.text).not.toContain(PHONE);
    const logs = output();
    expect(logs).toContain('E_BOOM');
    expect(logs).not.toContain(SECRET);
    expect(logs).not.toContain(PHONE);
    expect(logs).not.toContain('stack');
  });
});

describe('request id', () => {
  it('echoes a well-formed inbound id', async () => {
    const { app } = build();
    const res = await request(app).get('/api/ip').set('X-Request-Id', 'abc-123_XYZ');
    expect(res.headers['x-request-id']).toBe('abc-123_XYZ');
  });

  it('replaces malformed ids, including header-injection attempts', async () => {
    const { app } = build();
    const bad = 'abc 123;<script>';
    const res = await request(app).get('/api/missing').set('X-Request-Id', bad);
    const id = res.headers['x-request-id'] as string;
    expect(id).not.toBe(bad);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.requestId).toBe(id);
    const tooLong = await request(app).get('/api/ip').set('X-Request-Id', 'a'.repeat(65));
    expect(tooLong.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('trust proxy (DR-01)', () => {
  it('ignores X-Forwarded-For when trustProxy is false', async () => {
    const { app } = build({ TRUST_PROXY: 'false' });
    const res = await request(app).get('/api/ip').set('X-Forwarded-For', '203.0.113.9');
    expect(res.body.ip).not.toContain('203.0.113.9');
    expect(res.body.ip).toMatch(/127\.0\.0\.1|::1/);
  });

  it('trusts X-Forwarded-For through a configured hop count', async () => {
    const { app } = build({ TRUST_PROXY: '1' });
    const res = await request(app).get('/api/ip').set('X-Forwarded-For', '203.0.113.9');
    expect(res.body.ip).toBe('203.0.113.9');
  });

  it('only honours the right-most untrusted hop, so a spoofed left entry is ignored', async () => {
    const { app } = build({ TRUST_PROXY: '1' });
    const res = await request(app)
      .get('/api/ip')
      .set('X-Forwarded-For', '1.2.3.4, 203.0.113.9');
    expect(res.body.ip).toBe('203.0.113.9');
  });
});

describe('request logging (FR-15, NFR-6)', () => {
  it('logs method and path only, never query, body or secret headers', async () => {
    const { app, output } = build();
    await request(app)
      .post('/api/echo?contact=jane.doe@example.com&phone=4155552671')
      .set('Authorization', `Bearer ${SECRET}`)
      .send({ contact: PHONE, email: 'jane.doe@example.com' });
    const logs = output();
    expect(logs).toContain('/api/echo');
    expect(logs).toContain('"method":"POST"');
    expect(logs).not.toContain('jane');
    expect(logs).not.toContain(PHONE);
    expect(logs).not.toContain(SECRET);
    expect(logs).not.toContain('contact=');
  });
});

describe('createApp', () => {
  it('is a pure factory that does not listen', () => {
    const { app } = build();
    expect(typeof app.listen).toBe('function');
    expect(app.get('trust proxy')).toBe(false);
  });
});
