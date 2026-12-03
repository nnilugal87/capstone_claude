import type express from 'express';
import type { Container } from '../container';
import { createOptOutService } from '../services/OptOutService';
import { createNotificationService } from '../services/NotificationService';
import { createSmsDispatcher, type SmsDispatcher } from '../services/SmsDispatcher';
import { createFailedAttemptLimiter } from '../services/FailedAttemptLimiter';
import { createTrackingService } from '../services/TrackingService';
import { createVerificationService } from '../services/VerificationService';
import { createApp } from './app';
import { trackRateLimit } from './middleware/trackRateLimit';
import type { CarrierRouterDeps } from './routes/carrierRoute';
import type { SmsInboundRouterDeps } from './routes/smsInboundRoute';
import { registerRoutes } from './routes';

const MS_PER_MINUTE = 60_000;

export interface BuildAppOptions {
  /** Injectable clock for the limiter (epoch ms); tests only. */
  now?: () => number;
  /** Replaces the SMS dispatcher built for the carrier route (tests flush it). */
  smsDispatcher?: SmsDispatcher;
}

/** Dependencies of the carrier route; supplied together, or the route is not mounted. */
type CarrierContainer = Pick<
  Container,
  'carrierFeed' | 'processedEventStore' | 'consentRepository' | 'notificationLedger' | 'smsProvider'
>;

const WEBHOOK_DEP_NAMES = [
  'carrierFeed',
  'processedEventStore',
  'consentRepository',
  'notificationLedger',
  'smsProvider',
] as const;

/**
 * The carrier and inbound-SMS webhooks are mounted together, only when ALL their dependencies are
 * present. Providing some but not all would silently leave both routes unmounted, so fail loudly
 * naming the missing dependencies. Providing none is valid (tracking-only app).
 */
export function assertWebhookDepsComplete(container: Partial<CarrierContainer>): void {
  const missing = WEBHOOK_DEP_NAMES.filter((name) => !container[name]);
  if (missing.length > 0 && missing.length < WEBHOOK_DEP_NAMES.length) {
    throw new Error(`Webhook routes need all dependencies; missing: ${missing.join(', ')}`);
  }
}

/** Composes limiter, services and routes from the container's dependencies. Never listens. */
export function buildApp(
  container: Pick<Container, 'config' | 'logger' | 'orderRepository'> & Partial<CarrierContainer>,
  options: BuildAppOptions = {},
): express.Express {
  assertWebhookDepsComplete(container);
  const { config, logger, orderRepository } = container;
  const limiter = createFailedAttemptLimiter({
    maxPerIp: config.rateLimitMax,
    maxPerOrderIp: config.rateLimitMax,
    maxPerOrderGlobal: config.rateLimitOrderGlobalMax,
    windowMs: config.rateLimitWindowMinutes * MS_PER_MINUTE,
    ...(options.now ? { now: options.now } : {}),
  });
  const verificationService = createVerificationService({
    orderRepository,
    defaultRegion: config.defaultRegion,
  });
  const trackingService = createTrackingService({ verificationService });
  const deps = {
    trackingService,
    trackRateLimit: trackRateLimit({ limiter, logger }),
    logger,
    carrier: buildCarrierDeps(container, options),
    smsInbound: buildSmsInboundDeps(container),
  };
  return createApp({ config, logger, registerRoutes: (app) => registerRoutes(app, deps) });
}

function buildCarrierDeps(
  container: Pick<Container, 'config' | 'logger' | 'orderRepository'> & Partial<CarrierContainer>,
  options: BuildAppOptions,
): CarrierRouterDeps | undefined {
  const { config, logger, orderRepository } = container;
  const { carrierFeed, processedEventStore, consentRepository, notificationLedger, smsProvider } =
    container;
  if (
    !carrierFeed ||
    !processedEventStore ||
    !consentRepository ||
    !notificationLedger ||
    !smsProvider
  ) {
    return undefined;
  }
  const smsDispatcher =
    options.smsDispatcher ??
    createSmsDispatcher({
      smsProvider,
      consentRepository,
      notificationLedger,
      logger,
      trackingBaseUrl: config.trackingBaseUrl,
    });
  const notificationService = createNotificationService({
    orderRepository,
    consentRepository,
    smsDispatcher,
    notifyOnDelivered: config.notifyOnDelivered,
    logger,
  });
  return { carrierFeed, processedEventStore, orderRepository, notificationService, logger };
}

function buildSmsInboundDeps(
  container: Pick<Container, 'config' | 'logger'> & Partial<CarrierContainer>,
): SmsInboundRouterDeps | undefined {
  const { config, logger, consentRepository, smsProvider } = container;
  if (!consentRepository || !smsProvider) return undefined;
  const optOutService = createOptOutService({
    consentRepository,
    smsProvider,
    logger,
    defaultRegion: config.defaultRegion,
  });
  return { smsProvider, optOutService, logger };
}
