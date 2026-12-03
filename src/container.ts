import path from 'node:path';
import type { Logger } from 'pino';
import type { AppConfig } from './config';
import { createLogger } from './logger';
import type { OrderRepository } from './repositories/OrderRepository';
import type { ConsentRepository } from './repositories/ConsentRepository';
import type { NotificationLedger } from './repositories/NotificationLedger';
import type { ProcessedEventStore } from './repositories/ProcessedEventStore';
import {
  createInMemoryOrderRepository,
  loadSeedOrders,
} from './repositories/InMemoryOrderRepository';
import { createFileConsentRepository } from './repositories/FileConsentRepository';
import { createFileNotificationLedger } from './repositories/FileNotificationLedger';
import { createFileProcessedEventStore } from './repositories/FileProcessedEventStore';
import type { SmsProvider } from './providers/sms/SmsProvider';
import { MockSmsProvider } from './providers/sms/MockSmsProvider';
import type { CarrierFeed } from './providers/carrier/CarrierFeed';
import { MockCarrierFeed } from './providers/carrier/MockCarrierFeed';

/**
 * Composition root (NFR-11, DR-15). Builds every dependency from an already-validated
 * AppConfig; nothing here reads process.env or keeps module-level state.
 *
 * Validation layers: config.ts (T-05) enforces the SMS_PROVIDER identifier shape and that
 * non-mock providers have credentials; this module enforces the SUPPORTED provider list.
 */

export interface Container {
  config: AppConfig;
  logger: Logger;
  orderRepository: OrderRepository;
  consentRepository: ConsentRepository;
  notificationLedger: NotificationLedger;
  processedEventStore: ProcessedEventStore;
  smsProvider: SmsProvider;
  carrierFeed: CarrierFeed;
}

export interface BuildContainerOptions {
  /** Order seed file. Defaults to `data/orders.seed.json` under the project root. */
  seedPath?: string;
}

export const SUPPORTED_SMS_PROVIDERS: readonly string[] = ['mock'];

const DEFAULT_SEED_PATH = path.resolve(__dirname, '..', 'data', 'orders.seed.json');
const SAFE_IDENTIFIER = /^[a-z][a-z0-9_-]{0,31}$/;
const DEFAULT_LOG_LEVEL = 'info';

/** Names the variable and the supported list; echoes the value only when it is a short safe identifier. */
function unsupportedProviderError(value: string): Error {
  const shown = SAFE_IDENTIFIER.test(value) ? ` "${value}"` : '';
  return new Error(
    `Unsupported SMS_PROVIDER${shown}. Supported providers: ${SUPPORTED_SMS_PROVIDERS.join(', ')}.`,
  );
}

function createSmsProvider(config: AppConfig): SmsProvider {
  switch (config.smsProvider) {
    case 'mock':
      return new MockSmsProvider({
        webhookSecret: config.smsWebhookSecret,
        maxSkewSeconds: config.webhookMaxSkewSeconds,
        defaultRegion: config.defaultRegion,
      });
    default:
      throw unsupportedProviderError(config.smsProvider);
  }
}

/** Overrides replace dependencies; an overridden dependency is never constructed. */
export async function buildContainer(
  config: AppConfig,
  overrides: Partial<Container> = {},
  options: BuildContainerOptions = {},
): Promise<Container> {
  const effectiveConfig = overrides.config ?? config;
  const { dataDir } = effectiveConfig;

  // Validate the provider first so a bad value fails before any file is touched.
  const smsProvider = overrides.smsProvider ?? createSmsProvider(effectiveConfig);

  return {
    config: effectiveConfig,
    logger: overrides.logger ?? createLogger({ level: DEFAULT_LOG_LEVEL }),
    orderRepository:
      overrides.orderRepository ??
      createInMemoryOrderRepository(loadSeedOrders(options.seedPath ?? DEFAULT_SEED_PATH)),
    consentRepository:
      overrides.consentRepository ?? (await createFileConsentRepository({ dataDir })),
    notificationLedger:
      overrides.notificationLedger ?? (await createFileNotificationLedger({ dataDir })),
    processedEventStore:
      overrides.processedEventStore ?? (await createFileProcessedEventStore({ dataDir })),
    smsProvider,
    carrierFeed:
      overrides.carrierFeed ??
      new MockCarrierFeed({
        webhookSecret: effectiveConfig.carrierWebhookSecret,
        maxSkewSeconds: effectiveConfig.webhookMaxSkewSeconds,
      }),
  };
}
