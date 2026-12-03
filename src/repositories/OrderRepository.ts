import type { Order } from '../domain/types';
import type { OrderStatus } from '../domain/status';

/**
 * Order store contract (architecture s3, DR-07, DR-15).
 *
 * All methods are async so file or database backed implementations can replace the
 * in-memory one without changing callers.
 *
 * Logging: implementations and callers must not log phone numbers or emails
 * from Order records; log the order id only, and only masked where policy requires.
 */
export interface OrderRepository {
  /**
   * Look up an order by its exact id.
   * Resolves `undefined` when no order exists (not an error). Rejects only on
   * infrastructure failure.
   */
  findById(id: string): Promise<Order | undefined>;

  /**
   * Atomic compare-and-set of the status.
   *
   * Applies the change only if the stored status is still `from`. Atomicity: between the
   * check and the write no other update may interleave, so of N concurrent calls with the
   * same `from`, exactly one resolves `true`.
   *
   * Resolves `true` if applied; `false` if the order does not exist or its status is not
   * `from` (stale or duplicate). Never throws for these cases. Whether `from -> to` is a
   * legal forward transition is the caller's concern (see domain/status).
   */
  updateStatus(id: string, from: OrderStatus, to: OrderStatus): Promise<boolean>;
}
