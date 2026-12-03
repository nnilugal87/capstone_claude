/** Order lifecycle statuses (architecture s5). Order of STATUS_ORDER is the only valid progression. */
export const OrderStatus = {
  CONFIRMED: 'CONFIRMED',
  SHIPPED: 'SHIPPED',
  OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY',
  DELIVERED: 'DELIVERED',
} as const;

export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];

export const STATUS_ORDER: readonly OrderStatus[] = [
  OrderStatus.CONFIRMED,
  OrderStatus.SHIPPED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
];

export function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === 'string' && (STATUS_ORDER as readonly string[]).includes(value);
}

/** True only when `to` is strictly later than `from`. Same and backward transitions are false. */
export function isForward(from: OrderStatus, to: OrderStatus): boolean {
  return STATUS_ORDER.indexOf(to) > STATUS_ORDER.indexOf(from);
}

/**
 * Carrier state mapping (design review A2). Raw states are trimmed, upper-cased and have spaces or
 * hyphens turned into underscores before an exact lookup. Anything not listed is unknown and is
 * ignored by callers (returns undefined) rather than guessed at.
 */
const CARRIER_STATE_MAP: ReadonlyMap<string, OrderStatus> = new Map<string, OrderStatus>([
  ['CONFIRMED', OrderStatus.CONFIRMED],
  ['ORDER_CONFIRMED', OrderStatus.CONFIRMED],
  ['LABEL_CREATED', OrderStatus.CONFIRMED],
  ['PRE_TRANSIT', OrderStatus.CONFIRMED],
  ['SHIPPED', OrderStatus.SHIPPED],
  ['PICKED_UP', OrderStatus.SHIPPED],
  ['IN_TRANSIT', OrderStatus.SHIPPED],
  ['OUT_FOR_DELIVERY', OrderStatus.OUT_FOR_DELIVERY],
  ['DELIVERED', OrderStatus.DELIVERED],
]);

export function mapCarrierState(raw: string): OrderStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  return CARRIER_STATE_MAP.get(key);
}

/** Whether reaching `status` triggers an SMS. DELIVERED only when NOTIFY_ON_DELIVERED is set. */
export function isSmsEligible(status: OrderStatus, notifyOnDelivered: boolean): boolean {
  switch (status) {
    case OrderStatus.SHIPPED:
    case OrderStatus.OUT_FOR_DELIVERY:
      return true;
    case OrderStatus.DELIVERED:
      return notifyOnDelivered;
    case OrderStatus.CONFIRMED:
      return false;
  }
}

/** `ORD-` followed by 6-12 ASCII alphanumerics, whole string (architecture s5). */
export const ORDER_ID_PATTERN = /^ORD-[A-Za-z0-9]{6,12}$/;

export function isOrderId(value: unknown): value is string {
  return typeof value === 'string' && ORDER_ID_PATTERN.test(value);
}
