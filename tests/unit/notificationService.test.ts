import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createNotificationService } from '../../src/services/NotificationService';
import {
  createSmsDispatcher,
  type SmsDispatcher,
  type SmsJob,
} from '../../src/services/SmsDispatcher';
import { MockSmsProvider } from '../../src/providers/sms/MockSmsProvider';
import { createFileConsentRepository } from '../../src/repositories/FileConsentRepository';
import { createFileNotificationLedger } from '../../src/repositories/FileNotificationLedger';
import { InMemoryOrderRepository } from '../../src/repositories/InMemoryOrderRepository';
import type { ConsentRepository } from '../../src/repositories/ConsentRepository';
import type { OrderRepository } from '../../src/repositories/OrderRepository';
import type { Consent } from '../../src/domain/types';
import { OrderStatus } from '../../src/domain/status';
import { createLogger } from '../../src/logger';

const PHONE = '+14155552671';
const ORDER = 'ORD-ABC123';
const ORDER_2 = 'ORD-XYZ789';

const seedOrder = (id: string, smsOptIn: boolean, phone = PHONE): Record<string, unknown> => ({
  id,
  phoneE164: phone,
  emailLower: 'buyer@example.com',
  status: OrderStatus.CONFIRMED,
  eta: null,
  lat: null,
  lon: null,
  smsOptIn,
  optInAt: smsOptIn ? '2026-01-01T00:00:00.000Z' : null,
});

function makeLogger() {
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (c: string) => void lines.push(c) },
  });
  return { logger, output: () => lines.join('') };
}

class FakeConsent implements ConsentRepository {
  optedOut = false;
  fail = false;
  getConsent(phone: string): Promise<Consent | undefined> {
    if (this.fail)
      return Promise.reject(Object.assign(new Error(`boom ${phone}`), { code: 'EIO' }));
    return Promise.resolve({ phoneE164: phone, optedOut: this.optedOut, optedOutAt: null });
  }
  setOptOut(): Promise<boolean> {
    return Promise.resolve(true);
  }
  setOptIn(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

function unitSetup(opts: { smsOptIn?: boolean; notifyOnDelivered?: boolean } = {}) {
  const orders = new InMemoryOrderRepository([seedOrder(ORDER, opts.smsOptIn ?? true)]);
  const consent = new FakeConsent();
  const jobs: SmsJob[] = [];
  const smsDispatcher: SmsDispatcher = {
    enqueue: (job) => void jobs.push(job),
    flush: () => Promise.resolve(),
    pending: () => 0,
  };
  const { logger, output } = makeLogger();
  const service = createNotificationService({
    orderRepository: orders,
    consentRepository: consent,
    smsDispatcher,
    notifyOnDelivered: opts.notifyOnDelivered ?? false,
    logger,
  });
  return { orders, consent, jobs, service, output };
}

describe('NotificationService gating (FR-7..FR-11, DR-07, DR-08)', () => {
  it('ignores an unknown order', async () => {
    const { service, jobs } = unitSetup();
    await service.onStatusChanged({ orderId: 'ORD-NOPE00', status: OrderStatus.SHIPPED });
    expect(jobs).toHaveLength(0);
  });

  it('sends nothing when the order did not opt in at checkout', async () => {
    const { service, jobs } = unitSetup({ smsOptIn: false });
    await service.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED });
    expect(jobs).toHaveLength(0);
  });

  it('sends nothing when the phone is opted out', async () => {
    const { service, jobs, consent } = unitSetup();
    consent.optedOut = true;
    await service.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED });
    expect(jobs).toHaveLength(0);
  });

  it('sends nothing for CONFIRMED', async () => {
    const { service, jobs } = unitSetup();
    await service.onStatusChanged({ orderId: ORDER, status: OrderStatus.CONFIRMED });
    expect(jobs).toHaveLength(0);
  });

  it.each([OrderStatus.SHIPPED, OrderStatus.OUT_FOR_DELIVERY])(
    'enqueues exactly one job for %s using the stored phone',
    async (status) => {
      const { service, jobs } = unitSetup();
      await service.onStatusChanged({ orderId: ORDER, status });
      expect(jobs).toEqual([{ orderId: ORDER, status, toPhoneE164: PHONE }]);
    },
  );

  it('gates DELIVERED on notifyOnDelivered', async () => {
    const off = unitSetup({ notifyOnDelivered: false });
    await off.service.onStatusChanged({ orderId: ORDER, status: OrderStatus.DELIVERED });
    expect(off.jobs).toHaveLength(0);
    const on = unitSetup({ notifyOnDelivered: true });
    await on.service.onStatusChanged({ orderId: ORDER, status: OrderStatus.DELIVERED });
    expect(on.jobs).toHaveLength(1);
  });

  it('never takes the destination from the event', async () => {
    const { service, jobs } = unitSetup();
    const event = { orderId: ORDER, status: OrderStatus.SHIPPED, toPhoneE164: '+14155550000' };
    await service.onStatusChanged(event);
    expect(jobs[0]?.toPhoneE164).toBe(PHONE);
  });

  it('does not throw and does not enqueue when the order repository fails', async () => {
    const jobs: SmsJob[] = [];
    const { logger, output } = makeLogger();
    const orderRepository: OrderRepository = {
      findById: () => Promise.reject(Object.assign(new Error(`bad ${PHONE}`), { code: 'EIO' })),
      updateStatus: () => Promise.resolve(false),
    };
    const service = createNotificationService({
      orderRepository,
      consentRepository: new FakeConsent(),
      smsDispatcher: {
        enqueue: (j) => void jobs.push(j),
        flush: () => Promise.resolve(),
        pending: () => 0,
      },
      notifyOnDelivered: false,
      logger,
    });
    await expect(
      service.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED }),
    ).resolves.toBeUndefined();
    expect(jobs).toHaveLength(0);
    expect(output()).toContain(ORDER);
    expect(output()).toContain('EIO');
    expect(output()).not.toContain(PHONE);
  });

  it('does not throw and does not enqueue when the consent read fails', async () => {
    const { service, jobs, consent, output } = unitSetup();
    consent.fail = true;
    await expect(
      service.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED }),
    ).resolves.toBeUndefined();
    expect(jobs).toHaveLength(0);
    expect(output()).toContain(ORDER);
    expect(output()).not.toContain(PHONE);
  });

  it('does not throw when the dispatcher throws', async () => {
    const { service, orders, consent } = unitSetup();
    const { logger } = makeLogger();
    const throwing = createNotificationService({
      orderRepository: orders,
      consentRepository: consent,
      smsDispatcher: {
        enqueue: () => {
          throw new Error('nope');
        },
        flush: () => Promise.resolve(),
        pending: () => 0,
      },
      notifyOnDelivered: false,
      logger,
    });
    await expect(
      throwing.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED }),
    ).resolves.toBeUndefined();
    expect(service).toBeDefined();
  });

  it('handles a malformed event without throwing', async () => {
    const { service, jobs } = unitSetup();
    await expect(
      service.onStatusChanged(null as unknown as { orderId: string; status: OrderStatus }),
    ).resolves.toBeUndefined();
    expect(jobs).toHaveLength(0);
  });
});

describe('NotificationService with real dispatcher and file stores', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'notif-svc-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function integration(notifyOnDelivered = false, orders: Record<string, unknown>[] = []) {
    const consentRepository = await createFileConsentRepository({ dataDir: path.join(dir, 'c') });
    const notificationLedger = await createFileNotificationLedger({ dataDir: path.join(dir, 'l') });
    const provider = new MockSmsProvider({
      webhookSecret: 's',
      maxSkewSeconds: 300,
      defaultRegion: 'US',
    });
    const { logger, output } = makeLogger();
    const smsDispatcher = createSmsDispatcher({
      smsProvider: provider,
      consentRepository,
      notificationLedger,
      logger,
      trackingBaseUrl: 'https://track.example.com/t',
    });
    const service = createNotificationService({
      orderRepository: new InMemoryOrderRepository(
        orders.length > 0 ? orders : [seedOrder(ORDER, true)],
      ),
      consentRepository,
      smsDispatcher,
      notifyOnDelivered,
      logger,
    });
    return { service, smsDispatcher, provider, consentRepository, output };
  }

  it('sends one SMS per transition across 50 concurrent calls', async () => {
    const { service, smsDispatcher, provider } = await integration();
    await Promise.all(
      Array.from({ length: 50 }, () =>
        service.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED }),
      ),
    );
    await smsDispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(1);
    await service.onStatusChanged({ orderId: ORDER, status: OrderStatus.OUT_FOR_DELIVERY });
    await smsDispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(2);
  });

  it('sends nothing when not opted in or opted out', async () => {
    const a = await integration(false, [seedOrder(ORDER, false)]);
    await a.service.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED });
    await a.smsDispatcher.flush();
    expect(a.provider.sentMessages()).toHaveLength(0);

    const b = await integration();
    await b.consentRepository.setOptOut(PHONE);
    await b.service.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED });
    await b.smsDispatcher.flush();
    expect(b.provider.sentMessages()).toHaveLength(0);
  });

  it('gates DELIVERED by the flag', async () => {
    const off = await integration(false);
    await off.service.onStatusChanged({ orderId: ORDER, status: OrderStatus.DELIVERED });
    await off.smsDispatcher.flush();
    expect(off.provider.sentMessages()).toHaveLength(0);
  });

  it('sends DELIVERED when the flag is on', async () => {
    const on = await integration(true);
    await on.service.onStatusChanged({ orderId: ORDER, status: OrderStatus.DELIVERED });
    await on.smsDispatcher.flush();
    expect(on.provider.sentMessages()).toHaveLength(1);
  });

  it('an opt-out for a shared phone stops SMS for another order', async () => {
    const ctx = await integration(false, [seedOrder(ORDER, true), seedOrder(ORDER_2, true)]);
    await ctx.service.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED });
    await ctx.smsDispatcher.flush();
    expect(ctx.provider.sentMessages()).toHaveLength(1);
    await ctx.consentRepository.setOptOut(PHONE);
    await ctx.service.onStatusChanged({ orderId: ORDER_2, status: OrderStatus.SHIPPED });
    await ctx.smsDispatcher.flush();
    expect(ctx.provider.sentMessages()).toHaveLength(1);
  });

  it('logs no full phone and no message body', async () => {
    const ctx = await integration();
    await ctx.service.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED });
    await ctx.smsDispatcher.flush();
    const body = ctx.provider.sentMessages()[0]?.body ?? '';
    expect(body).not.toBe('');
    expect(ctx.output()).not.toContain(PHONE);
    expect(ctx.output()).not.toContain(body);
  });
});
