import { ConfigError, ENV_KEYS, MAX_TRACKING_BASE_URL_LENGTH, loadConfig } from '../../src/config';

const SMS_SECRET = 'sms-secret-value-AAAA';
const CARRIER_SECRET = 'carrier-secret-value-BBBB';

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    SMS_WEBHOOK_SECRET: SMS_SECRET,
    CARRIER_WEBHOOK_SECRET: CARRIER_SECRET,
    ...overrides,
  };
}

function errorOf(env: NodeJS.ProcessEnv): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error('expected loadConfig to throw');
}

describe('loadConfig defaults', () => {
  it('applies the documented defaults when only required secrets are set', () => {
    const config = loadConfig(validEnv());
    expect(config).toMatchObject({
      port: 3000,
      defaultRegion: 'US',
      smsProvider: 'mock',
      trackingBaseUrl: 'http://localhost:3000/track',
      mapTileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      dataDir: './data',
      rateLimitMax: 5,
      rateLimitWindowMinutes: 15,
      rateLimitOrderGlobalMax: 20,
      trustProxy: false,
      webhookMaxSkewSeconds: 300,
      notifyOnDelivered: false,
    });
  });

  it('treats empty strings (as in .env.example) as unset', () => {
    const config = loadConfig(validEnv({ PORT: '', SMS_API_KEY: '', TRUST_PROXY: '' }));
    expect(config.port).toBe(3000);
    expect(config.trustProxy).toBe(false);
  });

  it('coerces numeric and boolean values', () => {
    const config = loadConfig(
      validEnv({ PORT: '8080', RATE_LIMIT_MAX: '10', NOTIFY_ON_DELIVERED: 'true' }),
    );
    expect(config.port).toBe(8080);
    expect(config.rateLimitMax).toBe(10);
    expect(config.notifyOnDelivered).toBe(true);
  });

  it('exports every env key that the loader understands', () => {
    expect(ENV_KEYS).toContain('TRUST_PROXY');
    expect(new Set(ENV_KEYS).size).toBe(ENV_KEYS.length);
  });
});

describe('required secrets', () => {
  it.each(['SMS_WEBHOOK_SECRET', 'CARRIER_WEBHOOK_SECRET'])('throws when %s is missing', (key) => {
    const error = errorOf(validEnv({ [key]: undefined }));
    expect(error.invalidVariables).toEqual([key]);
    expect(error.message).toContain(key);
  });

  it('throws when a secret is only whitespace', () => {
    expect(errorOf(validEnv({ SMS_WEBHOOK_SECRET: '   ' })).invalidVariables).toEqual([
      'SMS_WEBHOOK_SECRET',
    ]);
  });

  it('lists all invalid names but never any values', () => {
    const error = errorOf(
      validEnv({
        SMS_WEBHOOK_SECRET: undefined,
        PORT: 'not-a-port-9999x',
        TRACKING_BASE_URL: 'http://evil.example.com/secret-path-123',
        CARRIER_WEBHOOK_SECRET: CARRIER_SECRET,
      }),
    );
    expect(error.message).toContain('SMS_WEBHOOK_SECRET');
    expect(error.message).toContain('PORT');
    expect(error.message).toContain('TRACKING_BASE_URL');
    for (const leaked of [
      CARRIER_SECRET,
      'not-a-port-9999x',
      'evil.example.com',
      'secret-path-123',
    ]) {
      expect(error.message).not.toContain(leaked);
    }
  });

  it('does not leak a provided secret when another variable is invalid', () => {
    const error = errorOf(validEnv({ RATE_LIMIT_MAX: '-1' }));
    expect(error.message).not.toContain(SMS_SECRET);
    expect(error.message).not.toContain(CARRIER_SECRET);
    expect(error.invalidVariables).toEqual(['RATE_LIMIT_MAX']);
  });
});

describe('SMS provider requirements', () => {
  it('mock provider needs no SMS_API_KEY or SMS_FROM_NUMBER', () => {
    const config = loadConfig(validEnv({ SMS_PROVIDER: 'mock' }));
    expect(config.smsApiKey).toBeUndefined();
    expect(config.smsFromNumber).toBeUndefined();
  });

  it('non-mock provider requires SMS_API_KEY and SMS_FROM_NUMBER', () => {
    const error = errorOf(validEnv({ SMS_PROVIDER: 'twilio' }));
    expect(error.invalidVariables).toEqual(['SMS_API_KEY', 'SMS_FROM_NUMBER']);
  });

  it('accepts a non-mock provider with credentials', () => {
    const config = loadConfig(
      validEnv({ SMS_PROVIDER: 'twilio', SMS_API_KEY: 'k-123', SMS_FROM_NUMBER: '+15550100' }),
    );
    expect(config.smsProvider).toBe('twilio');
    expect(config.smsApiKey).toBe('k-123');
  });

  it('rejects a non E.164 sender number without echoing it', () => {
    const error = errorOf(
      validEnv({ SMS_PROVIDER: 'twilio', SMS_API_KEY: 'k', SMS_FROM_NUMBER: '555-0100' }),
    );
    expect(error.invalidVariables).toEqual(['SMS_FROM_NUMBER']);
    expect(error.message).not.toContain('555-0100');
  });
});

describe('TRACKING_BASE_URL', () => {
  it('rejects plain http for non-local hosts', () => {
    expect(
      errorOf(validEnv({ TRACKING_BASE_URL: 'http://shop.example.com/track' })).invalidVariables,
    ).toEqual(['TRACKING_BASE_URL']);
  });

  it.each(['http://localhost:3000/track', 'http://127.0.0.1:3000/track'])(
    'allows %s over http',
    (url) => {
      expect(loadConfig(validEnv({ TRACKING_BASE_URL: url })).trackingBaseUrl).toBe(url);
    },
  );

  it('accepts https', () => {
    const url = 'https://shop.example.com/track';
    expect(loadConfig(validEnv({ TRACKING_BASE_URL: url })).trackingBaseUrl).toBe(url);
  });

  it('accepts a URL exactly at the max length and rejects one char longer', () => {
    const prefix = 'https://example.com/';
    const atMax = prefix + 'a'.repeat(MAX_TRACKING_BASE_URL_LENGTH - prefix.length);
    expect(atMax).toHaveLength(MAX_TRACKING_BASE_URL_LENGTH);
    expect(loadConfig(validEnv({ TRACKING_BASE_URL: atMax })).trackingBaseUrl).toBe(atMax);
    expect(errorOf(validEnv({ TRACKING_BASE_URL: `${atMax}a` })).invalidVariables).toEqual([
      'TRACKING_BASE_URL',
    ]);
  });

  it.each([
    'ftp://example.com/track',
    'not a url',
    'https://example.com/track?x=1',
    'https://example.com/track#frag',
    'https://user:pw@example.com/track',
  ])('rejects %s', (url) => {
    expect(errorOf(validEnv({ TRACKING_BASE_URL: url })).invalidVariables).toEqual([
      'TRACKING_BASE_URL',
    ]);
  });
});

describe('TRUST_PROXY', () => {
  it.each([
    ['false', false],
    ['1', 1],
    ['2', 2],
    ['10.0.0.0/8', ['10.0.0.0/8']],
    ['10.0.0.0/8, 192.168.1.5', ['10.0.0.0/8', '192.168.1.5']],
    ['loopback', ['loopback']],
    ['fd00::/8', ['fd00::/8']],
  ])('parses %s', (raw, expected) => {
    expect(loadConfig(validEnv({ TRUST_PROXY: raw })).trustProxy).toEqual(expected);
  });

  it.each([
    'true',
    '0',
    '-1',
    '1.5',
    '100',
    'garbage',
    '10.0.0.0/33',
    '10.0.0.0/8,,',
    '999.1.1.1',
    '10.0.0.0/8;rm',
  ])('rejects %s without echoing it', (raw) => {
    const error = errorOf(validEnv({ TRUST_PROXY: raw }));
    expect(error.invalidVariables).toEqual(['TRUST_PROXY']);
    expect(error.message).not.toContain(raw);
  });
});

describe('numeric and boolean validation', () => {
  it.each([
    ['PORT', '0'],
    ['PORT', '70000'],
    ['PORT', '3000.5'],
    ['PORT', 'abc'],
    ['RATE_LIMIT_MAX', '0'],
    ['RATE_LIMIT_WINDOW_MINUTES', '-5'],
    ['RATE_LIMIT_ORDER_GLOBAL_MAX', '1e3'],
    ['WEBHOOK_MAX_SKEW_SECONDS', '0'],
    ['NOTIFY_ON_DELIVERED', 'yes'],
    ['NOTIFY_ON_DELIVERED', 'TRUE'],
    ['NOTIFY_ON_DELIVERED', '1'],
    ['DEFAULT_REGION', 'usa'],
    ['MAP_TILE_URL', 'http://tiles.example.com/{z}/{x}/{y}.png'],
    ['MAP_TILE_URL', 'https://tiles.example.com/tile.png'],
  ])('rejects %s=%s', (key, value) => {
    expect(errorOf(validEnv({ [key]: value })).invalidVariables).toEqual([key]);
  });
});
