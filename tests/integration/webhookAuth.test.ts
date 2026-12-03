import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import request from 'supertest';
import { loadConfig } from '../../src/config';
import { createLogger } from '../../src/logger';
import { createApp } from '../../src/api/app';
import { rawBodyJson } from '../../src/api/middleware/bodyParsers';
import { carrierWebhookAuth, smsWebhookAuth } from '../../src/api/middleware/webhookAuth';
import { MockCarrierFeed } from '../../src/providers/carrier/MockCarrierFeed';
import { MockSmsProvider } from '../../src/providers/sms/MockSmsProvider';
import {
  WEBHOOK_SIGNATURE_HEADER as SIG,
  WEBHOOK_TIMESTAMP_HEADER as TS,
  signWebhook,
} from '../../src/providers/webhookSignature';

const CARRIER_SECRET = 'carrier-secret-value-BBBB';
const SMS_SECRET = 'sms-secret-value-AAAA';
const SKEW = 300;
const NOW_MS = 1_700_000_000_000;
const NOW_S = NOW_MS / 1000;
const CARRIER_PATH = '/api/carrier/events';
const SMS_PATH = '/api/sms/inbound';

const carrierBody = JSON.stringify({
  eventId: 'evt-1',
  orderId: 'ORD-ABC12345',
  status: 'OUT_FOR_DELIVERY',
});
const smsBody = JSON.stringify({ from: '(415) 555-2671', body: 'STOP' });

function build() {
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (chunk: string) => void lines.push(chunk) },
  });
  const carrierFeed = new MockCarrierFeed({
    webhookSecret: CARRIER_SECRET,
    maxSkewSeconds: SKEW,
    nowMs: () => NOW_MS,
  });
  const smsProvider = new MockSmsProvider({
    webhookSecret: SMS_SECRET,
    maxSkewSeconds: SKEW,
    defaultRegion: 'US',
    nowMs: () => NOW_MS,
  });
  const reached = jest.fn();
  const app = createApp({
    config: loadConfig({ SMS_WEBHOOK_SECRET: SMS_SECRET, CARRIER_WEBHOOK_SECRET: CARRIER_SECRET }),
    logger,
    registerRoutes: (a) => {
      // TEST-ONLY routes under the real webhook paths.
      a.post(
        CARRIER_PATH,
        rawBodyJson(),
        carrierWebhookAuth({ carrierFeed, logger }),
        (req: Request, res: Response) => {
          reached(req.carrierEvent);
          res.json({ marker: 'carrier-ok' });
        },
      );
      a.post(
        SMS_PATH,
        rawBodyJson(),
        smsWebhookAuth({ smsProvider, logger }),
        (req: Request, res: Response) => {
          reached(req.inboundSms);
          res.json({ marker: 'sms-ok' });
        },
      );
      // No rawBodyJson: the middleware must refuse to run without the raw bytes.
      a.post('/api/test-no-raw', carrierWebhookAuth({ carrierFeed, logger }), (_q, res) => {
        reached('no-raw');
        res.json({ marker: 'bad' });
      });
    },
  });
  return { app, lines, reached };
}

function send(
  app: ReturnType<typeof build>['app'],
  path: string,
  body: string,
  headers: Record<string, string | string[]>,
  contentType = 'application/json',
) {
  const req = request(app).post(path).set('Content-Type', contentType);
  // superagent types array values only for Cookie, but Node sends array values as repeated headers.
  for (const [k, v] of Object.entries(headers)) void req.set(k, v as string);
  return req.send(body);
}

const signed = (secret: string, body: string, ts: number = NOW_S) => ({
  [TS]: String(ts),
  [SIG]: signWebhook(secret, ts, body),
});

type Res = Awaited<ReturnType<typeof send>>;
const normalise = (r: Res) => {
  const headers = { ...r.headers };
  delete headers['x-request-id'];
  delete headers['date'];
  delete headers['etag'];
  return { status: r.status, headers, body: { ...r.body, requestId: '' } };
};

describe('webhookAuth middleware (integration)', () => {
  it('accepts a valid carrier request and attaches the parsed event', async () => {
    const { app, reached } = build();
    const res = await send(app, CARRIER_PATH, carrierBody, signed(CARRIER_SECRET, carrierBody));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ marker: 'carrier-ok' });
    expect(reached).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: 'evt-1',
        orderId: 'ORD-ABC12345',
        status: expect.any(String),
      }),
    );
  });

  it('accepts a valid inbound SMS and attaches the parsed message', async () => {
    const { app, reached } = build();
    const res = await send(app, SMS_PATH, smsBody, signed(SMS_SECRET, smsBody));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ marker: 'sms-ok' });
    expect(reached).toHaveBeenCalledWith({ fromE164: '+14155552671', body: 'STOP' });
  });

  it('accepts a timestamp exactly at the skew limit (both directions)', async () => {
    const { app } = build();
    for (const ts of [NOW_S - SKEW, NOW_S + SKEW]) {
      const res = await send(
        app,
        CARRIER_PATH,
        carrierBody,
        signed(CARRIER_SECRET, carrierBody, ts),
      );
      expect(res.status).toBe(200);
    }
  });

  const validSig = signWebhook(CARRIER_SECRET, NOW_S, carrierBody);
  const failures: Array<[string, string, Record<string, string | string[]>, string?]> = [
    ['bad signature', carrierBody, { [TS]: String(NOW_S), [SIG]: 'a'.repeat(64) }],
    ['wrong-length signature', carrierBody, { [TS]: String(NOW_S), [SIG]: validSig.slice(0, 62) }],
    ['non-hex signature', carrierBody, { [TS]: String(NOW_S), [SIG]: 'z'.repeat(64) }],
    ['missing signature header', carrierBody, { [TS]: String(NOW_S) }],
    ['missing timestamp header', carrierBody, { [SIG]: validSig }],
    ['no auth headers', carrierBody, {}],
    [
      'duplicated signature header',
      carrierBody,
      { [TS]: String(NOW_S), [SIG]: [validSig, validSig] },
    ],
    [
      'duplicated timestamp header',
      carrierBody,
      { [TS]: [String(NOW_S), String(NOW_S)], [SIG]: validSig },
    ],
    ['non-numeric timestamp', carrierBody, { [TS]: 'abc', [SIG]: validSig }],
    ['stale timestamp', carrierBody, signed(CARRIER_SECRET, carrierBody, NOW_S - SKEW - 1)],
    ['future timestamp', carrierBody, signed(CARRIER_SECRET, carrierBody, NOW_S + SKEW + 1)],
    [
      'tampered body',
      carrierBody.replace('evt-1', 'evt-2'),
      { [TS]: String(NOW_S), [SIG]: validSig },
    ],
    ['wrong secret', carrierBody, signed('some-other-secret', carrierBody)],
    ['SMS secret on carrier route', carrierBody, signed(SMS_SECRET, carrierBody)],
    ['signed array payload', '[1]', signed(CARRIER_SECRET, '[1]')],
    [
      'signed unknown status',
      JSON.stringify({ eventId: 'e', orderId: 'ORD-ABC12345', status: 'NOPE' }),
      signed(
        CARRIER_SECRET,
        JSON.stringify({ eventId: 'e', orderId: 'ORD-ABC12345', status: 'NOPE' }),
      ),
    ],
    [
      'signed payload with extra field',
      JSON.stringify({ eventId: 'e', orderId: 'ORD-ABC12345', status: 'X', extra: 1 }),
      signed(
        CARRIER_SECRET,
        JSON.stringify({ eventId: 'e', orderId: 'ORD-ABC12345', status: 'X', extra: 1 }),
      ),
    ],
  ];

  it.each(failures)(
    'carrier route: %s -> generic 401, handler not reached',
    async (_name, body, headers) => {
      const { app, reached } = build();
      const res = await send(app, CARRIER_PATH, body, headers);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'unauthorized', requestId: expect.any(String) });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(reached).not.toHaveBeenCalled();
    },
  );

  it('SMS route: carrier secret, stale timestamp and bad payload are all 401', async () => {
    const { app, reached } = build();
    const bad = JSON.stringify({ from: 'not a phone', body: 'STOP' });
    const cases = [
      send(app, SMS_PATH, smsBody, signed(CARRIER_SECRET, smsBody)),
      send(app, SMS_PATH, smsBody, signed(SMS_SECRET, smsBody, NOW_S - SKEW - 1)),
      send(app, SMS_PATH, bad, signed(SMS_SECRET, bad)),
      send(app, SMS_PATH, smsBody, {}),
    ];
    for (const res of await Promise.all(cases)) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'unauthorized', requestId: expect.any(String) });
    }
    expect(reached).not.toHaveBeenCalled();
  });

  it('every failure cause yields identical status, headers and body shape', async () => {
    const { app } = build();
    const results: ReturnType<typeof normalise>[] = [];
    for (const [, body, headers] of failures) {
      results.push(normalise(await send(app, CARRIER_PATH, body, headers)));
    }
    results.push(normalise(await send(app, SMS_PATH, smsBody, signed(CARRIER_SECRET, smsBody))));
    const [first] = results;
    if (first === undefined) throw new Error('no results');
    for (const r of results) expect(r).toEqual(first);
    expect(first.status).toBe(401);
    expect(Object.keys(first.body).sort()).toEqual(['error', 'requestId']);
  });

  it('empty body is rejected with 401 (no raw body captured) and never reaches the handler', async () => {
    const { app, reached } = build();
    const res = await send(app, CARRIER_PATH, '', signed(CARRIER_SECRET, ''));
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized', requestId: expect.any(String) });
    expect(reached).not.toHaveBeenCalled();
  });

  it('middleware without rawBody answers 401 and logs once', async () => {
    const { app, lines, reached } = build();
    const res = await send(
      app,
      '/api/test-no-raw',
      carrierBody,
      signed(CARRIER_SECRET, carrierBody),
    );
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized', requestId: expect.any(String) });
    expect(reached).not.toHaveBeenCalled();
    const rejections = lines
      .join('')
      .split('\n')
      .filter((l) => l.includes('webhook rejected'));
    expect(rejections).toHaveLength(1);
  });

  it('parser errors still apply first: malformed JSON 400, oversized 413, wrong type 415', async () => {
    const { app, reached } = build();
    const malformed = '{"eventId":';
    expect(
      (await send(app, CARRIER_PATH, malformed, signed(CARRIER_SECRET, malformed))).status,
    ).toBe(400);
    const huge = JSON.stringify({ eventId: 'x'.repeat(9000) });
    expect((await send(app, CARRIER_PATH, huge, signed(CARRIER_SECRET, huge))).status).toBe(413);
    expect(
      (
        await send(
          app,
          CARRIER_PATH,
          carrierBody,
          signed(CARRIER_SECRET, carrierBody),
          'text/plain',
        )
      ).status,
    ).toBe(415);
    expect(reached).not.toHaveBeenCalled();
  });

  it('401 responses and logs never contain the signature, secrets or body', async () => {
    const { app, lines } = build();
    const sig = 'b'.repeat(64);
    const tampered = carrierBody.replace('evt-1', 'evt-SECRETMARK');
    const res = await send(app, CARRIER_PATH, tampered, { [TS]: String(NOW_S), [SIG]: sig });
    expect(res.status).toBe(401);
    await send(app, SMS_PATH, smsBody, signed(CARRIER_SECRET, smsBody));
    const out = JSON.stringify(res.body) + JSON.stringify(res.headers) + lines.join('');
    for (const secret of [
      sig,
      CARRIER_SECRET,
      SMS_SECRET,
      'SECRETMARK',
      'ORD-ABC12345',
      '555-2671',
    ]) {
      expect(out).not.toContain(secret);
    }
    const logs = lines.join('');
    expect(logs).toContain('webhook rejected');
    expect(logs).toContain('carrier');
    expect(logs).toContain('sms');
  });

  it('delegates signature checking: the middleware has no crypto or header comparison of its own', () => {
    const src = readFileSync(join(__dirname, '../../src/api/middleware/webhookAuth.ts'), 'utf8');
    expect(src).not.toMatch(
      /createHmac|timingSafeEqual|node:crypto|x-webhook|WEBHOOK_SIGNATURE_HEADER/i,
    );
    expect(src).not.toMatch(/headers\b[^\n]*===|===[^\n]*headers\b/);
  });
});
