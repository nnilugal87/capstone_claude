import { isIP } from 'node:net';
import { z } from 'zod';

/**
 * Validated application configuration (NFR-4, DR-01, DR-12, DR-19).
 * Fails fast at startup. Error messages list variable NAMES only, never values (secrets rule).
 */

/** Every environment variable the loader reads (architecture s9). `.env.example` is tested against this. */
export const ENV_KEYS = [
  'PORT',
  'DEFAULT_REGION',
  'TRUST_PROXY',
  'SMS_PROVIDER',
  'SMS_API_KEY',
  'SMS_FROM_NUMBER',
  'SMS_WEBHOOK_SECRET',
  'CARRIER_WEBHOOK_SECRET',
  'WEBHOOK_MAX_SKEW_SECONDS',
  'TRACKING_BASE_URL',
  'MAP_TILE_URL',
  'DATA_DIR',
  'RATE_LIMIT_MAX',
  'RATE_LIMIT_ORDER_GLOBAL_MAX',
  'RATE_LIMIT_WINDOW_MINUTES',
  'NOTIFY_ON_DELIVERED',
] as const;

export type EnvKey = (typeof ENV_KEYS)[number];

/** Secret variables; never echoed anywhere. */
export const SECRET_ENV_KEYS: readonly EnvKey[] = [
  'SMS_API_KEY',
  'SMS_WEBHOOK_SECRET',
  'CARRIER_WEBHOOK_SECRET',
];

/**
 * Max length of TRACKING_BASE_URL (DR-19). The SMS link is `<base>?order=<id>`; with the longest
 * Order ID (`ORD-` + 12 = 16 chars) and `?order=` (7 chars) the link costs base + 23 chars,
 * leaving 160 - 60 - 23 = 77 characters for the message text and the STOP hint.
 */
export const MAX_TRACKING_BASE_URL_LENGTH = 60;

const DEFAULTS: Partial<Record<EnvKey, string>> = {
  PORT: '3000',
  DEFAULT_REGION: 'US',
  SMS_PROVIDER: 'mock',
  TRACKING_BASE_URL: 'http://localhost:3000/track',
  MAP_TILE_URL: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  DATA_DIR: './data',
  RATE_LIMIT_MAX: '5',
  RATE_LIMIT_WINDOW_MINUTES: '15',
  RATE_LIMIT_ORDER_GLOBAL_MAX: '20',
  TRUST_PROXY: 'false',
  WEBHOOK_MAX_SKEW_SECONDS: '300',
  NOTIFY_ON_DELIVERED: 'false',
};

/** Express `trust proxy` value: false, hop count, or list of CIDRs/IPs/keywords. Never `true`. */
export type TrustProxySetting = false | number | string[];

const MAX_PROXY_HOPS = 32;
const PROXY_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

export interface AppConfig {
  port: number;
  defaultRegion: string;
  trustProxy: TrustProxySetting;
  smsProvider: string;
  smsApiKey: string | undefined;
  smsFromNumber: string | undefined;
  smsWebhookSecret: string;
  carrierWebhookSecret: string;
  webhookMaxSkewSeconds: number;
  trackingBaseUrl: string;
  mapTileUrl: string;
  dataDir: string;
  rateLimitMax: number;
  rateLimitOrderGlobalMax: number;
  rateLimitWindowMinutes: number;
  notifyOnDelivered: boolean;
}

export class ConfigError extends Error {
  readonly invalidVariables: readonly string[];

  constructor(invalidVariables: readonly string[]) {
    super(
      `Invalid configuration. Missing or invalid environment variables: ${invalidVariables.join(', ')}. See .env.example.`,
    );
    this.name = 'ConfigError';
    this.invalidVariables = invalidVariables;
  }
}

function intInRange(min: number, max: number): z.ZodType<number, string> {
  return z
    .string()
    .regex(/^\d{1,9}$/)
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));
}

const strictBoolean = z.enum(['true', 'false']).transform((value) => value === 'true');

function isValidProxyEntry(entry: string): boolean {
  if (PROXY_KEYWORDS.has(entry)) return true;
  const [address, prefix, ...rest] = entry.split('/');
  if (rest.length > 0 || address === undefined) return false;
  const version = isIP(address);
  if (version === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (version === 4 ? 32 : 128);
}

/** Parses TRUST_PROXY into false | hop count | list of strings, or returns undefined if garbage. */
export function parseTrustProxy(raw: string): TrustProxySetting | undefined {
  if (raw === 'false') return false;
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    return hops >= 1 && hops <= MAX_PROXY_HOPS ? hops : undefined;
  }
  const entries = raw.split(',').map((entry) => entry.trim());
  return entries.every(isValidProxyEntry) ? entries : undefined;
}

const trustProxySchema = z.string().transform((raw, ctx) => {
  const parsed = parseTrustProxy(raw);
  if (parsed === undefined) {
    ctx.addIssue({ code: 'custom', message: 'invalid' });
    return z.NEVER;
  }
  return parsed;
});

function isAllowedTrackingBaseUrl(raw: string): boolean {
  if (raw.length > MAX_TRACKING_BASE_URL_LENGTH || /[?#]/.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '') return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
}

const trackingBaseUrlSchema = z.string().refine(isAllowedTrackingBaseUrl, 'invalid');

const mapTileUrlSchema = z
  .string()
  .refine(
    (raw) => raw.startsWith('https://') && ['{z}', '{x}', '{y}'].every((p) => raw.includes(p)),
    'invalid',
  );

const envSchema = z
  .object({
    PORT: intInRange(1, 65535),
    DEFAULT_REGION: z.string().regex(/^[A-Z]{2}$/),
    TRUST_PROXY: trustProxySchema,
    SMS_PROVIDER: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    SMS_API_KEY: z.string().optional(),
    SMS_FROM_NUMBER: z
      .string()
      .regex(/^\+[1-9]\d{6,14}$/)
      .optional(),
    SMS_WEBHOOK_SECRET: z.string().min(1),
    CARRIER_WEBHOOK_SECRET: z.string().min(1),
    WEBHOOK_MAX_SKEW_SECONDS: intInRange(1, 3600),
    TRACKING_BASE_URL: trackingBaseUrlSchema,
    MAP_TILE_URL: mapTileUrlSchema,
    DATA_DIR: z.string().min(1),
    RATE_LIMIT_MAX: intInRange(1, 100000),
    RATE_LIMIT_ORDER_GLOBAL_MAX: intInRange(1, 100000),
    RATE_LIMIT_WINDOW_MINUTES: intInRange(1, 1440),
    NOTIFY_ON_DELIVERED: strictBoolean,
  })
  .superRefine((env, ctx) => {
    if (env.SMS_PROVIDER === 'mock') return;
    for (const key of ['SMS_API_KEY', 'SMS_FROM_NUMBER'] as const) {
      if (env[key] === undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'required for non-mock provider' });
      }
    }
  });

/** Trims values, treats empty strings as unset, then applies defaults. */
function normalise(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const normalised: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    const trimmed = env[key]?.trim();
    normalised[key] = trimmed === undefined || trimmed === '' ? DEFAULTS[key] : trimmed;
  }
  return normalised;
}

/** Pure loader: validates the given env object. Throws ConfigError naming invalid variables only. */
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const result = envSchema.safeParse(normalise(env));
  if (!result.success) {
    const names = new Set<string>();
    for (const issue of result.error.issues) {
      names.add(String(issue.path[0] ?? 'UNKNOWN'));
    }
    throw new ConfigError([...names]);
  }
  const v = result.data;
  return {
    port: v.PORT,
    defaultRegion: v.DEFAULT_REGION,
    trustProxy: v.TRUST_PROXY,
    smsProvider: v.SMS_PROVIDER,
    smsApiKey: v.SMS_API_KEY,
    smsFromNumber: v.SMS_FROM_NUMBER,
    smsWebhookSecret: v.SMS_WEBHOOK_SECRET,
    carrierWebhookSecret: v.CARRIER_WEBHOOK_SECRET,
    webhookMaxSkewSeconds: v.WEBHOOK_MAX_SKEW_SECONDS,
    trackingBaseUrl: v.TRACKING_BASE_URL,
    mapTileUrl: v.MAP_TILE_URL,
    dataDir: v.DATA_DIR,
    rateLimitMax: v.RATE_LIMIT_MAX,
    rateLimitOrderGlobalMax: v.RATE_LIMIT_ORDER_GLOBAL_MAX,
    rateLimitWindowMinutes: v.RATE_LIMIT_WINDOW_MINUTES,
    notifyOnDelivered: v.NOTIFY_ON_DELIVERED,
  };
}

let cached: AppConfig | undefined;

/** Lazily-built default config from process.env; built on first call so importing is side-effect free. */
export function getConfig(): AppConfig {
  cached ??= loadConfig(process.env);
  return cached;
}
