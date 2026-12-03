import { MAX_TRACKING_BASE_URL_LENGTH } from '../../src/config';
import {
  SMS_MAX_LENGTH,
  buildStatusSms,
  buildStopConfirmationSms,
  buildTrackingLink,
  isGsm7,
} from '../../src/domain/messages';
import { OrderStatus } from '../../src/domain/status';

const LONGEST_ORDER_ID = 'ORD-' + 'A1b2C3d4E5f6';
const LONGEST_BASE_URL = 'https://' + 'a'.repeat(MAX_TRACKING_BASE_URL_LENGTH - 'https://'.length);
const SMS_STATUSES = [
  OrderStatus.SHIPPED,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
] as const;

describe('test fixtures', () => {
  it('use the maximum Order ID and base URL lengths', () => {
    expect(LONGEST_ORDER_ID).toHaveLength(16);
    expect(LONGEST_BASE_URL).toHaveLength(60);
  });
});

describe('isGsm7', () => {
  it('accepts basic GSM-7 text, digits, punctuation and newline', () => {
    expect(isGsm7('Order ORD-ABC123 shipped. Track: https://x.io/t?order=1 Reply STOP')).toBe(true);
    expect(isGsm7('line1\nline2 @ $ _ ! " # % & \' ( ) * + , - . / : ; < = > ?')).toBe(true);
    expect(isGsm7('')).toBe(true);
  });

  it.each([
    ['emoji', 'Shipped \u{1F4E6}'],
    ['curly quote', 'it’s here'],
    ['en dash', 'a – b'],
    ['accented non-GSM char', 'cafççć'],
    ['GSM extension char (euro)', 'cost €5'],
    ['GSM extension char (brace)', '{x}'],
    ['GSM extension char (tilde)', 'a~b'],
    ['tab', 'a\tb'],
  ])('rejects %s', (_label, text) => {
    expect(isGsm7(text)).toBe(false);
  });
});

describe('buildTrackingLink', () => {
  it('builds base?order=<id>', () => {
    expect(buildTrackingLink('https://shop.example/track', 'ORD-ABC123')).toBe(
      'https://shop.example/track?order=ORD-ABC123',
    );
  });

  it('contains only the order ID (no other query data)', () => {
    const url = new URL(buildTrackingLink('https://shop.example/track', 'ORD-ABC123'));
    expect([...url.searchParams.keys()]).toEqual(['order']);
    expect(url.searchParams.get('order')).toBe('ORD-ABC123');
    expect(url.hash).toBe('');
  });

  it('rejects base URLs with query or fragment', () => {
    expect(() => buildTrackingLink('https://x.io/t?a=1', 'ORD-ABC123')).toThrow(/base URL/i);
    expect(() => buildTrackingLink('https://x.io/t#f', 'ORD-ABC123')).toThrow(/base URL/i);
  });

  it('rejects base URLs longer than the configured maximum', () => {
    expect(() => buildTrackingLink(LONGEST_BASE_URL + 'a', 'ORD-ABC123')).toThrow(/base URL/i);
  });

  it('rejects empty and non-string base URLs', () => {
    expect(() => buildTrackingLink('', 'ORD-ABC123')).toThrow(/base URL/i);
    expect(() => buildTrackingLink(undefined as unknown as string, 'ORD-ABC123')).toThrow(
      /base URL/i,
    );
  });
});

describe('invalid Order IDs', () => {
  const badIds: Array<[string, unknown]> = [
    ['newline injection', 'ORD-ABC123\nFree gift at evil.example'],
    ['trailing newline', 'ORD-ABC123\n'],
    ['space', 'ORD-ABC 123'],
    ['unicode digits', 'ORD-ABC12٣'],
    ['emoji', 'ORD-ABC12\u{1F4E6}'],
    ['too long', 'ORD-' + 'A'.repeat(13)],
    ['too short', 'ORD-ABC12'],
    ['wrong prefix', 'XYZ-ABC123'],
    ['url chars', 'ORD-AB/../12'],
    ['empty', ''],
    ['non-string', 12345],
    ['undefined', undefined],
  ];

  it.each(badIds)('buildTrackingLink rejects %s', (_label, id) => {
    expect(() => buildTrackingLink('https://shop.example/track', id as string)).toThrow(
      /Order ID/,
    );
  });

  it.each(badIds)('buildStatusSms rejects %s', (_label, id) => {
    expect(() =>
      buildStatusSms({
        status: OrderStatus.SHIPPED,
        orderId: id as string,
        trackingBaseUrl: 'https://shop.example/track',
      }),
    ).toThrow(/Order ID/);
  });

  it('does not echo the rejected value in the error message', () => {
    expect(() => buildTrackingLink('https://shop.example/track', 'secret+15551234567')).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining('15551234567'),
      }),
    );
  });
});

describe('buildStatusSms', () => {
  it.each(SMS_STATUSES)('%s: contains order ID, link and STOP hint', (status) => {
    const text = buildStatusSms({
      status,
      orderId: 'ORD-ABC123',
      trackingBaseUrl: 'https://shop.example/track',
    });
    expect(text).toContain('ORD-ABC123');
    expect(text).toContain('https://shop.example/track?order=ORD-ABC123');
    expect(text).toMatch(/STOP/);
  });

  it('uses distinct wording per status', () => {
    const texts = SMS_STATUSES.map((status) =>
      buildStatusSms({
        status,
        orderId: 'ORD-ABC123',
        trackingBaseUrl: 'https://shop.example/track',
      }),
    );
    expect(new Set(texts).size).toBe(3);
    expect(texts[0]).toMatch(/shipped/i);
    expect(texts[1]).toMatch(/out for delivery/i);
    expect(texts[2]).toMatch(/delivered/i);
  });

  it.each(SMS_STATUSES)('%s: max Order ID + longest base URL is <= 160 chars', (status) => {
    const text = buildStatusSms({
      status,
      orderId: LONGEST_ORDER_ID,
      trackingBaseUrl: LONGEST_BASE_URL,
    });
    expect(text.length).toBeLessThanOrEqual(SMS_MAX_LENGTH);
    expect(SMS_MAX_LENGTH).toBe(160);
    expect(text).toContain(`${LONGEST_BASE_URL}?order=${LONGEST_ORDER_ID}`);
  });

  it.each(SMS_STATUSES)('%s: output is GSM-7 only', (status) => {
    const text = buildStatusSms({
      status,
      orderId: LONGEST_ORDER_ID,
      trackingBaseUrl: LONGEST_BASE_URL,
    });
    expect(isGsm7(text)).toBe(true);
  });

  it('the link carries no contact data (only the order param)', () => {
    const text = buildStatusSms({
      status: OrderStatus.SHIPPED,
      orderId: 'ORD-ABC123',
      trackingBaseUrl: 'https://shop.example/track',
    });
    const link = /https?:\/\/\S+/.exec(text)?.[0] ?? '';
    expect(link).toBe('https://shop.example/track?order=ORD-ABC123');
    expect(link).not.toMatch(/phone|email|contact|@|\+\d/i);
  });

  it('throws for CONFIRMED, which never gets an SMS', () => {
    expect(() =>
      buildStatusSms({
        status: OrderStatus.CONFIRMED,
        orderId: 'ORD-ABC123',
        trackingBaseUrl: 'https://shop.example/track',
      }),
    ).toThrow(/no SMS template/i);
  });

  it('throws for an unknown status value', () => {
    expect(() =>
      buildStatusSms({
        status: 'LOST' as unknown as OrderStatus,
        orderId: 'ORD-ABC123',
        trackingBaseUrl: 'https://shop.example/track',
      }),
    ).toThrow(/no SMS template/i);
  });
});

describe('buildStopConfirmationSms', () => {
  it('is short, GSM-7 only and has no link or contact data', () => {
    const text = buildStopConfirmationSms();
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(SMS_MAX_LENGTH);
    expect(isGsm7(text)).toBe(true);
    expect(text).not.toMatch(/https?:|@|\+?\d{5,}|ORD-/i);
    expect(text).toMatch(/unsubscribed|opted out/i);
  });

  it('takes no arguments so it cannot include contact data', () => {
    expect(buildStopConfirmationSms.length).toBe(0);
  });
});
