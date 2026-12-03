import type express from 'express';
import type { Logger } from 'pino';
import type { TrackingService } from '../../services/TrackingService';
import type { TrackRateLimit } from '../middleware/trackRateLimit';
import { createCarrierRouter, type CarrierRouterDeps } from './carrierRoute';
import { createSmsInboundRouter, type SmsInboundRouterDeps } from './smsInboundRoute';
import { createStaticRouter } from './staticRoute';
import { createTrackRouter } from './trackRoute';

export interface RouteDependencies {
  trackingService: TrackingService;
  trackRateLimit: TrackRateLimit;
  logger: Logger;
  /** Carrier webhook deps; the route is mounted only when provided. */
  carrier?: CarrierRouterDeps;
  /** Inbound SMS webhook deps; the route is mounted only when provided. */
  smsInbound?: SmsInboundRouterDeps;
}

/** Mounts every API router. Static hosting is mounted last so it can never shadow /api. */
export function registerRoutes(app: express.Express, deps: RouteDependencies): void {
  app.use(
    '/api',
    createTrackRouter({
      trackingService: deps.trackingService,
      rateLimit: deps.trackRateLimit,
      logger: deps.logger,
    }),
  );
  if (deps.carrier) app.use('/api', createCarrierRouter(deps.carrier));
  if (deps.smsInbound) app.use('/api', createSmsInboundRouter(deps.smsInbound));
  app.use(createStaticRouter());
}
