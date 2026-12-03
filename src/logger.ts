import { randomUUID } from 'node:crypto';
import pino, { type DestinationStream, type Logger } from 'pino';

/**
 * PII-safe logger (FR-15, NFR-6, DR-05; architecture s7).
 * - Wildcard redaction of contact fields, secret headers and cookies at several depths.
 * - Request bodies are never logged: the `req` serializer keeps method, path and request id only.
 * - Errors are logged by type and code only (message and stack can embed PII).
 * - Use `maskPhone()` from services/contact for explicit masked fields.
 */

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS = ['phone', 'email', 'contact', 'from', 'to', 'body'] as const;
const SENSITIVE_HEADERS = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-webhook-signature',
  'x-webhook-secret',
  'x-carrier-signature',
  'x-carrier-secret',
  'x-sms-signature',
  'x-api-key',
] as const;
/** Redaction is applied at depth 0 (top level) through this many wildcard levels. */
const MAX_WILDCARD_DEPTH = 4;

function wildcardPrefixes(): string[] {
  return Array.from({ length: MAX_WILDCARD_DEPTH }, (_, depth) => '*.'.repeat(depth));
}

/** Pino redact paths: `key`, `*.key`, `*.*.key`, ... plus header names under req/res and wildcards. */
export function buildRedactPaths(): string[] {
  const paths: string[] = [];
  for (const prefix of wildcardPrefixes()) {
    for (const key of SENSITIVE_KEYS) paths.push(`${prefix}${key}`);
    for (const header of SENSITIVE_HEADERS) {
      paths.push(`${prefix}headers["${header}"]`);
      paths.push(`${prefix}["${header}"]`);
    }
  }
  return paths;
}

const EMAIL_IN_TEXT = /[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/g;
const PHONE_IN_TEXT = /\+?\d[\d\s().-]{5,}\d/g;

/** Defence in depth for free-text messages: removes email addresses and phone-like digit runs. */
export function scrubText(text: string): string {
  return text.replace(EMAIL_IN_TEXT, REDACTED).replace(PHONE_IN_TEXT, REDACTED);
}

const REQUEST_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

export function generateRequestId(): string {
  return randomUUID();
}

/** Propagates a well-formed inbound request id; otherwise generates one (never trusts arbitrary text). */
export function resolveRequestId(inbound: unknown): string {
  return typeof inbound === 'string' && REQUEST_ID_SHAPE.test(inbound)
    ? inbound
    : generateRequestId();
}

export function childForRequest(logger: Logger, requestId: string): Logger {
  return logger.child({ requestId });
}

interface RequestLike {
  method?: string;
  url?: string;
  originalUrl?: string;
  id?: string;
}

function pathWithoutQuery(url: string | undefined): string | undefined {
  return url?.split(/[?#]/, 1)[0];
}

/** Keeps only method, path (no query string) and request id; bodies and headers are dropped. */
export function serializeRequest(req: RequestLike | undefined): Record<string, unknown> {
  if (typeof req !== 'object' || req === null) return {};
  return {
    method: req.method,
    path: pathWithoutQuery(req.originalUrl ?? req.url),
    requestId: req.id,
  };
}

/** Errors are logged by type and code only; message and stack may embed PII. */
export function serializeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { type: 'NonError' };
  const code = (err as { code?: unknown }).code;
  return {
    type: err.name,
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
  };
}

const DEFAULT_ERROR_MESSAGE = 'error';

function hasErrorField(arg: unknown): boolean {
  return typeof arg === 'object' && arg !== null && (arg as { err?: unknown }).err instanceof Error;
}

/**
 * Pino falls back to `err.message` as the log message when none is given, which would leak PII.
 * Ensure an explicit message is always present when an error is logged, and scrub string args.
 */
function sanitiseLogArgs(args: unknown[]): unknown[] {
  const [first, ...rest] = args;
  let normalised: unknown[] = args;
  if (first instanceof Error) {
    normalised = [{ err: first }, ...(typeof rest[0] === 'string' ? rest : [DEFAULT_ERROR_MESSAGE])];
  } else if (hasErrorField(first) && typeof rest[0] !== 'string') {
    normalised = [first, DEFAULT_ERROR_MESSAGE, ...rest];
  }
  return normalised.map((arg) => (typeof arg === 'string' ? scrubText(arg) : arg));
}

export interface LoggerOptions {
  level: string;
  /** Injectable sink so tests capture output without touching stdout. Defaults to stdout. */
  destination?: DestinationStream;
}

export function createLogger({ level, destination }: LoggerOptions): Logger {
  const options: pino.LoggerOptions = {
    level,
    redact: { paths: buildRedactPaths(), censor: REDACTED },
    serializers: { req: serializeRequest, err: serializeError },
    hooks: {
      logMethod(args, method) {
        method.apply(this, sanitiseLogArgs(args) as Parameters<typeof method>);
      },
    },
  };
  return destination === undefined ? pino(options) : pino(options, destination);
}
