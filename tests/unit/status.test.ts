import {
  ORDER_ID_PATTERN,
  OrderStatus,
  STATUS_ORDER,
  isForward,
  isOrderId,
  isOrderStatus,
  isSmsEligible,
  mapCarrierState,
} from '../../src/domain/status';

describe('STATUS_ORDER', () => {
  it('lists the four statuses in lifecycle order', () => {
    expect(STATUS_ORDER).toEqual(['CONFIRMED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  });
});

describe('isForward', () => {
  it.each(
    STATUS_ORDER.flatMap((from, i) =>
      STATUS_ORDER.map((to, j) => ({ from, to, expected: j > i })),
    ),
  )('isForward($from, $to) is $expected', ({ from, to, expected }) => {
    expect(isForward(from, to)).toBe(expected);
  });

  it('treats skipping steps as forward', () => {
    expect(isForward(OrderStatus.CONFIRMED, OrderStatus.DELIVERED)).toBe(true);
  });
});

describe('isOrderStatus', () => {
  it('accepts exact enum values only', () => {
    expect(isOrderStatus('SHIPPED')).toBe(true);
    expect(isOrderStatus('shipped')).toBe(false);
    expect(isOrderStatus('')).toBe(false);
    expect(isOrderStatus(undefined)).toBe(false);
    expect(isOrderStatus(3)).toBe(false);
  });
});

describe('mapCarrierState', () => {
  it.each([
    ['CONFIRMED', 'CONFIRMED'],
    ['LABEL_CREATED', 'CONFIRMED'],
    ['PRE_TRANSIT', 'CONFIRMED'],
    ['SHIPPED', 'SHIPPED'],
    ['IN_TRANSIT', 'SHIPPED'],
    ['PICKED_UP', 'SHIPPED'],
    ['OUT_FOR_DELIVERY', 'OUT_FOR_DELIVERY'],
    ['DELIVERED', 'DELIVERED'],
  ])('maps %s to %s', (raw, expected) => {
    expect(mapCarrierState(raw)).toBe(expected);
  });

  it.each([
    ['out_for_delivery', 'OUT_FOR_DELIVERY'],
    ['  Delivered  ', 'DELIVERED'],
    ['In Transit', 'SHIPPED'],
    ['in-transit', 'SHIPPED'],
    ['Out For Delivery', 'OUT_FOR_DELIVERY'],
  ])('normalises odd case/spacing %j to %s', (raw, expected) => {
    expect(mapCarrierState(raw)).toBe(expected);
  });

  it.each(['', '   ', 'EXCEPTION', 'RETURNED', 'DELIVERED_TO_NEIGHBOUR', 'xyz', '__proto__'])(
    'returns undefined for unknown state %j',
    (raw) => {
      expect(mapCarrierState(raw)).toBeUndefined();
    },
  );

  it('returns undefined for non-string input', () => {
    expect(mapCarrierState(undefined as unknown as string)).toBeUndefined();
    expect(mapCarrierState(null as unknown as string)).toBeUndefined();
  });
});

describe('isSmsEligible', () => {
  it('always notifies for SHIPPED and OUT_FOR_DELIVERY', () => {
    expect(isSmsEligible('SHIPPED', false)).toBe(true);
    expect(isSmsEligible('OUT_FOR_DELIVERY', false)).toBe(true);
    expect(isSmsEligible('SHIPPED', true)).toBe(true);
    expect(isSmsEligible('OUT_FOR_DELIVERY', true)).toBe(true);
  });

  it('never notifies for CONFIRMED', () => {
    expect(isSmsEligible('CONFIRMED', false)).toBe(false);
    expect(isSmsEligible('CONFIRMED', true)).toBe(false);
  });

  it('notifies for DELIVERED only when configured', () => {
    expect(isSmsEligible('DELIVERED', false)).toBe(false);
    expect(isSmsEligible('DELIVERED', true)).toBe(true);
  });
});

describe('order ID format', () => {
  it.each(['ORD-ABC123', 'ORD-abcdef', 'ORD-123456789012', 'ORD-A1b2C3d4'])('accepts %s', (id) => {
    expect(isOrderId(id)).toBe(true);
    expect(ORDER_ID_PATTERN.test(id)).toBe(true);
  });

  it.each([
    'ORD-12345',
    'ORD-1234567890123',
    'ord-ABC123',
    'ORD-ABC 123',
    'ORD-ABC_123',
    'ORD-ABC12\n',
    'XORD-ABC123',
    'ORD-ABC123 ',
    'ORD-',
    '',
    'ORD-ÄBC123',
  ])('rejects %j', (id) => {
    expect(isOrderId(id)).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(isOrderId(undefined)).toBe(false);
    expect(isOrderId(123456)).toBe(false);
    expect(isOrderId(null)).toBe(false);
  });
});
