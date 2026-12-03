import { createInMemoryOrderRepository } from '../../src/repositories/InMemoryOrderRepository';

const ID = 'ORD-TEST0001';

function make() {
  return createInMemoryOrderRepository([
    {
      id: ID,
      phoneE164: '+14155550100',
      emailLower: 'a@example.com',
      status: 'CONFIRMED',
      eta: '2026-12-10',
      lat: 10,
      lon: 20,
      smsOptIn: true,
      optInAt: '2026-12-01T00:00:00.000Z',
    },
  ]);
}

describe('updateStatus tracking update (T-29)', () => {
  it('applies eta and coordinates atomically with a successful transition', async () => {
    const repo = make();
    const tracking = { eta: '2026-12-12T10:00:00.000Z', lat: 37.5, lon: -122.25 };
    expect(await repo.updateStatus(ID, 'CONFIRMED', 'SHIPPED', tracking)).toBe(true);
    expect(await repo.findById(ID)).toMatchObject({ status: 'SHIPPED', ...tracking });
  });

  it('applies only the provided fields and allows a null eta', async () => {
    const repo = make();
    await repo.updateStatus(ID, 'CONFIRMED', 'SHIPPED', { eta: null });
    expect(await repo.findById(ID)).toMatchObject({ eta: null, lat: 10, lon: 20 });
  });

  it('leaves eta and coordinates untouched when the CAS fails', async () => {
    const repo = make();
    const tracking = { eta: '2027-01-01', lat: 1, lon: 2 };
    expect(await repo.updateStatus(ID, 'SHIPPED', 'DELIVERED', tracking)).toBe(false);
    expect(await repo.findById(ID)).toMatchObject({
      status: 'CONFIRMED',
      eta: '2026-12-10',
      lat: 10,
      lon: 20,
    });
  });

  it('is unchanged without a tracking argument (backward compatible)', async () => {
    const repo = make();
    await repo.updateStatus(ID, 'CONFIRMED', 'SHIPPED');
    expect(await repo.findById(ID)).toMatchObject({ eta: '2026-12-10', lat: 10, lon: 20 });
  });

  it('does not alias the caller tracking object', async () => {
    const repo = make();
    const tracking = { eta: '2026-12-12', lat: 1, lon: 2 };
    await repo.updateStatus(ID, 'CONFIRMED', 'SHIPPED', tracking);
    tracking.lat = 99;
    expect((await repo.findById(ID))?.lat).toBe(1);
  });

  it.each([
    ['lat without lon', { lat: 1 }],
    ['lon without lat', { lon: 1 }],
    ['lat out of range', { lat: 91, lon: 0 }],
    ['lon out of range', { lat: 0, lon: 181 }],
    ['NaN lat', { lat: Number.NaN, lon: 0 }],
    ['unparseable eta', { eta: 'not-a-date' }],
    ['empty eta', { eta: '' }],
  ])('rejects invalid tracking (%s) without changing the order', async (_name, tracking) => {
    const repo = make();
    await expect(repo.updateStatus(ID, 'CONFIRMED', 'SHIPPED', tracking)).rejects.toThrow(
      /Invalid tracking/,
    );
    expect(await repo.findById(ID)).toMatchObject({ status: 'CONFIRMED', lat: 10, lon: 20 });
  });
});
