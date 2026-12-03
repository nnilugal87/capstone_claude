import express, { type RequestHandler } from 'express';
import '../types';

export const API_JSON_LIMIT = '2kb';
export const WEBHOOK_JSON_LIMIT = '8kb';

/** Webhook routes capture the raw body for HMAC verification and are excluded from the API parser. */
export const WEBHOOK_PATHS: readonly string[] = ['/api/carrier/events', '/api/sms/inbound'];

const JSON_TYPE = 'application/json';

function hasBody(headers: express.Request['headers']): boolean {
  const length = Number(headers['content-length'] ?? 0);
  return length > 0 || headers['transfer-encoding'] !== undefined;
}

/** Rejects any request that carries a body that is not application/json (415). */
export const requireJsonContentType: RequestHandler = (req, _res, next) => {
  if (hasBody(req.headers) && !req.is(JSON_TYPE)) {
    next({ type: 'unsupported_media_type' });
    return;
  }
  next();
};

function jsonParser(limit: string, keepRaw: boolean): RequestHandler {
  const parse = express.json({
    limit,
    type: JSON_TYPE,
    strict: true,
    verify: keepRaw
      ? (req, _res, buf) => {
          (req as express.Request).rawBody = Buffer.from(buf);
        }
      : undefined,
  });
  return (req, res, next) =>
    requireJsonContentType(req, res, (err?: unknown) => (err ? next(err) : parse(req, res, next)));
}

/** JSON parser for API routes: application/json only, 2 kb limit. */
export function apiJsonBody(): RequestHandler {
  return jsonParser(API_JSON_LIMIT, false);
}

/**
 * JSON parser for webhook routes (NFR-5): application/json only, 8 kb limit, and `req.rawBody`
 * holds the exact received bytes so HMAC is computed over what the sender signed.
 * Mount per route, e.g. `router.post('/carrier/events', rawBodyJson(), handler)`.
 */
export function rawBodyJson(limit: string = WEBHOOK_JSON_LIMIT): RequestHandler {
  return jsonParser(limit, true);
}

/** Applies the API parser to every /api path except webhook paths, which parse their own body. */
export function apiBodyUnlessWebhook(): RequestHandler {
  const parse = apiJsonBody();
  return (req, res, next) => {
    if (WEBHOOK_PATHS.includes(`${req.baseUrl}${req.path}`)) {
      next();
      return;
    }
    parse(req, res, next);
  };
}
