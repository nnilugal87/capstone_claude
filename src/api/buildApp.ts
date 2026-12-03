import type express from 'express';
import type { Container } from '../container';
import { createFailedAttemptLimiter } from '../services/FailedAttemptLimiter';
import { createTrackingService } from '../services/TrackingService';
import { createVerificationService } from '../services/VerificationService';
import { createApp } from './app';
import { trackRateLimit } from './middleware/trackRateLimit';
import { registerRoutes } from './routes';

const MS_PER_MINUTE = 60_000;

export interface BuildAppOptions {
  /** Injectable clock for the limiter (epoch ms); tests only. */
  now?: () => number;
}

/** Composes limiter, services and routes from the container's dependencies. Never listens. */
export function buildApp(
  container: Pick<Container, 'config' | 'logger' | 'orderRepository'>,
  options: BuildAppOptions = {},
): express.Express {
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
  const deps = { trackingService, trackRateLimit: trackRateLimit({ limiter, logger }), logger };
  return createApp({ config, logger, registerRoutes: (app) => registerRoutes(app, deps) });
}
