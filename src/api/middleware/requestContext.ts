import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import { childForRequest, resolveRequestId } from '../../logger';
import '../types';

/** Assigns the request id (never trusting malformed input), echoes it and binds a child logger. */
export function requestId(logger: Logger): RequestHandler {
  return (req, res, next) => {
    req.id = resolveRequestId(req.get('x-request-id'));
    req.log = childForRequest(logger, req.id);
    res.setHeader('X-Request-Id', req.id);
    next();
  };
}

/** One PII-safe line per request: method and path without query (via serializeRequest) plus status. */
export const requestLogging: RequestHandler = (req, res, next) => {
  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
    req.log.info({ req, statusCode: res.statusCode, durationMs }, 'request completed');
  });
  next();
};
