import express from 'express';
import type { Logger } from 'pino';
import type { SmsProvider } from '../../providers/sms/SmsProvider';
import type { OptOutService } from '../../services/OptOutService';
import { rawBodyJson } from '../middleware/bodyParsers';
import { smsWebhookAuth } from '../middleware/webhookAuth';
import '../types';

export interface SmsInboundRouterDeps {
  smsProvider: SmsProvider;
  optOutService: OptOutService;
  logger: Logger;
}

/**
 * Ack format (architecture s6.3, "empty TwiML-style ack"): 200, `Content-Type: application/xml`,
 * body `<Response/>` (an empty TwiML response, so providers that expect TwiML send no reply).
 * `Cache-Control: no-store`. The ack is a constant, byte-identical for every authenticated request.
 */
const ACK_BODY = '<Response/>';

/**
 * POST /sms/inbound, mounted under /api (final path /api/sms/inbound). Chain:
 * raw body parse -> provider HMAC verify + parse (T-27) -> OptOutService -> constant 200 ack
 * (FR-12, FR-13, AC3, DR-10, DR-15).
 *
 * 401 vs 200 boundary: an unauthenticated OR unparseable request (bad/missing/stale signature,
 * wrong secret, tampered body, schema failure, unparseable `from`; the adapter returns null for all
 * of these) gets the middleware's generic 401. Once the adapter accepted the request it is
 * authentic, and EVERY outcome is 200: STOP, non-keyword text ("please stop", "hello"), a repeated
 * STOP (no second confirmation), a failed confirmation send, or a consent repository error. A
 * non-2xx would make the provider retry and could re-trigger confirmations, and a differing
 * response would reveal whether a number is opted out. OptOutService never throws; the try/catch
 * here is purely defensive and logs only an error code, never the message, phone or error text.
 */
export function createSmsInboundRouter(deps: SmsInboundRouterDeps): express.Router {
  const { smsProvider, optOutService, logger } = deps;
  const router = express.Router();

  router.post(
    '/sms/inbound',
    rawBodyJson(),
    smsWebhookAuth({ smsProvider, logger }),
    async (req, res) => {
      const log = req.log ?? logger;
      const sms = req.inboundSms;
      try {
        if (sms === undefined) throw new Error('inbound sms missing after authentication');
        // The adapter names the field `fromE164`; the service takes `from`.
        await optOutService.handleInbound({ from: sms.fromE164, body: sms.body });
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        log.error({ code: typeof code === 'string' ? code : 'UNKNOWN' }, 'inbound sms failed');
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).type('application/xml').send(ACK_BODY);
    },
  );

  return router;
}
