import { SERVICE_NAME } from '../../src/server';

describe('scaffold smoke test', () => {
  it('loads the entrypoint module', () => {
    expect(SERVICE_NAME).toBe('guest-order-tracking');
  });
});
