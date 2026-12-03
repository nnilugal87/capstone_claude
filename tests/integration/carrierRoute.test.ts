import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { loadConfig } from '../../src/config';
import { createLogger } from '../../src/logger';
import { buildApp } from '../../src/api/buildApp';
import { createInMemoryOrderRepository } from '../../src/repositories/InMemoryOrderRepository';
import type { OrderRepository } from '../../src/repositories/OrderRepository';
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

const SECRET = 'carrier-secret-value-BBBB';
const SMS_SECRET = 'sms-secret-value-AAAA';
const NOW_MS = 1_700_000_000_000;
const TS_VALUE = String(NOW_MS / 1000);
const PATH = '/api/carrier/events';
const PHONE = '+14155550100';
const EMAIL = 'buyer@example.com';
const ORDER = 'ORD-DEMO0001';

const order = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  phoneE164: PHONE,
  emailLower: EMAIL,
  status: 'CONFIRMED',
  eta: null,
  lat: null,
  lon: null,
  smsOptIn: true,
  optInAt: '2026-12-01T00:00:00.000Z',
  ...extra,
});

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

interface BuildOptions {
  notifyOnDelivered?: boolean;
  orders?: unknown[];
  wrapRepo?: (r: OrderRepository) => OrderRepository;
}

async function build(opts: BuildOptions = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'carrier-route-'));
  dirs.push(dataDir);
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (c: string) => void lines.push(c) },
  });
  const config = loadConfig({
    SMS_WEBHOOK_SECRET: SMS_SECRET,
    CARRIER_WEBHOOK_SECRET: SECRET,
    NOTIFY_ON_DELIVERED: opts.notifyOnDelivered ? 'true' : 'false',
  });
  const repo = createInMemoryOrderRepository(opts.orders ?? [order(ORDER)]);
  const orderRepository = opts.wrapRepo ? opts.wrapRepo(repo) : repo;
  const consentRepository = await createFileConsentRepository({ dataDir });
  const notificationLedger = await createFileNotificationLedger({ dataDir });
  const processedEventStore = await createFileProcessedEventStore({ dataDir });
  const smsProvider = new MockSmsProvider({
    webhookSecret: SMS_SECRET,
    maxSkewSeconds: 300,
    defaultRegion: 'US',
  });
  const carrierFeed = new MockCarrierFeed({
    webhookSecret: SECRET,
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
  return { app, lines, smsProvider, smsDispatcher, consentRepository, notificationLedger, repo };
}
type Ctx = Awaited<ReturnType<typeof build>>;

function signedRequest(app: Ctx['app'], raw: string) {
  return request(app)
    .post(PATH)
    .set('Content-Type', 'application/json')
    .set(TS, TS_VALUE)
    .set(SIG, signWebhook(SECRET, TS_VALUE, raw));
}

function send(app: Ctx['app'], payload: Record<string, unknown>) {
  const raw = JSON.stringify(payload);
  return signedRequest(app, raw).send(raw);
}

const evt = (eventId: string, status: string, extra: Record<string, unknown> = {}) => ({
  eventId,
  orderId: ORDER,
  status,
  ...extra,
});
const unknownOrderEvt = { eventId: 'e-unknown', orderId: 'ORD-NOPE0000', status: 'SHIPPED' };

const strip = (res: request.Response) => {
  const body = { ...(res.body as Record<string, unknown>) };
  delete body.requestId;
  return { status: res.status, body };
};

describe('POST /api/carrier/events authentication', () => {
  it.each([
    ['bad signature', (r: request.Test) => r.set(SIG, 'ab'.repeat(32))],
    ['missing signature', (r: request.Test) => r.unset(SIG)],
    ['missing timestamp', (r: request.Test) => r.unset(TS)],
    ['stale timestamp', (r: request.Test) => r.set(TS, String(NOW_MS / 1000 - 3600))],
  ])('%s -> generic 401 and no state change', async (_name, tamper) => {
    const c = await build();
    const raw = JSON.stringify(evt('e1', 'SHIPPED'));
    const res = await tamper(signedRequest(c.app, raw)).send(raw);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: 'unauthorized' });
    await c.smsDispatcher.flush();
    expect((await c.repo.findById(ORDER))?.status).toBe('CONFIRMED');
    expect(c.smsProvider.sentMessages()).toHaveLength(0);
  });

  it('rejects wrong content type with 415 and oversized body with 413', async () => {
    const c = await build();
    const raw = JSON.stringify(evt('e1', 'SHIPPED'));
    const wrong = await request(c.app)
      .post(PATH)
      .set('Content-Type', 'text/plain')
      .set(TS, TS_VALUE)
      .set(SIG, signWebhook(SECRET, TS_VALUE, raw))
      .send(raw);
    expect(wrong.status).toBe(415);
    const big = JSON.stringify({ ...evt('e2', 'SHIPPED'), pad: 'x'.repeat(20_000) });
    const res = await signedRequest(c.app, big).send(big);
    expect(res.status).toBe(413);
  });

  it('returns 401 for an authentic but schema-invalid payload', async () => {
    const c = await build();
    const res = await send(c.app, evt('e1', 'EXPLODED'));
    expect(res.status).toBe(401);
  });
});

describe('POST /api/carrier/events processing', () => {
  it('advances status, stamps time, updates eta/coords, sends exactly one SMS', async () => {
    const c = await build();
    const res = await send(
      c.app,
      evt('e1', 'SHIPPED', { eta: '2026-12-12T10:00:00Z', lat: 37.5, lon: -122.25 }),
    );
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: 'accepted' });
    await c.smsDispatcher.flush();
    const o = await c.repo.findById(ORDER);
    expect(o).toMatchObject({
      status: 'SHIPPED',
      eta: '2026-12-12T10:00:00Z',
      lat: 37.5,
      lon: -122.25,
    });
    expect(o?.statusTimestamps?.SHIPPED).toBeDefined();
    const sent = c.smsProvider.sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(PHONE);
    expect(sent[0]?.body).toContain(ORDER);
    expect(sent[0]?.body).not.toContain(EMAIL);
    expect(sent[0]?.body).not.toContain('4155550100');
  });

  it('replayed identical event: 202, no second SMS, no second transition', async () => {
    const c = await build();
    await send(c.app, evt('e1', 'SHIPPED'));
    const stamp = (await c.repo.findById(ORDER))?.statusTimestamps?.SHIPPED;
    const res = await send(c.app, evt('e1', 'SHIPPED'));
    await c.smsDispatcher.flush();
    expect(res.status).toBe(202);
    expect(c.smsProvider.sentMessages()).toHaveLength(1);
    expect((await c.repo.findById(ORDER))?.statusTimestamps?.SHIPPED).toBe(stamp);
  });

  it('same transition with a new eventId: 202 and no second SMS', async () => {
    const c = await build();
    await send(c.app, evt('e1', 'SHIPPED'));
    expect((await send(c.app, evt('e2', 'SHIPPED'))).status).toBe(202);
    await c.smsDispatcher.flush();
    expect(c.smsProvider.sentMessages()).toHaveLength(1);
  });

  it('ignores out-of-order, backward and same-status events (202, no SMS, no change)', async () => {
    const c = await build({
      orders: [order(ORDER, { status: 'OUT_FOR_DELIVERY', eta: '2026-12-10' })],
    });
    for (const [i, s] of ['SHIPPED', 'CONFIRMED', 'OUT_FOR_DELIVERY'].entries()) {
      const res = await send(c.app, evt(`e${i}`, s, { eta: '2030-01-01T00:00:00Z' }));
      expect(res.status).toBe(202);
    }
    await c.smsDispatcher.flush();
    expect(await c.repo.findById(ORDER)).toMatchObject({
      status: 'OUT_FOR_DELIVERY',
      eta: '2026-12-10',
    });
    expect(c.smsProvider.sentMessages()).toHaveLength(0);
  });

  it('ignores SHIPPED arriving after OUT_FOR_DELIVERY was processed via the route', async () => {
    const c = await build();
    await send(c.app, evt('e1', 'OUT_FOR_DELIVERY'));
    expect((await send(c.app, evt('e2', 'SHIPPED'))).status).toBe(202);
    await c.smsDispatcher.flush();
    expect((await c.repo.findById(ORDER))?.status).toBe('OUT_FOR_DELIVERY');
    expect(c.smsProvider.sentMessages()).toHaveLength(1);
  });

  it('allows a skipped step (CONFIRMED -> DELIVERED)', async () => {
    const c = await build();
    expect((await send(c.app, evt('e1', 'DELIVERED'))).status).toBe(202);
    expect((await c.repo.findById(ORDER))?.status).toBe('DELIVERED');
  });

  it('unknown order: 202 and nothing happens', async () => {
    const c = await build();
    const res = await send(c.app, unknownOrderEvt);
    await c.smsDispatcher.flush();
    expect(res.status).toBe(202);
    expect(c.smsProvider.sentMessages()).toHaveLength(0);
    expect((await c.repo.findById(ORDER))?.status).toBe('CONFIRMED');
  });

  it('non-opted-in order advances without SMS', async () => {
    const c = await build({ orders: [order(ORDER, { smsOptIn: false, optInAt: null })] });
    expect((await send(c.app, evt('e1', 'SHIPPED'))).status).toBe(202);
    await c.smsDispatcher.flush();
    expect((await c.repo.findById(ORDER))?.status).toBe('SHIPPED');
    expect(c.smsProvider.sentMessages()).toHaveLength(0);
  });

  it('opted-out phone advances without SMS', async () => {
    const c = await build();
    await c.consentRepository.setOptOut(PHONE);
    expect((await send(c.app, evt('e1', 'SHIPPED'))).status).toBe(202);
    await c.smsDispatcher.flush();
    expect((await c.repo.findById(ORDER))?.status).toBe('SHIPPED');
    expect(c.smsProvider.sentMessages()).toHaveLength(0);
  });

  it.each([
    [false, 0],
    [true, 1],
  ])('DELIVERED with notifyOnDelivered=%s sends %i SMS', async (flag, count) => {
    const c = await build({ notifyOnDelivered: flag });
    await send(c.app, evt('e1', 'DELIVERED'));
    await c.smsDispatcher.flush();
    expect(c.smsProvider.sentMessages()).toHaveLength(count);
  });

  it('50 concurrent identical events: one transition and one SMS', async () => {
    const c = await build();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => send(c.app, evt('e1', 'SHIPPED'))),
    );
    await c.smsDispatcher.flush();
    expect(results.every((r) => r.status === 202)).toBe(true);
    expect(c.smsProvider.sentMessages()).toHaveLength(1);
    expect((await c.repo.findById(ORDER))?.status).toBe('SHIPPED');
  });

  it.each([
    ['permanent', 1],
    ['retryable', 10],
  ] as const)('provider %s failure after acceptance still returns 202', async (kind, count) => {
    const c = await build();
    c.smsProvider.failNext(count, kind);
    const res = await send(c.app, evt('e1', 'SHIPPED'));
    expect(res.status).toBe(202);
    await c.smsDispatcher.flush();
    expect(c.smsProvider.sentMessages()).toHaveLength(0);
    expect((await c.repo.findById(ORDER))?.status).toBe('SHIPPED');
    // Ledger entry exists (claimed) and has left CLAIMED (FAILED): never auto-resent.
    expect(await c.notificationLedger.claim(ORDER, 'SHIPPED')).toBe(false);
    expect(await c.notificationLedger.listStaleClaimed(0)).toHaveLength(0);
  });
});

describe('POST /api/carrier/events internal errors', () => {
  function flaky(repo: OrderRepository, method: 'findById' | 'updateStatus'): OrderRepository {
    let remaining = 1;
    return new Proxy(repo, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (prop !== method || typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (remaining-- > 0) return Promise.reject(new Error(`boom ${PHONE} ${EMAIL}`));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  }

  it.each(['findById', 'updateStatus'] as const)(
    'repository %s error: generic 500, retry applies once with exactly one SMS',
    async (method) => {
      const c = await build({ wrapRepo: (r) => flaky(r, method) });
      const first = await send(c.app, evt('e1', 'SHIPPED'));
      expect(first.status).toBe(500);
      expect(first.body).toMatchObject({ error: 'internal_error' });
      expect(JSON.stringify(first.body)).not.toMatch(/boom|4155550100|buyer@/);
      expect((await c.repo.findById(ORDER))?.status).toBe('CONFIRMED');
      const retry = await send(c.app, evt('e1', 'SHIPPED'));
      expect(retry.status).toBe(202);
      await c.smsDispatcher.flush();
      expect((await c.repo.findById(ORDER))?.status).toBe('SHIPPED');
      expect(c.smsProvider.sentMessages()).toHaveLength(1);
      expect(c.lines.join('')).not.toMatch(/4155550100|buyer@example/);
    },
  );

  it('dedupe store failure after the update: 500, retry is a no-op with one SMS in total', async () => {
    const c = await build();
    let marks = 0;
    const failing = {
      markProcessed: jest.fn(() =>
        ++marks === 1 ? Promise.reject(new Error('disk full')) : Promise.resolve(true),
      ),
      hasProcessed: jest.fn().mockResolvedValue(false),
    };
    const config = loadConfig({ SMS_WEBHOOK_SECRET: SMS_SECRET, CARRIER_WEBHOOK_SECRET: SECRET });
    const app = buildApp(
      {
        config,
        logger: createLogger({ level: 'silent' }),
        orderRepository: c.repo,
        carrierFeed: new MockCarrierFeed({
          webhookSecret: SECRET,
          maxSkewSeconds: 300,
          nowMs: () => NOW_MS,
        }),
        processedEventStore: failing,
        consentRepository: c.consentRepository,
        notificationLedger: c.notificationLedger,
        smsProvider: c.smsProvider,
      },
      { smsDispatcher: c.smsDispatcher },
    );
    expect((await send(app, evt('e1', 'SHIPPED'))).status).toBe(500);
    expect((await send(app, evt('e1', 'SHIPPED'))).status).toBe(202);
    await c.smsDispatcher.flush();
    expect((await c.repo.findById(ORDER))?.status).toBe('SHIPPED');
    expect(c.smsProvider.sentMessages()).toHaveLength(1);
  });
});

describe('POST /api/carrier/events uniform responses and logging', () => {
  it('processed, duplicate, ignored and unknown-order responses are identical', async () => {
    const c = await build();
    const processed = strip(await send(c.app, evt('e1', 'SHIPPED')));
    const duplicate = strip(await send(c.app, evt('e1', 'SHIPPED')));
    const ignored = strip(await send(c.app, evt('e2', 'CONFIRMED')));
    const unknown = strip(await send(c.app, unknownOrderEvt));
    expect(duplicate).toEqual(processed);
    expect(ignored).toEqual(processed);
    expect(unknown).toEqual(processed);
  });

  it('logs contain no phone, email or message body', async () => {
    const c = await build();
    await send(c.app, evt('e1', 'SHIPPED'));
    await send(c.app, evt('e1', 'SHIPPED'));
    await send(c.app, unknownOrderEvt);
    await c.smsDispatcher.flush();
    const text = c.lines.join('');
    const body = c.smsProvider.sentMessages()[0]?.body ?? '';
    expect(body).not.toBe('');
    expect(text).not.toContain('4155550100');
    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain(body);
  });
});
