import type express from 'express';
import type { Logger } from 'pino';
import type { TrackingService } from '../../services/TrackingService';
import type { TrackRateLimit } from '../middleware/trackRateLimit';
import { createTrackRouter } from './trackRoute';

export interface RouteDependencies {
  trackingService: TrackingService;
  trackRateLimit: TrackRateLimit;
  logger: Logger;
}

/** Mounts every API router. Later tasks (carrier, inbound SMS, static) add theirs here. */
export function registerRoutes(app: express.Express, deps: RouteDependencies): void {
  app.use(
    '/api',
    createTrackRouter({
      trackingService: deps.trackingService,
      rateLimit: deps.trackRateLimit,
      logger: deps.logger,
    }),
  );
}
