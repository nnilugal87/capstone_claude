import express from 'express';
import type { Logger } from 'pino';
import type { TrackingService } from '../../services/TrackingService';
import { parseTrackRequest } from '../schemas/trackRequest.schema';
import { sendError } from '../middleware/errorHandlers';
import type { TrackRateLimit } from '../middleware/trackRateLimit';
import '../types';

export interface TrackRouterDeps {
  trackingService: TrackingService;
  rateLimit: TrackRateLimit;
  logger: Logger;
}

/**
 * POST /track, mounted under /api (final path /api/track). Chain: rate-limit guard (before any
 * lookup) -> schema parse -> tracking service -> respond (FR-1..6, FR-14, NFR-1..3, NFR-5).
 *
 * Every verification or schema failure is the same 404 and counts once toward the limiter.
 * Repository errors are infrastructure failures: they go to next(err) (generic 500) and are
 * neither reported as 404 nor counted. Contact values are never logged or echoed.
 */
export function createTrackRouter({ trackingService, rateLimit, logger }: TrackRouterDeps): express.Router {
  const router = express.Router();

  router.post('/track', rateLimit.guard, (req, res, next) => {
    const fail = (): void => {
      rateLimit.recordFailure(req);
      (req.log ?? logger).info('track lookup failed');
      sendError(res, 'order_not_found', req.id);
    };

    const parsed = parseTrackRequest(req.body);
    if (!parsed.ok) {
      fail();
      return;
    }
    trackingService.track(parsed.value.orderId, parsed.value.contact).then((result) => {
      if (!result.found) {
        fail();
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(result.view);
    }, next);
  });

  return router;
}
