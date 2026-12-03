import type { Request, RequestHandler } from 'express';
import type { Logger } from 'pino';
import type { FailedAttemptLimiter } from '../../services/FailedAttemptLimiter';
import { sendError } from './errorHandlers';
import '../types';

export interface TrackRateLimit {
  /** Runs BEFORE any order lookup; answers a generic 429 when blocked. */
  guard: RequestHandler;
  /** The route calls this after a FAILED verification only (successes never count). */
  recordFailure(req: Request): void;
}

/** Tolerant extraction: never throws and does not require the body to pass the schema. */
function suppliedOrderId(req: Request): unknown {
  const body: unknown = req.body;
  if (typeof body !== 'object' || body === null) return undefined;
  return (body as { orderId?: unknown }).orderId;
}

/**
 * Express glue for the failed-attempt limiter. The client IP is `req.ip` only, which Express
 * derives from the `trust proxy` setting; X-Forwarded-For is never read here (DR-01). The 429 body
 * is identical for real and non-existent orders and contains no order id or contact data.
 */
export function trackRateLimit({
  limiter,
  logger,
}: {
  limiter: FailedAttemptLimiter;
  logger: Logger;
}): TrackRateLimit {
  const keyOf = (req: Request) => ({ ip: req.ip, orderId: suppliedOrderId(req) });
  return {
    guard(req, res, next) {
      const status = limiter.isBlocked(keyOf(req));
      if (!status.blocked) {
        next();
        return;
      }
      (req.log ?? logger).warn({ retryAfterSeconds: status.retryAfterSeconds }, 'rate limited');
      res.setHeader('Retry-After', String(status.retryAfterSeconds));
      res.setHeader('Cache-Control', 'no-store');
      sendError(res, 'too_many_requests', req.id);
    },
    recordFailure(req) {
      limiter.recordFailure(keyOf(req));
    },
  };
}
