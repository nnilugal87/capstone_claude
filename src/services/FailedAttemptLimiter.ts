/**
 * In-memory failed-attempt limiter (NFR-2 per architecture v2, DR-01/02/03).
 *
 * Three fixed-window counters, all counting FAILED verifications only:
 *  - per IP,
 *  - per (order key, IP),
 *  - global per order key.
 * A counter blocks once it reaches its maximum inside its window. A window starts at the first
 * failure of a key and ends `windowMs` later (fixed window: simple, bounded, and a block never
 * lasts longer than one window).
 *
 * Memory is bounded: expired windows are pruned, and each map holds at most `maxKeys` entries.
 * Eviction only ever removes EXPIRED entries, so an active block is never lifted early. When a
 * map is full of live entries, new keys are not tracked in it: for the per-(order, IP) and global
 * maps this means the per-IP counter alone applies to that attempt; for the per-IP map it means
 * a new IP goes untracked until a window expires (accepted demo trade-off, architecture R1).
 *
 * Residual risk (DR-02): once the global per-order cap is reached, every client, including the
 * genuine owner, is blocked for that order id until the window ends.
 */

/** Shared key for malformed or non-string order ids so garbage cannot grow memory. */
export const INVALID_ORDER_KEY = '_invalid';
const UNKNOWN_IP = 'unknown';
const DEFAULT_MAX_KEYS = 10_000;
const ORDER_KEY_PATTERN = /^ORD-[A-Z0-9]{6,12}$/;

export interface LimiterOptions {
  maxPerIp: number;
  maxPerOrderIp: number;
  maxPerOrderGlobal: number;
  windowMs: number;
  /** Cap on distinct keys per counter map. */
  maxKeys?: number;
  /** Injectable clock (epoch ms). */
  now?: () => number;
}

export interface AttemptKey {
  ip: string | undefined;
  /** Supplied order id (any type); normalised by the limiter. */
  orderId: unknown;
}

export interface BlockStatus {
  blocked: boolean;
  retryAfterSeconds: number;
}

export interface FailedAttemptLimiter {
  /** Pure check; never increments. */
  isBlocked(key: AttemptKey): BlockStatus;
  /** Counts one failed attempt against all three counters. */
  recordFailure(key: AttemptKey): void;
  /** Number of tracked keys across all maps (observability and tests). */
  size(): number;
}

interface Window {
  count: number;
  resetAt: number;
}

/** Trimmed, upper-cased order id when well formed; otherwise the fixed invalid key. */
export function normaliseOrderKey(orderId: unknown): string {
  if (typeof orderId !== 'string' || orderId.length > 64) return INVALID_ORDER_KEY;
  const candidate = orderId.trim().toUpperCase();
  return ORDER_KEY_PATTERN.test(candidate) ? candidate : INVALID_ORDER_KEY;
}

class WindowCounters {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys: number,
  ) {}

  get size(): number {
    return this.windows.size;
  }

  /** Remaining block time in ms for a key, 0 when not blocked. */
  blockedForMs(key: string, now: number): number {
    const w = this.windows.get(key);
    if (!w || w.resetAt <= now || w.count < this.max) return 0;
    return w.resetAt - now;
  }

  increment(key: string, now: number): void {
    const existing = this.windows.get(key);
    if (existing && existing.resetAt > now) {
      existing.count += 1;
      return;
    }
    if (!existing && this.windows.size >= this.maxKeys) {
      this.pruneExpired(now);
      if (this.windows.size >= this.maxKeys) return; // full of live entries: do not track
    }
    this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
  }

  pruneExpired(now: number): void {
    for (const [key, w] of this.windows) {
      if (w.resetAt <= now) this.windows.delete(key);
    }
  }
}

export function createFailedAttemptLimiter(options: LimiterOptions): FailedAttemptLimiter {
  const { windowMs, now = Date.now, maxKeys = DEFAULT_MAX_KEYS } = options;
  const perIp = new WindowCounters(options.maxPerIp, windowMs, maxKeys);
  const perOrderIp = new WindowCounters(options.maxPerOrderIp, windowMs, maxKeys);
  const perOrder = new WindowCounters(options.maxPerOrderGlobal, windowMs, maxKeys);

  const keysOf = ({ ip, orderId }: AttemptKey) => {
    const safeIp = ip ?? UNKNOWN_IP;
    const orderKey = normaliseOrderKey(orderId);
    return { ip: safeIp, orderKey, orderIp: `${orderKey}|${safeIp}` };
  };

  return {
    isBlocked(attempt) {
      const t = now();
      const k = keysOf(attempt);
      const remainingMs = Math.max(
        perIp.blockedForMs(k.ip, t),
        perOrderIp.blockedForMs(k.orderIp, t),
        perOrder.blockedForMs(k.orderKey, t),
      );
      if (remainingMs <= 0) return { blocked: false, retryAfterSeconds: 0 };
      return { blocked: true, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
    },
    recordFailure(attempt) {
      const t = now();
      const k = keysOf(attempt);
      perIp.increment(k.ip, t);
      perOrderIp.increment(k.orderIp, t);
      perOrder.increment(k.orderKey, t);
    },
    size() {
      return perIp.size + perOrderIp.size + perOrder.size;
    },
  };
}
