import express from 'express';
import type { Logger } from 'pino';
import type { CarrierFeed, CarrierStatusEvent } from '../../providers/carrier/CarrierFeed';
import type { OrderRepository, TrackingUpdate } from '../../repositories/OrderRepository';
import type { ProcessedEventStore } from '../../repositories/ProcessedEventStore';
import { isForward } from '../../domain/status';
import type { NotificationService } from '../../services/NotificationService';
import { rawBodyJson } from '../middleware/bodyParsers';
import { carrierWebhookAuth } from '../middleware/webhookAuth';
import '../types';

export interface CarrierRouterDeps {
  carrierFeed: CarrierFeed;
  processedEventStore: ProcessedEventStore;
  orderRepository: OrderRepository;
  notificationService: NotificationService;
  logger: Logger;
}

/** CAS attempts before giving up with an error (each loss means another update interleaved). */
const MAX_CAS_ATTEMPTS = 3;

/**
 * POST /carrier/events, mounted under /api (final path /api/carrier/events). Chain:
 * raw body parse -> HMAC auth (generic 401, T-27) -> process -> 202 (FR-5, FR-6, FR-8, FR-11).
 *
 * Ordering and error policy (DR-06, DR-07, DR-08, DR-17):
 *  1. `hasProcessed(eventId)`: a known duplicate is acknowledged and nothing else happens.
 *  2. `findById`: an unknown order is acknowledged and only the order id is logged.
 *  3. Compare-and-set `updateStatus(from = current, to = event.status)`. Not-forward events
 *     (stale, out-of-order, same status) are ignored but acknowledged. If the CAS loses a race the
 *     order is re-read and re-evaluated, up to MAX_CAS_ATTEMPTS. ETA and coordinates are applied
 *     in the same atomic step as a successful forward transition. A same-status or stale event
 *     never updates them (documented choice: only forward transitions change tracking data).
 *  4. After a successful transition `notificationService.onStatusChanged` is awaited; it never
 *     throws and only enqueues (SMS sending is asynchronous, DR-17).
 *  5. `markProcessed(eventId)` runs LAST, after the effects.
 *
 * Why the dedupe mark is last: if it ran first and the update then failed, the carrier's retry
 * would be treated as a duplicate and the legitimate status change would be silently lost. With
 * the mark last, an internal error (repository or store failure) goes to next(err) as a generic
 * 500 and the carrier's retry reprocesses the event. Reprocessing is safe: the CAS only applies a
 * forward transition once, and the dispatcher's ledger claim allows one SMS per (order, status).
 * Concurrent duplicates that both pass step 1 are therefore harmless: one wins the CAS, the rest
 * see a not-forward status. If the process dies after the CAS but before the notification is
 * enqueued, the status change is kept and the SMS is not resent (at-most-once, DR-08).
 *
 * Every authenticated, well-formed event that does not hit an internal error gets the identical
 * 202 `{status:'accepted'}` body, so the endpoint leaks nothing about orders. Contact data is
 * never read here or logged.
 */
export function createCarrierRouter(deps: CarrierRouterDeps): express.Router {
  const { carrierFeed, processedEventStore, orderRepository, notificationService, logger } = deps;
  const router = express.Router();

  async function applyTransition(event: CarrierStatusEvent): Promise<boolean | 'unknown-order'> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const order = await orderRepository.findById(event.orderId);
      if (order === undefined) return 'unknown-order';
      if (!isForward(order.status, event.status)) return false;
      const applied = await orderRepository.updateStatus(
        event.orderId,
        order.status,
        event.status,
        trackingOf(event),
      );
      if (applied) return true;
    }
    throw new Error('Order status update kept losing to concurrent updates');
  }

  async function process(event: CarrierStatusEvent, log: Logger): Promise<void> {
    if (await processedEventStore.hasProcessed(event.eventId)) {
      log.info({ eventId: event.eventId }, 'carrier event duplicate ignored');
      return;
    }
    const outcome = await applyTransition(event);
    if (outcome === 'unknown-order') {
      log.info({ orderId: event.orderId }, 'carrier event for unknown order ignored');
      return;
    }
    if (outcome) {
      await notificationService.onStatusChanged({ orderId: event.orderId, status: event.status });
      log.info({ orderId: event.orderId, status: event.status }, 'order status updated');
    } else {
      log.info(
        { orderId: event.orderId, status: event.status },
        'carrier event not forward, ignored',
      );
    }
    await processedEventStore.markProcessed(event.eventId);
  }

  router.post(
    '/carrier/events',
    rawBodyJson(),
    carrierWebhookAuth({ carrierFeed, logger }),
    (req, res, next) => {
      const event = req.carrierEvent;
      if (event === undefined) {
        next(new Error('carrier event missing after authentication'));
        return;
      }
      process(event, req.log ?? logger).then(() => {
        res.setHeader('Cache-Control', 'no-store');
        res.status(202).json({ status: 'accepted' });
      }, next);
    },
  );

  return router;
}

/** ETA and coordinates carried by the event, if any (the feed guarantees lat and lon together). */
function trackingOf(event: CarrierStatusEvent): TrackingUpdate | undefined {
  const { eta, lat, lon } = event;
  if (eta === undefined && lat === undefined && lon === undefined) return undefined;
  return {
    ...(eta !== undefined && { eta }),
    ...(lat !== undefined && lon !== undefined && { lat, lon }),
  };
}
