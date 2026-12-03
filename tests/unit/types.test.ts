import { LedgerState } from '../../src/domain/types';

describe('LedgerState', () => {
  it('defines the ledger lifecycle states', () => {
    expect(Object.values(LedgerState)).toEqual(['CLAIMED', 'SENT', 'FAILED', 'SKIPPED']);
  });
});
