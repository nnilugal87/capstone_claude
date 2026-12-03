import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createOptOutService, STOP_KEYWORDS } from '../../src/services/OptOutService';
import { createNotificationService } from '../../src/services/NotificationService';
import { createSmsDispatcher } from '../../src/services/SmsDispatcher';
import { MockSmsProvider } from '../../src/providers/sms/MockSmsProvider';
import { createFileConsentRepository } from '../../src/repositories/FileConsentRepository';
import { createFileNotificationLedger } from '../../src/repositories/FileNotificationLedger';
import { InMemoryOrderRepository } from '../../src/repositories/InMemoryOrderRepository';
import type { ConsentRepository } from '../../src/repositories/ConsentRepository';
import { buildStopConfirmationSms } from '../../src/domain/messages';
import { OrderStatus } from '../../src/domain/status';
import { createLogger } from '../../src/logger';

const PHONE = '+14155552671';
const ORDER = 'ORD-ABC123';
const ORDER_2 = 'ORD-XYZ789';

const seedOrder = (id: string): Record<string, unknown> => ({
  id,
  phoneE164: PHONE,
  emailLower: 'buyer@example.com',
  status: OrderStatus.CONFIRMED,
  eta: null,
  lat: null,
  lon: null,
  smsOptIn: true,
  optInAt: '2026-01-01T00:00:00.000Z',
});

function makeLogger() {
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (c: string) => void lines.push(c) },
  });
  return { logger, output: () => lines.join('') };
}

describe('OptOutService', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'optout-svc-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function setup(overrides: { consent?: ConsentRepository } = {}) {
    const fileConsent = await createFileConsentRepository({ dataDir: path.join(dir, 'c') });
    const consentRepository = overrides.consent ?? fileConsent;
    const provider = new MockSmsProvider({
      webhookSecret: 's',
      maxSkewSeconds: 300,
      defaultRegion: 'US',
    });
    const { logger, output } = makeLogger();
    const service = createOptOutService({ consentRepository, smsProvider: provider, logger });
    return { service, provider, fileConsent, output };
  }

  it('exposes the keyword set from the plan', () => {
    expect([...STOP_KEYWORDS].sort()).toEqual(
      ['CANCEL', 'END', 'QUIT', 'STOP', 'STOPALL', 'UNSUBSCRIBE'].sort(),
    );
  });

  it.each(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'])(
    'opts out on %s in any case with punctuation and whitespace',
    async (keyword) => {
      const variants = [
        keyword,
        keyword.toLowerCase(),
        `${keyword[0]}${keyword.slice(1).toLowerCase()}`,
        ` ${keyword} `,
        `${keyword}.`,
        `${keyword.toLowerCase()}!!!`,
        `\n${keyword}?! \t`,
      ];
      for (const body of variants) {
        // fresh phone state per variant
        await rm(path.join(dir, 'c'), { recursive: true, force: true });
        const fresh = await setup();
        const result = await fresh.service.handleInbound({ from: PHONE, body });
        expect(result).toEqual({ optedOut: true, confirmationSent: true });
        expect((await fresh.fileConsent.getConsent(PHONE))?.optedOut).toBe(true);
        expect(fresh.provider.sentMessages()).toHaveLength(1);
        expect(fresh.provider.sentMessages()[0]).toMatchObject({
          to: PHONE,
          body: buildStopConfirmationSms(),
        });
      }
    },
  );

  it.each([
    'please stop',
    'stop sending me messages',
    'STOP 123',
    'stopping',
    'STOP STOP',
    'S T O P',
    '',
    '   ',
    'hello',
    'START',
    'x'.repeat(100_000),
  ])('acknowledges and ignores %j', async (body) => {
    const { service, provider, fileConsent } = await setup();
    const result = await service.handleInbound({ from: PHONE, body });
    expect(result).toEqual({ optedOut: false, confirmationSent: false });
    expect(await fileConsent.getConsent(PHONE)).toBeUndefined();
    expect(provider.sentMessages()).toHaveLength(0);
  });

  it.each([undefined, null, 42, {}, ['STOP']])('ignores non-string body %j', async (body) => {
    const { service, provider } = await setup();
    await expect(service.handleInbound({ from: PHONE, body })).resolves.toEqual({
      optedOut: false,
      confirmationSent: false,
    });
    expect(provider.sentMessages()).toHaveLength(0);
  });

  it.each([undefined, null, 5, '', '4155552671', 'not-a-phone', '+1', '+0123456789', ' +14155552671'])(
    'ignores invalid from %j without throwing',
    async (from) => {
      const { service, provider, fileConsent, output } = await setup();
      await expect(service.handleInbound({ from, body: 'STOP' })).resolves.toEqual({
        optedOut: false,
        confirmationSent: false,
      });
      expect(provider.sentMessages()).toHaveLength(0);
      expect(await fileConsent.getConsent(PHONE)).toBeUndefined();
      expect(output()).not.toContain('STOP');
    },
  );

  it('handles a malformed message object without throwing', async () => {
    const { service } = await setup();
    await expect(
      service.handleInbound(null as unknown as { from: unknown; body: unknown }),
    ).resolves.toEqual({ optedOut: false, confirmationSent: false });
  });

  it('sends exactly one confirmation for repeated STOPs', async () => {
    const { service, provider } = await setup();
    const first = await service.handleInbound({ from: PHONE, body: 'STOP' });
    const second = await service.handleInbound({ from: PHONE, body: 'stop' });
    expect(first).toEqual({ optedOut: true, confirmationSent: true });
    expect(second).toEqual({ optedOut: true, confirmationSent: false });
    expect(provider.sentMessages()).toHaveLength(1);
  });

  it('sends exactly one confirmation for 25 concurrent STOPs', async () => {
    const { service, provider } = await setup();
    const results = await Promise.all(
      Array.from({ length: 25 }, () => service.handleInbound({ from: PHONE, body: 'STOP' })),
    );
    expect(results.filter((r) => r.confirmationSent)).toHaveLength(1);
    expect(results.every((r) => r.optedOut)).toBe(true);
    expect(provider.sentMessages()).toHaveLength(1);
  });

  it.each(['retryable', 'permanent'] as const)(
    'a %s provider failure on the confirmation keeps the opt-out, does not retry and does not throw',
    async (kind) => {
      const { service, provider, fileConsent, output } = await setup();
      // One queued failure: a retry would succeed and record a message, so 0 sent proves one attempt.
      provider.failNext(1, kind);
      const result = await service.handleInbound({ from: PHONE, body: 'STOP' });
      expect(result).toEqual({ optedOut: true, confirmationSent: false });
      expect((await fileConsent.getConsent(PHONE))?.optedOut).toBe(true);
      expect(provider.sentMessages()).toHaveLength(0);
      expect(output()).not.toContain(PHONE);
      expect(output()).toContain('***2671');
    },
  );

  it('a consent repository error sends nothing, does not throw and logs no PII', async () => {
    const failing: ConsentRepository = {
      getConsent: () => Promise.resolve(undefined),
      setOptOut: () => Promise.reject(Object.assign(new Error(`bad ${PHONE}`), { code: 'EIO' })),
      setOptIn: () => Promise.resolve(false),
    };
    const { service, provider, output } = await setup({ consent: failing });
    await expect(service.handleInbound({ from: PHONE, body: 'STOP now?' })).resolves.toBeDefined();
    const result = await service.handleInbound({ from: PHONE, body: 'STOP' });
    expect(result).toEqual({ optedOut: false, confirmationSent: false });
    expect(provider.sentMessages()).toHaveLength(0);
    expect(output()).toContain('EIO');
    expect(output()).not.toContain(PHONE);
  });

  it('never logs the full phone or the message body', async () => {
    const { service, output } = await setup();
    await service.handleInbound({ from: PHONE, body: 'Stop!!!' });
    await service.handleInbound({ from: PHONE, body: 'secret-ignored-body' });
    await service.handleInbound({ from: 'garbage-from', body: 'STOP' });
    expect(output()).not.toContain(PHONE);
    expect(output()).not.toContain('secret-ignored-body');
    expect(output()).not.toContain('Stop!!!');
    expect(output()).not.toContain(buildStopConfirmationSms());
  });

  it('opt-out stops SMS for every order sharing the phone; only the confirmation is sent', async () => {
    const consentRepository = await createFileConsentRepository({ dataDir: path.join(dir, 'c2') });
    const notificationLedger = await createFileNotificationLedger({ dataDir: path.join(dir, 'l2') });
    const provider = new MockSmsProvider({
      webhookSecret: 's',
      maxSkewSeconds: 300,
      defaultRegion: 'US',
    });
    const { logger } = makeLogger();
    const smsDispatcher = createSmsDispatcher({
      smsProvider: provider,
      consentRepository,
      notificationLedger,
      logger,
      trackingBaseUrl: 'https://track.example.com/t',
    });
    const notifications = createNotificationService({
      orderRepository: new InMemoryOrderRepository([seedOrder(ORDER), seedOrder(ORDER_2)]),
      consentRepository,
      smsDispatcher,
      notifyOnDelivered: false,
      logger,
    });
    const optOut = createOptOutService({ consentRepository, smsProvider: provider, logger });

    await optOut.handleInbound({ from: PHONE, body: 'STOP' });
    await notifications.onStatusChanged({ orderId: ORDER, status: OrderStatus.SHIPPED });
    await notifications.onStatusChanged({ orderId: ORDER_2, status: OrderStatus.SHIPPED });
    await smsDispatcher.flush();

    const sent = provider.sentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toBe(buildStopConfirmationSms());
  });
});
