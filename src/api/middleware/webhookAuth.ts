import type { Request, RequestHandler } from 'express';
import type { Logger } from 'pino';
import type { CarrierFeed } from '../../providers/carrier/CarrierFeed';
import type { RawInboundRequest, SmsProvider } from '../../providers/sms/SmsProvider';
import { sendError } from './errorHandlers';
import '../types';

interface WebhookAuthOptions<T> {
  /** Route label for logs; a fixed string, never request data. */
  route: string;
  /** Adapter verify+parse: returns null on ANY failure (signature, skew, payload). */
  verify: (request: RawInboundRequest) => T | null;
  /** Stores the authenticated value on the request. */
  attach: (req: Request, value: T) => void;
  logger: Logger;
}

/**
 * Generic webhook authentication core (NFR-4, NFR-5, DR-06). Requires `rawBodyJson` upstream.
 * Signature, timestamp and payload checks are delegated to the adapter (which uses
 * `verifyWebhook`: constant-time, duplicate headers rejected). Every failure gets the same
 * generic 401 so a caller cannot tell which check failed; nothing sensitive is logged.
 */
function webhookAuth<T>({ route, verify, attach, logger }: WebhookAuthOptions<T>): RequestHandler {
  return (req, res, next) => {
    const rawBody = req.rawBody;
    let value: T | null = null;
    if (Buffer.isBuffer(rawBody)) {
      try {
        value = verify({ headers: req.headers, rawBody });
      } catch {
        value = null;
      }
    }
    if (value === null) {
      (req.log ?? logger).warn({ route }, 'webhook rejected');
      res.setHeader('Cache-Control', 'no-store');
      sendError(res, 'unauthorized', req.id);
      return;
    }
    attach(req, value);
    next();
  };
}

/** Carrier webhook: sets `req.carrierEvent`. Dedupe by eventId is the route's job (T-29). */
export function carrierWebhookAuth({
  carrierFeed,
  logger,
}: {
  carrierFeed: CarrierFeed;
  logger: Logger;
}): RequestHandler {
  return webhookAuth({
    route: 'carrier',
    logger,
    verify: (request) => carrierFeed.verifyAndParse(request),
    attach: (req, event) => {
      req.carrierEvent = event;
    },
  });
}

/** Inbound SMS webhook: sets `req.inboundSms`. */
export function smsWebhookAuth({
  smsProvider,
  logger,
}: {
  smsProvider: SmsProvider;
  logger: Logger;
}): RequestHandler {
  return webhookAuth({
    route: 'sms',
    logger,
    verify: (request) => smsProvider.verifyAndParseInbound(request),
    attach: (req, sms) => {
      req.inboundSms = sms;
    },
  });
}
