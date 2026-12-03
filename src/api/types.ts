import type { Logger } from 'pino';

declare global {
  // Express augmentation is only possible through its global namespace.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Request id: well-formed inbound X-Request-Id or a generated one. */
      id: string;
      /** Child logger bound to the request id. */
      log: Logger;
      /** Exact bytes received; set only by `rawBodyJson` (webhook HMAC input). */
      rawBody?: Buffer;
    }
  }
}

export {};
