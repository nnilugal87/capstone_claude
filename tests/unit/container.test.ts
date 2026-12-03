import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildContainer, SUPPORTED_SMS_PROVIDERS, type Container } from '../../src/container';
import { ConfigError, loadConfig, type AppConfig } from '../../src/config';
import { MockSmsProvider } from '../../src/providers/sms/MockSmsProvider';
import { MockCarrierFeed } from '../../src/providers/carrier/MockCarrierFeed';
import { OrderStatus } from '../../src/domain/status';

const SMS_SECRET = 'sms-secret-value-xyz';
const CARRIER_SECRET = 'carrier-secret-value-xyz';
const API_KEY = 'api-key-value-xyz';

let dir: string;

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({
      SMS_WEBHOOK_SECRET: SMS_SECRET,
      CARRIER_WEBHOOK_SECRET: CARRIER_SECRET,
      DATA_DIR: dir,
    }),
    ...overrides,
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (e) {
    return e as Error;
  }
  throw new Error('Expected promise to reject');
}

async function dataFiles(): Promise<string[]> {
  return fs.readdir(dir);
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'container-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('buildContainer defaults', () => {
  it('wires working instances from config', async () => {
    const config = makeConfig();
    const container = await buildContainer(config);

    expect(container.config).toBe(config);
    expect(container.smsProvider).toBeInstanceOf(MockSmsProvider);
    expect(container.carrierFeed).toBeInstanceOf(MockCarrierFeed);
    expect(typeof container.logger.info).toBe('function');

    const order = await container.orderRepository.findById('ORD-DEMO0001');
    expect(order?.id).toBe('ORD-DEMO0001');
    expect(await container.orderRepository.findById('ORD-NOPE0000')).toBeUndefined();

    expect(await container.notificationLedger.claim('ORD-DEMO0001', OrderStatus.SHIPPED)).toBe(
      true,
    );
    expect(await container.notificationLedger.claim('ORD-DEMO0001', OrderStatus.SHIPPED)).toBe(
      false,
    );
    expect(await container.consentRepository.getConsent('+14155550123')).toBeUndefined();
    expect(await container.processedEventStore.markProcessed('evt-1')).toBe(true);
    expect(await container.processedEventStore.markProcessed('evt-1')).toBe(false);
  });

  it('puts file-backed state under config.dataDir (files appear on first write)', async () => {
    const container = await buildContainer(makeConfig());
    await container.consentRepository.setOptOut('+14155550123');
    await container.notificationLedger.claim('ORD-DEMO0001', OrderStatus.SHIPPED);
    await container.processedEventStore.markProcessed('evt-1');
    expect((await dataFiles()).sort()).toEqual([
      'consent.json',
      'notification-ledger.json',
      'processed-events.json',
    ]);
  });

  it('builds independent containers (no global singletons)', async () => {
    const first = await buildContainer(makeConfig());
    const second = await buildContainer(makeConfig());
    expect(first.smsProvider).not.toBe(second.smsProvider);
    expect(first.orderRepository).not.toBe(second.orderRepository);
  });

  it('accepts a custom seed path and fails clearly when it is unreadable', async () => {
    const seed = path.join(dir, 'custom-seed.json');
    await fs.writeFile(seed, '[]');
    const container = await buildContainer(makeConfig(), {}, { seedPath: seed });
    expect(await container.orderRepository.findById('ORD-DEMO0001')).toBeUndefined();

    await expect(
      buildContainer(makeConfig(), {}, { seedPath: path.join(dir, 'missing.json') }),
    ).rejects.toThrow('Seed file could not be read');
  });
});

describe('SMS provider selection', () => {
  it('lists mock as the only supported provider', () => {
    expect(SUPPORTED_SMS_PROVIDERS).toEqual(['mock']);
  });

  it('rejects an unsupported provider naming the variable, value and supported list', async () => {
    const config = makeConfig({ smsProvider: 'twilio', smsApiKey: API_KEY });
    await expect(buildContainer(config)).rejects.toThrow(
      'Unsupported SMS_PROVIDER "twilio". Supported providers: mock.',
    );
  });

  it('fails before creating any data files', async () => {
    await expect(buildContainer(makeConfig({ smsProvider: 'twilio' }))).rejects.toThrow();
    expect(await dataFiles()).toEqual([]);
  });

  it.each(['bad value with spaces', 'x'.repeat(40), 'EVIL\nline', '', `${SMS_SECRET}!`])(
    'omits an unsafe provider value from the error (%j)',
    async (value) => {
      const error = await rejectionOf(buildContainer(makeConfig({ smsProvider: value })));
      expect(error.message).toContain('Unsupported SMS_PROVIDER.');
      expect(error.message).toContain('Supported providers: mock.');
      expect(error.message).not.toContain(value === '' ? '\u0000' : value);
    },
  );

  it('never leaks config secrets in error text', async () => {
    const config = makeConfig({ smsProvider: 'twilio', smsApiKey: API_KEY });
    const error = await rejectionOf(buildContainer(config));
    const text = `${error.message}\n${error.stack ?? ''}`;
    for (const secret of [SMS_SECRET, CARRIER_SECRET, API_KEY]) {
      expect(text).not.toContain(secret);
    }
  });

  it('is also covered by config validation for malformed identifiers (T-05 layer)', () => {
    // loadConfig enforces the identifier SHAPE and non-mock credentials; the container
    // enforces the SUPPORTED list. Unknown-but-well-formed names pass config, fail here.
    const env = { SMS_WEBHOOK_SECRET: 's', CARRIER_WEBHOOK_SECRET: 'c', DATA_DIR: dir };
    expect(() => loadConfig({ ...env, SMS_PROVIDER: 'Bad Value!' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, SMS_PROVIDER: 'twilio' })).toThrow(ConfigError); // needs creds
    const config = loadConfig({
      ...env,
      SMS_PROVIDER: 'twilio',
      SMS_API_KEY: API_KEY,
      SMS_FROM_NUMBER: '+14155550100',
    });
    return expect(buildContainer(config)).rejects.toThrow('Unsupported SMS_PROVIDER "twilio"');
  });

  it('wires the mock provider and carrier feed with config secrets (signature verification)', async () => {
    const container = await buildContainer(makeConfig());
    // Unsigned requests are rejected by both adapters, proving they are real, configured instances.
    const request = { rawBody: Buffer.from('{}'), headers: {} };
    expect(container.carrierFeed.verifyAndParse(request)).toBeNull();
    expect(container.smsProvider.verifyAndParseInbound(request)).toBeNull();
  });
});

describe('overrides', () => {
  const keys: (keyof Container)[] = [
    'config',
    'logger',
    'orderRepository',
    'consentRepository',
    'notificationLedger',
    'processedEventStore',
    'smsProvider',
    'carrierFeed',
  ];

  function fakeFor(key: keyof Container, base: Container): Container[keyof Container] {
    if (key === 'config') return { ...base.config, port: 4321 };
    return { marker: key } as unknown as Container[keyof Container];
  }

  it.each(keys)('replaces %s and skips constructing the real one', async (key) => {
    const reference = await buildContainer(makeConfig());
    await fs.rm(dir, { recursive: true, force: true });
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'container-'));

    const replacement = fakeFor(key, reference);
    const container = await buildContainer(makeConfig(), { [key]: replacement });
    expect(container[key]).toBe(replacement);
    for (const other of keys.filter((k) => k !== key && k !== 'config')) {
      expect(container[other]).toBeDefined();
    }
  });

  it('does not use the real file-backed stores when they are overridden', async () => {
    const claim = jest.fn().mockResolvedValue(true);
    const container = await buildContainer(makeConfig(), {
      orderRepository: { marker: 'orders' } as never,
      consentRepository: { setOptOut: jest.fn().mockResolvedValue(true) } as never,
      notificationLedger: { claim } as never,
      processedEventStore: { markProcessed: jest.fn().mockResolvedValue(true) } as never,
    });
    await container.notificationLedger.claim('ORD-DEMO0001', OrderStatus.SHIPPED);
    await container.consentRepository.setOptOut('+14155550123');
    await container.processedEventStore.markProcessed('evt-1');
    expect(claim).toHaveBeenCalledTimes(1);
    expect(await dataFiles()).toEqual([]);
    expect(container.smsProvider).toBeInstanceOf(MockSmsProvider);
  });

  it('does not read the seed file when orderRepository is overridden', async () => {
    const container = await buildContainer(
      makeConfig(),
      { orderRepository: { marker: 'orders' } as never },
      { seedPath: path.join(dir, 'does-not-exist.json') },
    );
    expect(container.orderRepository).toEqual({ marker: 'orders' });
  });

  it('skips provider validation when smsProvider is overridden', async () => {
    const fake = { marker: 'sms' } as never;
    const container = await buildContainer(makeConfig({ smsProvider: 'twilio' }), {
      smsProvider: fake,
    });
    expect(container.smsProvider).toBe(fake);
  });

  it('uses an overridden config for wiring the other dependencies', async () => {
    const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'container-other-'));
    try {
      const container = await buildContainer(makeConfig(), {
        config: makeConfig({ dataDir: otherDir }),
      });
      await container.notificationLedger.claim('ORD-DEMO0001', OrderStatus.SHIPPED);
      expect(await dataFiles()).toEqual([]);
      expect(await fs.readdir(otherDir)).toEqual(['notification-ledger.json']);
    } finally {
      await fs.rm(otherDir, { recursive: true, force: true });
    }
  });
});
