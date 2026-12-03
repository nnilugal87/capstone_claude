import {
  REDACTED,
  childForRequest,
  createLogger,
  generateRequestId,
  resolveRequestId,
  serializeRequest,
} from '../../src/logger';
import { maskPhone } from '../../src/services/contact';

const PHONE_E164 = '+14155552671';
const PHONE_DIGITS = '4155552671';
const PHONE_FORMATTED = '(415) 555-2671';
const EMAIL = 'jane.doe@example.com';

function capture(level = 'debug') {
  const lines: string[] = [];
  const logger = createLogger({ level, destination: { write: (chunk: string) => void lines.push(chunk) } });
  return { logger, lines, output: () => lines.join('') };
}

function expectNoPii(output: string): void {
  expect(output).not.toContain(PHONE_DIGITS);
  expect(output).not.toContain(PHONE_FORMATTED);
  expect(output).not.toContain('555-2671');
  expect(output).not.toContain(EMAIL);
  expect(output).not.toContain('jane.doe');
}

describe('createLogger redaction (FR-15, NFR-6, DR-05)', () => {
  it('redacts sensitive keys at top level', () => {
    const { logger, output } = capture();
    logger.info({
      phone: PHONE_E164,
      email: EMAIL,
      contact: EMAIL,
      from: PHONE_E164,
      to: PHONE_E164,
      body: 'STOP 4155552671',
      orderId: 'ORD-ABC123',
    });
    const entry = JSON.parse(output()) as Record<string, unknown>;
    for (const key of ['phone', 'email', 'contact', 'from', 'to', 'body']) {
      expect(entry[key]).toBe(REDACTED);
    }
    expect(entry.orderId).toBe('ORD-ABC123');
    expectNoPii(output());
  });

  it('redacts at nested levels 1, 2 and 3', () => {
    const { logger, output } = capture();
    logger.info({
      a: { phone: PHONE_E164, email: EMAIL },
      b: { c: { phone: PHONE_E164, contact: EMAIL } },
      d: { e: { f: { to: PHONE_E164, body: EMAIL } } },
    });
    expectNoPii(output());
    expect(output()).toContain(REDACTED);
  });

  it('redacts secret and signature headers and cookies', () => {
    const { logger, output } = capture();
    logger.info({
      incoming: {
        headers: {
          authorization: 'Bearer top-secret-token',
          cookie: 'sid=abc-session',
          'x-webhook-signature': 'sig-value-123',
          'x-webhook-secret': 'secret-value-456',
          'x-request-id': 'keep-me',
        },
      },
      res: { headers: { 'set-cookie': 'sid=zzz-session' } },
    });
    const text = output();
    for (const leaked of [
      'top-secret-token',
      'abc-session',
      'sig-value-123',
      'secret-value-456',
      'zzz-session',
    ]) {
      expect(text).not.toContain(leaked);
    }
    expect(text).toContain('keep-me');
  });

  it('does not log message content or stack of errors, only type and code', () => {
    const { logger, output } = capture();
    const error = Object.assign(new TypeError(`failed for ${EMAIL} ${PHONE_E164}`), {
      code: 'E_PROVIDER',
    });
    logger.error({ err: error }, 'send failed');
    const entry = JSON.parse(output()) as { err: Record<string, unknown> };
    expect(entry.err).toEqual({ type: 'TypeError', code: 'E_PROVIDER' });
    expectNoPii(output());
  });

  it('serialises non-error err values safely', () => {
    const { logger, output } = capture();
    logger.error({ err: 'raw string with ' + EMAIL });
    logger.error({ err: undefined });
    expect(output()).not.toContain(EMAIL);
  });

  it('scrubs emails and phone numbers embedded in the message string', () => {
    const { logger, output } = capture();
    logger.info(`sent to ${EMAIL} and ${PHONE_E164} and ${PHONE_FORMATTED}`);
    expectNoPii(output());
    expect(output()).toContain(REDACTED);
  });

  it('keeps ordinary messages and order ids intact', () => {
    const { logger, output } = capture();
    logger.info({ orderId: 'ORD-ABC123' }, 'order ORD-ABC123 shipped');
    expect(output()).toContain('order ORD-ABC123 shipped');
  });

  it('respects the level parameter', () => {
    const { logger, lines } = capture('warn');
    logger.info('hidden');
    logger.warn('shown');
    expect(lines).toHaveLength(1);
  });

  it('works with a masked phone via maskPhone and never emits the raw number', () => {
    const { logger, output } = capture();
    logger.info({ maskedTo: maskPhone(PHONE_E164) });
    expect(output()).toContain('***2671');
    expect(output()).not.toContain(PHONE_DIGITS);
  });
});

describe('request id support', () => {
  it('generates unique UUID request ids', () => {
    const first = generateRequestId();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(generateRequestId()).not.toBe(first);
  });

  it('propagates a well-formed inbound id and replaces malformed ones', () => {
    expect(resolveRequestId('abc-123_XYZ')).toBe('abc-123_XYZ');
    for (const bad of [undefined, '', 'has space', 'x'.repeat(65), PHONE_E164, EMAIL, ['a', 'b']]) {
      expect(resolveRequestId(bad)).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('child logger stamps requestId on every line', () => {
    const { logger, lines } = capture();
    const child = childForRequest(logger, 'req-1');
    child.info('one');
    child.info({ phone: PHONE_E164 }, 'two');
    expect(lines.map((l) => (JSON.parse(l) as { requestId: string }).requestId)).toEqual([
      'req-1',
      'req-1',
    ]);
  });
});

describe('request serializer (no bodies, no query strings)', () => {
  const request = {
    method: 'POST',
    url: `/api/track?phone=${PHONE_E164}&email=${EMAIL}`,
    headers: { authorization: 'Bearer abc', cookie: 'sid=1', 'x-request-id': 'req-9' },
    body: { orderId: 'ORD-1', contact: EMAIL },
    id: 'req-9',
  };

  it('keeps only method, path and request id', () => {
    expect(serializeRequest(request)).toEqual({
      method: 'POST',
      path: '/api/track',
      requestId: 'req-9',
    });
  });

  it('uses originalUrl when present and tolerates missing fields', () => {
    expect(serializeRequest({ originalUrl: '/a/b?x=1#frag' })).toEqual({
      method: undefined,
      path: '/a/b',
      requestId: undefined,
    });
    expect(serializeRequest(undefined)).toEqual({});
    expect(serializeRequest({})).toEqual({ method: undefined, path: undefined, requestId: undefined });
  });

  it('is wired as the req serializer on the logger', () => {
    const { logger, output } = capture();
    logger.info({ req: request }, 'request');
    expectNoPii(output());
    expect(output()).not.toContain('Bearer');
    expect(output()).toContain('/api/track');
  });
});

describe('PII-in-logs test (FR-15, NFR-6)', () => {
  it('no raw phone or email appears in any captured output', () => {
    const { logger, output } = capture();
    const child = childForRequest(logger, generateRequestId());
    const err = Object.assign(new Error(`bad contact ${EMAIL} / ${PHONE_FORMATTED}`), {
      code: 'E_X',
      phone: PHONE_E164,
    });

    logger.info({ phone: PHONE_E164, email: EMAIL });
    logger.info({ lvl1: { to: PHONE_E164, from: PHONE_E164 } });
    logger.info({ lvl1: { lvl2: { contact: EMAIL, email: EMAIL } } });
    logger.info({ lvl1: { lvl2: { lvl3: { phone: PHONE_E164 } } } });
    logger.info({ req: { method: 'GET', url: `/track?contact=${EMAIL}&p=${PHONE_DIGITS}` } });
    logger.info({ res: { headers: { authorization: 'x' } } }, `url /t?phone=${PHONE_DIGITS}`);
    child.error({ err }, `failed ${EMAIL}`);
    child.warn({ event: { body: `STOP ${PHONE_DIGITS}`, from: PHONE_E164 } });
    logger.error({ err });
    logger.error(err);
    logger.error(err, `direct ${EMAIL}`);

    expectNoPii(output());
  });
});
