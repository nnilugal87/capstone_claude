import { carrierEventSchema } from '../../src/api/schemas/carrierEvent.schema';
import {
  MAX_INBOUND_BODY_LENGTH,
  inboundSmsSchema,
  parseInboundSms,
} from '../../src/api/schemas/inboundSms.schema';
import {
  TRACK_FAILURE,
  parseTrackRequest,
  trackRequestSchema,
} from '../../src/api/schemas/trackRequest.schema';
import { mapCarrierState } from '../../src/domain/status';

const validTrack = { orderId: 'ORD-ABC123', contact: 'user@example.com' };
const validEvent = { eventId: 'evt-1', orderId: 'ORD-ABC123', status: 'IN_TRANSIT' };

describe('trackRequestSchema / parseTrackRequest', () => {
  it('accepts a valid body and trims contact', () => {
    expect(parseTrackRequest({ orderId: 'ORD-ABC123', contact: '  +14155552671  ' })).toEqual({
      ok: true,
      value: { orderId: 'ORD-ABC123', contact: '+14155552671' },
    });
    expect(trackRequestSchema.safeParse(validTrack).success).toBe(true);
  });

  it('rejects unknown fields', () => {
    expect(parseTrackRequest({ ...validTrack, extra: 1 }).ok).toBe(false);
  });

  it('rejects missing fields', () => {
    expect(parseTrackRequest({ orderId: 'ORD-ABC123' }).ok).toBe(false);
    expect(parseTrackRequest({ contact: 'a@b.co' }).ok).toBe(false);
    expect(parseTrackRequest({}).ok).toBe(false);
  });

  it.each([[null], [[]], [[validTrack]], ['str'], [42], [true], [undefined]])(
    'rejects non-object body %p',
    (body) => {
      expect(parseTrackRequest(body).ok).toBe(false);
    },
  );

  it.each([[123], [null], [{}], [['ORD-ABC123']], [true]])('rejects non-string orderId %p', (v) => {
    expect(parseTrackRequest({ ...validTrack, orderId: v }).ok).toBe(false);
  });

  it.each([[123], [null], [{}], [['a@b.co']], [true]])('rejects non-string contact %p', (v) => {
    expect(parseTrackRequest({ ...validTrack, contact: v }).ok).toBe(false);
  });

  it('enforces orderId format and length', () => {
    for (const id of [
      'ord-ABC123',
      'ORD-ABC12',
      'ORD-ABCDEFGHIJKLM',
      'ORD-ABC 123',
      ' ORD-ABC123',
      'ORD-ABC123\n',
      'ORD-ABC12\u0000',
      'ORD-ÄBC123',
      'ORD-ABC123‮',
      '',
      'ORD-' + 'A'.repeat(100_000),
    ]) {
      expect(parseTrackRequest({ ...validTrack, orderId: id }).ok).toBe(false);
    }
  });

  it('enforces contact length bounds', () => {
    expect(parseTrackRequest({ ...validTrack, contact: 'ab' }).ok).toBe(false);
    expect(parseTrackRequest({ ...validTrack, contact: '   ' }).ok).toBe(false);
    expect(parseTrackRequest({ ...validTrack, contact: 'abc' }).ok).toBe(true);
    expect(parseTrackRequest({ ...validTrack, contact: 'a'.repeat(254) }).ok).toBe(true);
    expect(parseTrackRequest({ ...validTrack, contact: 'a'.repeat(255) }).ok).toBe(false);
    expect(parseTrackRequest({ ...validTrack, contact: 'a'.repeat(1_000_000) }).ok).toBe(false);
  });

  it('rejects control characters in contact', () => {
    for (const c of ['a@b.co\u0000', 'a@b.co\r\nX: y', 'a\u0007@b.co', 'a@b.co‮']) {
      expect(parseTrackRequest({ ...validTrack, contact: c }).ok).toBe(false);
    }
  });

  it('accepts unicode contact text within bounds (format is checked later by verification)', () => {
    expect(parseTrackRequest({ ...validTrack, contact: 'üser@exämple.com' }).ok).toBe(true);
  });

  it('rejects prototype-pollution payloads', () => {
    const bodies = [
      '{"__proto__": {"admin": true}}',
      '{"orderId":"ORD-ABC123","contact":"a@b.co","__proto__":{"x":1}}',
      '{"orderId":"ORD-ABC123","contact":"a@b.co","constructor":{"prototype":{"x":1}}}',
      '{"orderId":"ORD-ABC123","contact":"a@b.co","prototype":{}}',
    ];
    for (const b of bodies) expect(parseTrackRequest(JSON.parse(b)).ok).toBe(false);
    expect(({} as Record<string, unknown>)['admin']).toBeUndefined();
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });

  it('returns one identical failure regardless of which field is wrong', () => {
    const failures = [
      parseTrackRequest(null),
      parseTrackRequest([]),
      parseTrackRequest({}),
      parseTrackRequest({ ...validTrack, orderId: 'nope' }),
      parseTrackRequest({ ...validTrack, contact: 'x' }),
      parseTrackRequest({ ...validTrack, contact: 5 }),
      parseTrackRequest({ ...validTrack, extra: 'SECRET-ECHO' }),
      parseTrackRequest(JSON.parse('{"__proto__":{"a":1}}')),
    ];
    for (const f of failures) {
      expect(f).toEqual({ ok: false });
      expect(f).toBe(TRACK_FAILURE);
      expect(Object.keys(f)).toEqual(['ok']);
    }
  });

  it('failure carries no zod issue text or echoed input', () => {
    const f = parseTrackRequest({ orderId: 'LEAK-ME-orderid', contact: 'LEAK-ME-contact', z: 1 });
    const text = JSON.stringify(f);
    expect(text).toBe('{"ok":false}');
    expect(text).not.toMatch(/LEAK|invalid|expected|issues|unrecognized/i);
  });

  it('never throws on hostile input', () => {
    const hostile = {
      get orderId(): string {
        throw new Error('boom');
      },
      contact: 'a@b.co',
    };
    expect(parseTrackRequest(hostile)).toEqual({ ok: false });
  });
});

describe('carrierEventSchema', () => {
  const parse = (o: unknown): boolean => carrierEventSchema.safeParse(o).success;

  it('accepts minimal and full payloads', () => {
    expect(parse(validEvent)).toBe(true);
    expect(parse({ ...validEvent, eta: '2030-01-02T03:04:05Z', lat: 12.5, lon: -45.25 })).toBe(
      true,
    );
    expect(parse({ ...validEvent, eta: '2030-01-02T03:04:05+05:30' })).toBe(true);
  });

  it('rejects unknown fields and bad shapes', () => {
    expect(parse({ ...validEvent, extra: 1 })).toBe(false);
    for (const b of [null, [], 'x', 1, undefined]) expect(parse(b)).toBe(false);
    expect(
      parse(
        JSON.parse('{"__proto__":{"a":1},"eventId":"e","orderId":"ORD-ABC123","status":"SHIPPED"}'),
      ),
    ).toBe(false);
  });

  it('validates eventId charset and length', () => {
    expect(parse({ ...validEvent, eventId: 'a'.repeat(128) })).toBe(true);
    expect(parse({ ...validEvent, eventId: 'a'.repeat(129) })).toBe(false);
    expect(parse({ ...validEvent, eventId: '' })).toBe(false);
    expect(parse({ ...validEvent, eventId: 'a:b.c_d-e' })).toBe(true);
    expect(parse({ ...validEvent, eventId: 'a b' })).toBe(false);
    expect(parse({ ...validEvent, eventId: 'a\n' })).toBe(false);
    expect(parse({ ...validEvent, eventId: 'é' })).toBe(false);
  });

  it('validates orderId', () => {
    expect(parse({ ...validEvent, orderId: 'ORD-abc' })).toBe(false);
    expect(parse({ ...validEvent, orderId: 5 })).toBe(false);
  });

  it('accepts raw status strings; unknown ones are rejected via mapCarrierState', () => {
    const ok = carrierEventSchema.parse({ ...validEvent, status: 'in transit' });
    expect(mapCarrierState(ok.status)).toBe('SHIPPED');
    const unknown = carrierEventSchema.parse({ ...validEvent, status: 'EXPLODED' });
    expect(mapCarrierState(unknown.status)).toBeUndefined();
    expect(parse({ ...validEvent, status: '' })).toBe(false);
    expect(parse({ ...validEvent, status: 'x'.repeat(65) })).toBe(false);
    expect(parse({ ...validEvent, status: 3 })).toBe(false);
  });

  it('validates eta', () => {
    for (const eta of ['yesterday', '2030-01-02', '2030-13-02T00:00:00Z', 5, null]) {
      expect(parse({ ...validEvent, eta })).toBe(false);
    }
  });

  it('accepts lat/lon boundaries and rejects just outside', () => {
    for (const [lat, lon] of [
      [90, 180],
      [-90, -180],
      [0, 0],
    ]) {
      expect(parse({ ...validEvent, lat, lon })).toBe(true);
    }
    for (const [lat, lon] of [
      [90.000001, 0],
      [-90.000001, 0],
      [0, 180.000001],
      [0, -180.000001],
    ]) {
      expect(parse({ ...validEvent, lat, lon })).toBe(false);
    }
  });

  it('requires lat and lon together', () => {
    expect(parse({ ...validEvent, lat: 10 })).toBe(false);
    expect(parse({ ...validEvent, lon: 10 })).toBe(false);
  });

  it('rejects NaN, Infinity and string coordinates', () => {
    for (const v of [Number.NaN, Infinity, -Infinity, '10', null]) {
      expect(parse({ ...validEvent, lat: v, lon: 1 })).toBe(false);
      expect(parse({ ...validEvent, lat: 1, lon: v })).toBe(false);
    }
  });
});

describe('inboundSmsSchema / parseInboundSms', () => {
  const p = (o: unknown): boolean => inboundSmsSchema.safeParse(o).success;

  it('accepts a valid payload', () => {
    expect(p({ from: '+14155552671', body: 'STOP' })).toBe(true);
  });

  it('rejects unknown fields, missing fields, bad types and non-objects', () => {
    expect(p({ from: '+14155552671', body: 'x', extra: 1 })).toBe(false);
    expect(p({ from: '+14155552671' })).toBe(false);
    expect(p({ body: 'x' })).toBe(false);
    expect(p({ from: 5, body: 'x' })).toBe(false);
    expect(p({ from: '+14155552671', body: null })).toBe(false);
    for (const b of [null, [], 'x', 1]) expect(p(b)).toBe(false);
    expect(p(JSON.parse('{"__proto__":{"a":1},"from":"+14155552671","body":"x"}'))).toBe(false);
  });

  it('caps body at 1600 and from at 32', () => {
    expect(MAX_INBOUND_BODY_LENGTH).toBe(1600);
    expect(p({ from: '+14155552671', body: 'a'.repeat(1600) })).toBe(true);
    expect(p({ from: '+14155552671', body: 'a'.repeat(1601) })).toBe(false);
    expect(p({ from: '', body: 'x' })).toBe(false);
    expect(p({ from: '1'.repeat(33), body: 'x' })).toBe(false);
  });

  it('parseInboundSms normalises from to E.164 using the default region', () => {
    expect(parseInboundSms({ from: '(415) 555-2671', body: 'STOP' }, 'US')).toEqual({
      fromE164: '+14155552671',
      body: 'STOP',
    });
  });

  it('parseInboundSms returns null for bad from, bad shape or bad region', () => {
    expect(parseInboundSms({ from: 'abc', body: 'x' }, 'US')).toBeNull();
    expect(parseInboundSms({ from: '+14155552671', body: 'x', z: 1 }, 'US')).toBeNull();
    expect(parseInboundSms(undefined, 'US')).toBeNull();
    expect(parseInboundSms({ from: '(415) 555-2671', body: 'x' }, 'zz')).toBeNull();
  });
});
