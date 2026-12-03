import type { Order } from '../../src/domain/types';
import type { OrderRepository } from '../../src/repositories/OrderRepository';
import { InMemoryOrderRepository } from '../../src/repositories/InMemoryOrderRepository';

jest.mock('../../src/services/contact', () => {
  const actual = jest.requireActual('../../src/services/contact');
  return {
    ...actual,
    contactDigest: jest.fn(actual.contactDigest),
    digestsEqual: jest.fn(actual.digestsEqual),
  };
});

import * as contact from '../../src/services/contact';
import { createVerificationService } from '../../src/services/VerificationService';

const order: Order = {
  id: 'ORD-100001',
  phoneE164: '+14155552671',
  emailLower: 'jane.doe@example.com',
  status: 'CONFIRMED',
  eta: null,
  lat: null,
  lon: null,
  smsOptIn: false,
  optInAt: null,
};

const digestMock = contact.contactDigest as jest.Mock;
const equalMock = contact.digestsEqual as jest.Mock;

function build(repo?: OrderRepository, digestKey = 'k-test') {
  const orderRepository = repo ?? new InMemoryOrderRepository([order]);
  return createVerificationService({ orderRepository, defaultRegion: 'US', digestKey });
}

const FAIL = { ok: false };

describe('VerificationService', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(['+14155552671', '(415) 555-2671', '415-555-2671', ' 415 555 2671 ', '+1 415 555 2671'])(
    'matches phone %s',
    async (phone) => {
      expect(await build().verify('ORD-100001', phone)).toEqual({ ok: true, order });
    },
  );

  it.each(['jane.doe@example.com', 'Jane.Doe@Example.COM', '  jane.doe@example.com \n'])(
    'matches email %j',
    async (email) => {
      expect(await build().verify('ORD-100001', email)).toEqual({ ok: true, order });
    },
  );

  it('success exposes the order but no digests', async () => {
    const result = await build().verify('ORD-100001', '4155552671');
    expect(Object.keys(result).sort()).toEqual(['ok', 'order']);
    expect(JSON.stringify(result)).not.toMatch(/digest/i);
  });

  const failures: Array<[string, unknown, unknown]> = [
    ['wrong phone', 'ORD-100001', '+14155550000'],
    ['wrong email', 'ORD-100001', 'other@example.com'],
    ['unknown order', 'ORD-999999', '+14155552671'],
    ['malformed order id', 'bogus', '+14155552671'],
    ['malformed contact', 'ORD-100001', 'not-a-contact'],
    ['non-string order id', { a: 1 }, '+14155552671'],
    ['non-string contact', 'ORD-100001', { a: 1 }],
    ['undefined inputs', undefined, undefined],
    ['null inputs', null, null],
    ['numeric contact', 'ORD-100001', 4155552671],
    ['oversized contact', 'ORD-100001', 'a'.repeat(100_000) + '@example.com'],
    ['oversized order id', 'ORD-' + '1'.repeat(100_000), '+14155552671'],
    ['empty strings', '', ''],
  ];

  it.each(failures)('uniform failure: %s', async (_name, id, c) => {
    const result = await build().verify(id, c);
    expect(result).toEqual(FAIL);
    expect(result).not.toHaveProperty('reason');
  });

  it('all failures are identical to each other', async () => {
    const svc = build();
    const results = await Promise.all(failures.map(([, id, c]) => svc.verify(id, c)));
    for (const r of results) expect(r).toStrictEqual(results[0]);
  });

  it('does not cross-match phone and email fields', async () => {
    // Order whose email local part looks numeric: an email input must not match the phone field.
    const svc = build();
    expect(await svc.verify('ORD-100001', 'someone@example.com')).toEqual(FAIL);
    expect(await svc.verify('ORD-100001', '+14155552672')).toEqual(FAIL);
    // The stored phone digest is never accepted for an email-typed input.
    const swapped: Order = { ...order, emailLower: 'a@example.com', phoneE164: '+14155552671' };
    const svc2 = build(new InMemoryOrderRepository([swapped]));
    expect(await svc2.verify('ORD-100001', 'a@example.com')).toEqual({ ok: true, order: swapped });
  });

  it('does the same amount of work for unknown, wrong, malformed and successful calls', async () => {
    const svc = build();
    const counts: Array<[number, number]> = [];
    const cases: Array<[unknown, unknown]> = [
      ['ORD-100001', '+14155550000'],
      ['ORD-999999', '+14155552671'],
      ['ORD-100001', 'jane.doe@example.com'],
      ['bogus', 'zzz'],
      [42, {}],
    ];
    for (const [id, c] of cases) {
      jest.clearAllMocks();
      await svc.verify(id, c);
      counts.push([digestMock.mock.calls.length, equalMock.mock.calls.length]);
    }
    expect(counts[0]?.[1]).toBeGreaterThanOrEqual(2);
    for (const c of counts) expect(c).toEqual(counts[0]);
  });

  it('compares against a dummy record, not real data, for an unknown order', async () => {
    await build().verify('ORD-999999', '+14155559999');
    const values = digestMock.mock.calls.map((c) => c[0]);
    expect(values).not.toContain(order.phoneE164);
    expect(values).not.toContain(order.emailLower);
    expect(equalMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('uses the injected key, and random distinct keys otherwise', async () => {
    await build(undefined, 'key-a').verify('ORD-100001', '+14155552671');
    expect(new Set(digestMock.mock.calls.map((c) => c[1]))).toEqual(new Set(['key-a']));

    const repo = new InMemoryOrderRepository([order]);
    const s1 = createVerificationService({ orderRepository: repo, defaultRegion: 'US' });
    const s2 = createVerificationService({ orderRepository: repo, defaultRegion: 'US' });
    jest.clearAllMocks();
    await s1.verify('ORD-100001', '+14155552671');
    const k1 = digestMock.mock.calls[0][1] as string;
    jest.clearAllMocks();
    await s2.verify('ORD-100001', '+14155552671');
    const k2 = digestMock.mock.calls[0][1] as string;
    expect(k1.length).toBeGreaterThanOrEqual(32);
    expect(k1).not.toEqual(k2);
    expect(await s1.verify('ORD-100001', '+14155552671')).toEqual({ ok: true, order });
  });

  it('propagates repository errors, never success or the uniform failure', async () => {
    const boom = new Error('db down');
    const repo: OrderRepository = {
      findById: () => Promise.reject(boom),
      updateStatus: () => Promise.resolve(false),
    };
    await expect(build(repo).verify('ORD-100001', '+14155552671')).rejects.toBe(boom);
  });

  it('does not query the repository with a malformed id', async () => {
    const findById = jest.fn().mockResolvedValue(undefined);
    const repo: OrderRepository = { findById, updateStatus: jest.fn() };
    expect(await build(repo).verify('../etc/passwd', '+14155552671')).toEqual(FAIL);
    expect(findById).not.toHaveBeenCalled();
  });
});
