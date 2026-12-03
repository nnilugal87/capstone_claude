import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileNotificationLedger } from '../../src/repositories/FileNotificationLedger';
import { StoreCorruptError } from '../../src/repositories/JsonFileStore';
import { LedgerState } from '../../src/domain/types';
import { OrderStatus } from '../../src/domain/status';

const ORDER = 'ORD-100001';
const FILE = 'notification-ledger.json';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ledger-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('FileNotificationLedger claim', () => {
  it('first claim wins, second returns false', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    expect(await ledger.claim(ORDER, OrderStatus.SHIPPED)).toBe(true);
    expect(await ledger.claim(ORDER, OrderStatus.SHIPPED)).toBe(false);
  });

  it('50 concurrent claims yield exactly one winner', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    const results = await Promise.all(
      Array.from({ length: 50 }, () => ledger.claim(ORDER, OrderStatus.SHIPPED)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('50 concurrent claims across separate-call interleaving with marks still one winner', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    const results = await Promise.all([
      ...Array.from({ length: 25 }, () => ledger.claim(ORDER, OrderStatus.SHIPPED)),
      ledger.claim(ORDER, OrderStatus.SHIPPED).then(async (won) => {
        if (won) await ledger.mark(ORDER, OrderStatus.SHIPPED, LedgerState.SENT);
        return won;
      }),
      ...Array.from({ length: 24 }, () => ledger.claim(ORDER, OrderStatus.SHIPPED)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('different statuses and different orders are independently claimable', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    expect(await ledger.claim(ORDER, OrderStatus.SHIPPED)).toBe(true);
    expect(await ledger.claim(ORDER, OrderStatus.OUT_FOR_DELIVERY)).toBe(true);
    expect(await ledger.claim('ORD-100002', OrderStatus.SHIPPED)).toBe(true);
  });

  it('returns false regardless of the existing state', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    for (const state of [LedgerState.SENT, LedgerState.FAILED, LedgerState.SKIPPED]) {
      const id = `ORD-${state.padEnd(6, 'X')}`;
      await ledger.claim(id, OrderStatus.SHIPPED);
      await ledger.mark(id, OrderStatus.SHIPPED, state);
      expect(await ledger.claim(id, OrderStatus.SHIPPED)).toBe(false);
    }
  });

  it('persists across re-instantiation over the same directory', async () => {
    const first = await createFileNotificationLedger({ dataDir: dir });
    expect(await first.claim(ORDER, OrderStatus.SHIPPED)).toBe(true);
    const second = await createFileNotificationLedger({ dataDir: dir });
    expect(await second.claim(ORDER, OrderStatus.SHIPPED)).toBe(false);
    expect(await second.claim(ORDER, OrderStatus.DELIVERED)).toBe(true);
  });

  it('honours a custom file name', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir, fileName: 'other.json' });
    await ledger.claim(ORDER, OrderStatus.SHIPPED);
    expect(await fs.readdir(dir)).toContain('other.json');
  });

  it('stores only ids, statuses, states and timestamps', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    await ledger.claim(ORDER, OrderStatus.SHIPPED);
    const text = await fs.readFile(path.join(dir, FILE), 'utf8');
    expect(text).not.toMatch(/\+\d{7}/);
    expect(Object.keys(JSON.parse(text) as object)).toHaveLength(1);
  });
});

describe('FileNotificationLedger mark', () => {
  it.each([LedgerState.SENT, LedgerState.FAILED, LedgerState.SKIPPED])(
    'moves CLAIMED to %s with the injected timestamp',
    async (state) => {
      let t = Date.UTC(2026, 0, 1);
      const ledger = await createFileNotificationLedger({
        dataDir: dir,
        now: () => new Date((t += 1000)),
      });
      await ledger.claim(ORDER, OrderStatus.SHIPPED);
      await ledger.mark(ORDER, OrderStatus.SHIPPED, state);
      const reloaded = await createFileNotificationLedger({ dataDir: dir });
      expect(await reloaded.listStaleClaimed(0)).toEqual([]);
      const doc = JSON.parse(await fs.readFile(path.join(dir, FILE), 'utf8')) as Record<
        string,
        { state: string; updatedAt: string }
      >;
      const record = Object.values(doc)[0];
      expect(record?.state).toBe(state);
      expect(record?.updatedAt).toBe(new Date(Date.UTC(2026, 0, 1) + 2000).toISOString());
    },
  );

  it('is idempotent for the same state and keeps the timestamp', async () => {
    let t = Date.UTC(2026, 0, 1);
    const ledger = await createFileNotificationLedger({
      dataDir: dir,
      now: () => new Date((t += 1000)),
    });
    await ledger.claim(ORDER, OrderStatus.SHIPPED);
    await ledger.mark(ORDER, OrderStatus.SHIPPED, LedgerState.SENT);
    const before = await fs.readFile(path.join(dir, FILE), 'utf8');
    await expect(ledger.mark(ORDER, OrderStatus.SHIPPED, LedgerState.SENT)).resolves.toBeUndefined();
    expect(await fs.readFile(path.join(dir, FILE), 'utf8')).toBe(before);
  });

  it('rejects an unknown key', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    await expect(ledger.mark(ORDER, OrderStatus.SHIPPED, LedgerState.SENT)).rejects.toThrow(
      /no claimed entry/i,
    );
  });

  it('rejects marking back to CLAIMED and changing a terminal state', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    await ledger.claim(ORDER, OrderStatus.SHIPPED);
    await expect(ledger.mark(ORDER, OrderStatus.SHIPPED, LedgerState.CLAIMED)).rejects.toThrow(
      /invalid ledger transition/i,
    );
    await ledger.mark(ORDER, OrderStatus.SHIPPED, LedgerState.SENT);
    await expect(ledger.mark(ORDER, OrderStatus.SHIPPED, LedgerState.FAILED)).rejects.toThrow(
      /invalid ledger transition/i,
    );
  });
});

describe('FileNotificationLedger listStaleClaimed', () => {
  it('lists only CLAIMED entries older than the threshold', async () => {
    let t = Date.UTC(2026, 0, 1, 0, 0, 0);
    const ledger = await createFileNotificationLedger({
      dataDir: dir,
      now: () => new Date(t),
    });
    await ledger.claim('ORD-OLD001', OrderStatus.SHIPPED); // t0
    await ledger.claim('ORD-DONE01', OrderStatus.SHIPPED); // t0
    await ledger.mark('ORD-DONE01', OrderStatus.SHIPPED, LedgerState.SENT);
    t += 10 * 60_000;
    await ledger.claim('ORD-NEW001', OrderStatus.SHIPPED); // t0+10m
    t += 60_000;

    const stale = await ledger.listStaleClaimed(5 * 60_000);
    expect(stale).toEqual([
      {
        orderId: 'ORD-OLD001',
        status: OrderStatus.SHIPPED,
        state: LedgerState.CLAIMED,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(await ledger.listStaleClaimed(0)).toHaveLength(2);
  });

  it('never changes state (no auto-retry)', async () => {
    let t = Date.UTC(2026, 0, 1);
    const ledger = await createFileNotificationLedger({ dataDir: dir, now: () => new Date(t) });
    await ledger.claim(ORDER, OrderStatus.SHIPPED);
    t += 3_600_000;
    await ledger.listStaleClaimed(1);
    expect(await ledger.claim(ORDER, OrderStatus.SHIPPED)).toBe(false);
    expect(await ledger.listStaleClaimed(1)).toHaveLength(1);
  });

  it('rejects a negative or non-finite threshold', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    await expect(ledger.listStaleClaimed(-1)).rejects.toThrow(/olderThanMs/);
    await expect(ledger.listStaleClaimed(Number.NaN)).rejects.toThrow(/olderThanMs/);
  });
});

describe('FileNotificationLedger validation and corruption', () => {
  it('rejects invalid order ids and statuses without echoing them', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir });
    const hostile = 'ORD-1; DROP TABLE <script>+14155552671';
    await expect(ledger.claim(hostile, OrderStatus.SHIPPED)).rejects.toThrow(/order id/i);
    await expect(ledger.claim(hostile, OrderStatus.SHIPPED)).rejects.not.toThrow(/DROP|\+1415/);
    await expect(ledger.claim(ORDER, 'HACKED<script>' as never)).rejects.toThrow(/status/i);
    await expect(ledger.claim(ORDER, 'HACKED<script>' as never)).rejects.not.toThrow(/HACKED/);
    await expect(ledger.mark(hostile, OrderStatus.SHIPPED, LedgerState.SENT)).rejects.toThrow(
      /order id/i,
    );
    await expect(ledger.mark(ORDER, 'nope' as never, LedgerState.SENT)).rejects.toThrow(/status/i);
    await expect(ledger.mark(ORDER, OrderStatus.SHIPPED, 'WEIRD' as never)).rejects.toThrow(
      /state/i,
    );
  });

  it('fails closed on a corrupt file and names only the file', async () => {
    await fs.writeFile(path.join(dir, FILE), '{"ORD-SECRET99|SHIPPED": oops');
    const error: unknown = await createFileNotificationLedger({ dataDir: dir }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StoreCorruptError);
    expect((error as Error).message).toContain(FILE);
    expect((error as Error).message).not.toContain('SECRET');
    expect(await fs.readFile(path.join(dir, FILE), 'utf8')).toContain('oops');
  });

  it('fails closed on schema-invalid content', async () => {
    await fs.writeFile(
      path.join(dir, FILE),
      JSON.stringify({ 'ORD-100001|SHIPPED': { state: 'BOGUS', updatedAt: 'x' } }),
    );
    await expect(createFileNotificationLedger({ dataDir: dir })).rejects.toBeInstanceOf(
      StoreCorruptError,
    );
  });
});
