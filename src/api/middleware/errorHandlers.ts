import type { ErrorRequestHandler, RequestHandler, Response } from 'express';
import '../types';

/** Generic, PII-free error bodies; never include messages, paths, stacks or request data. */
const ERRORS = {
  invalid_request: 400,
  unauthorized: 401,
  not_found: 404,
  payload_too_large: 413,
  too_many_requests: 429,
  unsupported_media_type: 415,
  internal_error: 500,
} as const;

export type ErrorCode = keyof typeof ERRORS;

export function sendError(res: Response, code: ErrorCode, requestId: string): void {
  res.status(ERRORS[code]).json({ error: code, requestId });
}

export const notFoundHandler: RequestHandler = (req, res) => {
  sendError(res, 'not_found', req.id);
};

function classify(err: unknown): ErrorCode {
  const type = (err as { type?: unknown } | null)?.type;
  switch (type) {
    case 'unsupported_media_type':
    case 'charset.unsupported':
    case 'encoding.unsupported':
      return 'unsupported_media_type';
    case 'entity.too.large':
      return 'payload_too_large';
    case 'entity.parse.failed':
    case 'entity.verify.failed':
    case 'request.size.invalid':
    case 'request.aborted':
      return 'invalid_request';
    default:
      return 'internal_error';
  }
}

/** Central error handler: generic body, and only the error type/code is logged. */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const code = classify(err);
  // The logger's `err` serializer reduces the error to type and code only.
  const fields = { err, clientError: code };
  if (code === 'internal_error') req.log.error(fields, 'request failed');
  else req.log.warn(fields, 'request rejected');
  sendError(res, code, req.id);
};
