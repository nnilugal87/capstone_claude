import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { loadConfig } from '../../src/config';
import { createLogger } from '../../src/logger';
import { assertWebhookDepsComplete, buildApp } from '../../src/api/buildApp';
import { createSmsInboundRouter } from '../../src/api/routes/smsInboundRoute';
import { buildStopConfirmationSms } from '../../src/domain/messages';
import { createInMemoryOrderRepository } from '../../src/repositories/InMemoryOrderRepository';
import type { ConsentRepository } from '../../src/repositories/ConsentRepository';
import { createFileConsentRepository } from '../../src/repositories/FileConsentRepository';
import { createFileNotificationLedger } from '../../src/repositories/FileNotificationLedger';
import { createFileProcessedEventStore } from '../../src/repositories/FileProcessedEventStore';
import { MockCarrierFeed } from '../../src/providers/carrier/MockCarrierFeed';
import { MockSmsProvider } from '../../src/providers/sms/MockSmsProvider';
import { createSmsDispatcher } from '../../src/services/SmsDispatcher';
import {
  WEBHOOK_SIGNATURE_HEADER as SIG,
  WEBHOOK_TIMESTAMP_HEADER as TS,
  signWebhook,
} from '../../src/providers/webhookSignature';

const SMS_SECRET = 'sms-secret-value-AAAA';
const CARRIER_SECRET = 'carrier-secret-value-BBBB';
const NOW_MS = 1_700_000_000_000;
const TS_VALUE = String(NOW_MS / 1000);
const PATH = '/api/sms/inbound';
const PHONE = '+14155550100';
const OTHER_PHONE = '+14155550199';
const ORDER = 'ORD-DEMO0001';

const order = {
  id: ORDER,
  phoneE164: PHONE,
  emailLower: 'buyer@example.com',
  status: 'CONFIRMED',
  eta: null,
  lat: null,
  lon: null,
  smsOptIn: true,
  optInAt: '2026-12-01T00:00:00.000Z',
};

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

interface BuildOptions {
  wrapConsent?: (r: ConsentRepository) => ConsentRepository;
}

async function build(opts: BuildOptions = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sms-inbound-'));
  dirs.push(dataDir);
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (c: string) => void lines.push(c) },
  });
  const config = loadConfig({
    SMS_WEBHOOK_SECRET: SMS_SECRET,
    CARRIER_WEBHOOK_SECRET: CARRIER_SECRET,
  });
  const orderRepository = createInMemoryOrderRepository([order]);
  const realConsent = await createFileConsentRepository({ dataDir });
  const consentRepository = opts.wrapConsent ? opts.wrapConsent(realConsent) : realConsent;
  const notificationLedger = await createFileNotificationLedger({ dataDir });
  const processedEventStore = await createFileProcessedEventStore({ dataDir });
  const smsProvider = new MockSmsProvider({
    webhookSecret: SMS_SECRET,
    maxSkewSeconds: 300,
    defaultRegion: 'US',
    nowMs: () => NOW_MS,
  });
  const carrierFeed = new MockCarrierFeed({
    webhookSecret: CARRIER_SECRET,
    maxSkewSeconds: 300,
    nowMs: () => NOW_MS,
  });
  const smsDispatcher = createSmsDispatcher({
    smsProvider,
    consentRepository,
    notificationLedger,
    logger,
    trackingBaseUrl: config.trackingBaseUrl,
    sleep: () => Promise.resolve(),
  });
  const app = buildApp(
    {
      config,
      logger,
      orderRepository,
      carrierFeed,
      processedEventStore,
      consentRepository,
      notificationLedger,
      smsProvider,
    },
    { smsDispatcher },
  );
  return { app, lines, smsProvider, smsDispatcher, consentRepository: realConsent };
}
type Ctx = Awaited<ReturnType<typeof build>>;

async function optedOut(c: Ctx, phone: string): Promise<boolean> {
  return (await c.consentRepository.getConsent(phone))?.optedOut === true;
}

function signed(app: Ctx['app'], raw: string, secret = SMS_SECRET) {
  return request(app)
    .post(PATH)
    .set('Content-Type', 'application/json')
    .set(TS, TS_VALUE)
    .set(SIG, signWebhook(secret, TS_VALUE, raw));
}

function inbound(app: Ctx['app'], body: string, from = PHONE) {
  const raw = JSON.stringify({ from, body });
  return signed(app, raw).send(raw);
}

const normalise = (res: request.Response) => {
  const headers = { ...res.headers } as Record<string, string>;
  delete headers.date;
  delete headers.etag;
  delete headers['x-request-id'];
  return { status: res.status, headers, text: res.text };
};

describe('POST /api/sms/inbound STOP handling', () => {
  it('signed STOP: 200 empty ack, opted out, exactly one confirmation to the sender', async () => {
    const c = await build();
    const res = await inbound(c.app, 'STOP');
    expect(res.status).toBe(200);
    expect(res.text).toBe('<Response/>');
    expect(res.headers['content-type']).toMatch(/^application\/xml/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await optedOut(c, PHONE)).toBe(true);
    const sent = c.smsProvider.sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: PHONE, body: buildStopConfirmationSms() });
  });

  it('after STOP a later status-change SMS for that phone is not sent', async () => {
    const c = await build();
    await inbound(c.app, 'STOP');
    const raw = JSON.stringify({ eventId: 'e1', orderId: ORDER, status: 'SHIPPED' });
    const res = await request(c.app)
      .post('/api/carrier/events')
      .set('Content-Type', 'application/json')
      .set(TS, TS_VALUE)
      .set(SIG, signWebhook(CARRIER_SECRET, TS_VALUE, raw))
      .send(raw);
    expect(res.status).toBe(202);
    await c.smsDispatcher.flush();
    expect(c.smsProvider.sentMessages()).toHaveLength(1);
    expect(c.smsProvider.sentMessages()[0]?.body).toBe(buildStopConfirmationSms());
  });

  it('repeated STOP stays 200 with still one confirmation', async () => {
    const c = await build();
    await inbound(c.app, 'STOP');
    const again = await inbound(c.app, 'STOP');
    expect(again.status).toBe(200);
    expect(c.smsProvider.sentMessages()).toHaveLength(1);
  });

  it('25 concurrent STOPs yield one confirmation', async () => {
    const c = await build();
    const results = await Promise.all(Array.from({ length: 25 }, () => inbound(c.app, 'STOP')));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(c.smsProvider.sentMessages()).toHaveLength(1);
  });

  it.each(['stop', 'Stop.', ' STOP ', 'UNSUBSCRIBE', 'QUIT', 'cancel', 'End', 'STOPALL'])(
    'keyword variant %j opts out',
    async (body) => {
      const c = await build();
      expect((await inbound(c.app, body)).status).toBe(200);
      expect(await optedOut(c, PHONE)).toBe(true);
      expect(c.smsProvider.sentMessages()).toHaveLength(1);
    },
  );

  it.each(['please stop', 'hello', '', 'STOP 123'])(
    'non-keyword %j: 200 ack, no state change, no SMS',
    async (body) => {
      const c = await build();
      const res = await inbound(c.app, body);
      expect(res.status).toBe(200);
      expect(res.text).toBe('<Response/>');
      expect(await optedOut(c, PHONE)).toBe(false);
      expect(c.smsProvider.sentMessages()).toHaveLength(0);
    },
  );

  it('ack is byte-identical for STOP, repeat STOP and non-STOP', async () => {
    const c = await build();
    const first = normalise(await inbound(c.app, 'STOP'));
    const repeat = normalise(await inbound(c.app, 'STOP'));
    const other = normalise(await inbound(c.app, 'hello', OTHER_PHONE));
    expect(repeat).toEqual(first);
    expect(other).toEqual(first);
  });
});

describe('POST /api/sms/inbound authentication (401 boundary)', () => {
  const raw = JSON.stringify({ from: PHONE, body: 'STOP' });

  it.each([
    ['bad signature', (r: request.Test) => r.set(SIG, 'ab'.repeat(32))],
    ['missing signature', (r: request.Test) => r.unset(SIG)],
    ['missing timestamp', (r: request.Test) => r.unset(TS)],
    ['stale timestamp', (r: request.Test) => r.set(TS, String(NOW_MS / 1000 - 3600))],
    ['carrier secret', (r: request.Test) => r.set(SIG, signWebhook(CARRIER_SECRET, TS_VALUE, raw))],
  ])('%s -> generic 401, no state change, no SMS', async (_n, tamper) => {
    const c = await build();
    const res = await tamper(signed(c.app, raw)).send(raw);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: 'unauthorized' });
    expect(await optedOut(c, PHONE)).toBe(false);
    expect(c.smsProvider.sentMessages()).toHaveLength(0);
  });

  it('tampered body -> 401', async () => {
    const c = await build();
    const res = await signed(c.app, raw).send(JSON.stringify({ from: OTHER_PHONE, body: 'STOP' }));
    expect(res.status).toBe(401);
    expect(await optedOut(c, OTHER_PHONE)).toBe(false);
  });

  it.each([
    ['extra field', { from: PHONE, body: 'STOP', extra: 1 }],
    ['bad phone', { from: 'not-a-phone', body: 'STOP' }],
  ])('signed but schema-invalid (%s) -> 401', async (_n, payload) => {
    const c = await build();
    const body = JSON.stringify(payload);
    const res = await signed(c.app, body).send(body);
    expect(res.status).toBe(401);
    expect(c.smsProvider.sentMessages()).toHaveLength(0);
  });

  it('wrong content type -> 415, oversize -> 413', async () => {
    const c = await build();
    const wrong = await request(c.app)
      .post(PATH)
      .set('Content-Type', 'text/plain')
      .set(TS, TS_VALUE)
      .set(SIG, signWebhook(SMS_SECRET, TS_VALUE, raw))
      .send(raw);
    expect(wrong.status).toBe(415);
    const big = JSON.stringify({ from: PHONE, body: 'x'.repeat(20_000) });
    expect((await signed(c.app, big).send(big)).status).toBe(413);
  });
});

describe('POST /api/sms/inbound failure tolerance', () => {
  it.each(['permanent', 'retryable'] as const)(
    'confirmation send failure (%s): still 200, opt-out recorded',
    async (kind) => {
      const c = await build();
      c.smsProvider.failNext(1, kind);
      const res = await inbound(c.app, 'STOP');
      expect(res.status).toBe(200);
      expect(res.text).toBe('<Response/>');
      expect(await optedOut(c, PHONE)).toBe(true);
      expect(c.smsProvider.sentMessages()).toHaveLength(0);
    },
  );

  it('consent repository error: still 200, only error info without PII logged', async () => {
    const c = await build({
      wrapConsent: (r) => ({
        ...r,
        setOptOut: () => Promise.reject(new Error('disk full')),
      }),
    });
    const res = await inbound(c.app, 'STOP');
    expect(res.status).toBe(200);
    expect(res.text).toBe('<Response/>');
    expect(c.smsProvider.sentMessages()).toHaveLength(0);
    expect(c.lines.join('')).not.toContain('4155550100');
  });

  it('route-level defence: a throwing OptOutService still yields the 200 ack, code only logged', async () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: 'debug',
      destination: { write: (c: string) => void lines.push(c) },
    });
    const smsProvider = new MockSmsProvider({
      webhookSecret: SMS_SECRET,
      maxSkewSeconds: 300,
      defaultRegion: 'US',
      nowMs: () => NOW_MS,
    });
    const app = express();
    app.use(
      '/api',
      createSmsInboundRouter({
        smsProvider,
        logger,
        optOutService: {
          handleInbound: () =>
            Promise.reject(Object.assign(new Error('secret +14155550100'), { code: 'EBOOM' })),
        },
      }),
    );
    const res = await inbound(app, 'STOP');
    expect(res.status).toBe(200);
    expect(res.text).toBe('<Response/>');
    const log = lines.join('');
    expect(log).toContain('EBOOM');
    expect(log).not.toMatch(/4155550100|secret/);
  });

  it('never logs the full phone number or message body', async () => {
    const c = await build();
    await inbound(c.app, 'STOP');
    await inbound(c.app, 'my secret words here', OTHER_PHONE);
    const log = c.lines.join('');
    expect(log).not.toMatch(/4155550100|4155550199|secret words/);
  });
});

describe('assertWebhookDepsComplete', () => {
  const base = {
    config: loadConfig({ SMS_WEBHOOK_SECRET: SMS_SECRET, CARRIER_WEBHOOK_SECRET: CARRIER_SECRET }),
    logger: createLogger({ level: 'silent' }),
    orderRepository: createInMemoryOrderRepository([]),
  };

  it('accepts none and all of the webhook dependencies', async () => {
    const c = await build();
    expect(() => assertWebhookDepsComplete({})).not.toThrow();
    expect(() =>
      assertWebhookDepsComplete({
        carrierFeed: {} as never,
        processedEventStore: {} as never,
        consentRepository: c.consentRepository,
        notificationLedger: {} as never,
        smsProvider: c.smsProvider,
      }),
    ).not.toThrow();
  });

  it('buildApp throws naming the missing dependencies when only some are given', async () => {
    const c = await build();
    expect(() =>
      buildApp({ ...base, consentRepository: c.consentRepository, smsProvider: c.smsProvider }),
    ).toThrow(/carrierFeed.*processedEventStore.*notificationLedger/);
  });
});
