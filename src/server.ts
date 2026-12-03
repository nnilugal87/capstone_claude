import type { Server } from 'node:http';

import { loadConfig } from './config';
import { buildContainer, type Container } from './container';
import { createLogger } from './logger';
import { buildApp } from './api/buildApp';
import { reconcileStaleClaims } from './services/reconcileStaleClaims';
import { createSmsDispatcher, type SmsDispatcher } from './services/SmsDispatcher';
import type { Logger } from 'pino';

export const SERVICE_NAME = 'guest-order-tracking';

export interface CreateServerOptions {
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  containerOverrides?: Partial<Container>;
}

export interface RunningServer {
  app: ReturnType<typeof buildApp>;
  start(port?: number): Promise<Server>;
  shutdown(server: Server): Promise<void>;
}

export async function createServer(options: CreateServerOptions = {}): Promise<RunningServer> {
  const config = loadConfig(options.env ?? process.env);
  const logger = options.logger ?? createLogger({ level: 'info' });
  const container = await buildContainer(config, {
    ...(options.containerOverrides?.config ? { config: options.containerOverrides.config } : {}),
    ...options.containerOverrides,
    logger,
  });

  await reconcileStaleClaims({
    notificationLedger: container.notificationLedger,
    logger,
  });

  const dispatcher = createSmsDispatcher({
    smsProvider: container.smsProvider,
    consentRepository: container.consentRepository,
    notificationLedger: container.notificationLedger,
    logger,
    trackingBaseUrl: container.config.trackingBaseUrl,
  });

  const app = buildApp(container, { smsDispatcher: dispatcher });

  return {
    app,
    start(port = container.config.port): Promise<Server> {
      return new Promise((resolve, reject) => {
        const server = app.listen(port, '0.0.0.0', () => resolve(server));
        server.once('error', reject);
      });
    },
    shutdown(server: Server): Promise<void> {
      return gracefulShutdown({ server, dispatcher, logger, timeoutMs: 10_000 });
    },
  };
}

export interface GracefulShutdownOptions {
  server: {
    close(callback: (err?: Error) => void): unknown;
    closeIdleConnections?: () => void;
  };
  dispatcher?: SmsDispatcher;
  logger: Logger;
  timeoutMs?: number;
}

export async function gracefulShutdown(options: GracefulShutdownOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  options.server.closeIdleConnections?.();

  await new Promise<void>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve();
      }
    }, timeoutMs);

    options.server.close((err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) options.logger.error({ err }, 'http server shutdown failed');
      resolve();
    });
  });

  if (!options.dispatcher) {
    options.logger.info('shutdown complete');
    return;
  }

  const flush = options.dispatcher.flush();
  let timedOut = false;
  await Promise.race([
    flush.then(() => undefined),
    new Promise<void>((resolve) => {
      setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
    }),
  ]);

  if (timedOut) {
    options.logger.warn({ pending: options.dispatcher.pending() }, 'flush timed out');
  }
  options.logger.info('shutdown complete');
}

if (require.main === module) {
  void createServer()
    .then((running) => {
      const server = running.start();
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => {
          void server.then((httpServer) => running.shutdown(httpServer));
        });
      }
    })
    .catch((err: unknown) => {
      const logger = createLogger({ level: 'silent' });
      logger.error({ err }, 'server startup failed');
      process.exitCode = 1;
    });
}
