import express from 'express';
import type { Logger } from 'pino';
import type { AppConfig } from '../config';
import { apiBodyUnlessWebhook } from './middleware/bodyParsers';
import { errorHandler, notFoundHandler } from './middleware/errorHandlers';
import { requestId, requestLogging } from './middleware/requestContext';
import { noStore, securityHeaders } from './middleware/securityHeaders';

export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  /** Mounts routers after the shared middleware and before 404/error handling. */
  registerRoutes?: (app: express.Express) => void;
}

/** Pure factory: builds the Express app with security middleware; never listens (architecture s7). */
export function createApp({ config, logger, registerRoutes }: AppDependencies): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // req.ip comes from Express using this setting; X-Forwarded-For is never read directly (DR-01).
  app.set('trust proxy', config.trustProxy);

  app.use(requestId(logger));
  app.use(requestLogging);
  app.use(securityHeaders(config.mapTileUrl));
  // No CORS middleware is installed: cross-origin access is never granted.
  app.use('/api', noStore, apiBodyUnlessWebhook());

  registerRoutes?.(app);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
