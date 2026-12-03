import { MockCarrierFeed } from '../../src/providers/carrier/MockCarrierFeed';
import {
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  signWebhook,
} from '../../src/providers/webhookSignature';

const SECRET = 'carrier-test-secret';
const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);

const feed = new MockCarrierFeed({ webhookSecret: SECRET, maxSkewSeconds: 300, nowMs: () => NOW });

function signed(payload: unknown, opts: { secret?: string; ts?: string } = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const ts = opts.ts ?? TS;
  return {
    headers: {
      [WEBHOOK_TIMESTAMP_HEADER]: ts,
      [WEBHOOK_SIGNATURE_HEADER]: signWebhook(opts.secret ?? SECRET, ts, body),
    } as Record<string, string | string[] | undefined>,
    rawBody: body,
  };
}

const base = { eventId: 'evt-1:a.b', orderId: 'ORD-ABC123', status: 'in transit' };

describe('MockCarrierFeed.verifyAndParse', () => {
  it('maps a valid event and stamps receipt time', () => {
    expect(feed.verifyAndParse(signed(base))).toEqual({
      eventId: 'evt-1:a.b',
      orderId: 'ORD-ABC123',
      status: 'SHIPPED',
      at: new Date(NOW).toISOString(),
    });
  });

  it('includes eta and coordinates when supplied', () => {
    const e = feed.verifyAndParse(
      signed({
        ...base,
        status: 'OUT_FOR_DELIVERY',
        eta: '2026-12-04T10:00:00Z',
        lat: 51.5,
        lon: -0.12,
      }),
    );
    expect(e).toMatchObject({
      status: 'OUT_FOR_DELIVERY',
      eta: '2026-12-04T10:00:00Z',
      lat: 51.5,
      lon: -0.12,
    });
  });

  it('rejects unknown carrier states', () => {
    expect(feed.verifyAndParse(signed({ ...base, status: 'EXPLODED' }))).toBeNull();
  });

  it('rejects malformed payloads', () => {
    const bad: unknown[] = [
      'not json',
      '[]',
      { ...base, extra: true },
      { ...base, eventId: undefined },
      { ...base, eventId: 'has space' },
      { ...base, eventId: 'x'.repeat(129) },
      { ...base, orderId: 'ORD-1' },
      { ...base, orderId: 42 },
      { ...base, status: 7 },
      { ...base, eta: 'tomorrow' },
      { ...base, lat: 10 },
      { ...base, lon: 10 },
      { ...base, lat: 91, lon: 0 },
      { ...base, lat: 0, lon: 181 },
      { ...base, lat: '1', lon: 2 },
    ];
    for (const p of bad) expect(feed.verifyAndParse(signed(p))).toBeNull();
  });

  it('rejects stale and future timestamps (replay)', () => {
    expect(feed.verifyAndParse(signed(base, { ts: String(NOW / 1000 - 400) }))).toBeNull();
    expect(feed.verifyAndParse(signed(base, { ts: String(NOW / 1000 + 400) }))).toBeNull();
  });

  it('rejects tampered body, wrong secret and missing or duplicated headers', () => {
    const r = signed(base);
    expect(
      feed.verifyAndParse({ ...r, rawBody: r.rawBody.replace('ABC123', 'ABC124') }),
    ).toBeNull();
    expect(feed.verifyAndParse(signed(base, { secret: 'sms-test-secret' }))).toBeNull();
    expect(feed.verifyAndParse({ headers: {}, rawBody: r.rawBody })).toBeNull();
    const sig = r.headers[WEBHOOK_SIGNATURE_HEADER] as string;
    expect(
      feed.verifyAndParse({
        ...r,
        headers: { ...r.headers, [WEBHOOK_SIGNATURE_HEADER]: [sig, sig] },
      }),
    ).toBeNull();
  });

  it('uses the real clock by default', () => {
    const real = new MockCarrierFeed({ webhookSecret: SECRET, maxSkewSeconds: 300 });
    const ts = String(Math.floor(Date.now() / 1000));
    expect(real.verifyAndParse(signed(base, { ts }))).not.toBeNull();
  });
});
