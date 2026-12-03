import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { createLogger } from '../../src/logger';
import { createFileNotificationLedger } from '../../src/repositories/FileNotificationLedger';
import type { NotificationLedger } from '../../src/repositories/NotificationLedger';
import {
  DEFAULT_STALE_CLAIM_THRESHOLD_MS,
  reconcileStaleClaims,
} from '../../src/services/reconcileStaleClaims';
import { LedgerState } from '../../src/domain/types';
import type { LedgerEntry } from '../../src/domain/types';
import { OrderStatus } from '../../src/domain/status';

const MIN = 60_000;
const T0 = new Date('2026-01-01T00:00:00.000Z');

function capture(): {
  lines: () => Record<string, unknown>[];
  logger: ReturnType<typeof createLogger>;
} {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  return {
    logger: createLogger({ level: 'debug', destination }),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

function entry(orderId: string, status: OrderStatus, ageMs: number, now: Date): LedgerEntry {
  return {
    orderId,
    status,
    state: LedgerState.CLAIMED,
    updatedAt: new Date(now.getTime() - ageMs).toISOString(),
  };
}

function fakeLedger(entries: readonly LedgerEntry[]) {
  const claim = jest.fn<Promise<boolean>, [string, OrderStatus]>();
  const mark = jest.fn<Promise<void>, [string, OrderStatus, LedgerState]>();
  const listStaleClaimed = jest.fn<Promise<readonly LedgerEntry[]>, [number]>(async () => entries);
  const ledger: NotificationLedger = { claim, mark, listStaleClaimed };
  return { ledger, claim, mark, listStaleClaimed };
}

describe('reconcileStaleClaims with a fake ledger', () => {
  it('logs one warn per stale entry plus one summary, and never sends or mutates', async () => {
    const now = new Date(T0);
    const { ledger, claim, mark, listStaleClaimed } = fakeLedger([
      entry('ORD-100001', OrderStatus.SHIPPED, 20 * MIN, now),
      entry('ORD-100002', OrderStatus.OUT_FOR_DELIVERY, 30 * MIN, now),
    ]);
    const send = jest.fn();
    const { logger, lines } = capture();

    const result = await reconcileStaleClaims({
      notificationLedger: ledger,
      logger,
      now: () => now,
    });

    expect(result).toEqual({ staleCount: 2 });
    expect(listStaleClaimed).toHaveBeenCalledTimes(1);
    expect(listStaleClaimed).toHaveBeenCalledWith(DEFAULT_STALE_CLAIM_THRESHOLD_MS);
    expect(claim).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    const out = lines();
    expect(out).toHaveLength(3);
    expect(out.every((l) => l.level === 40)).toBe(true);
    expect(out[0]).toMatchObject({ orderId: 'ORD-100001', status: 'SHIPPED', ageMs: 20 * MIN });
    expect(out[1]).toMatchObject({
      orderId: 'ORD-100002',
      status: 'OUT_FOR_DELIVERY',
      ageMs: 30 * MIN,
    });
    expect(out[2]).toMatchObject({ staleCount: 2 });
    const keys = new Set([
      'level',
      'time',
      'pid',
      'hostname',
      'msg',
      'orderId',
      'status',
      'ageMs',
      'staleCount',
    ]);
    for (const l of out) for (const k of Object.keys(l)) expect(keys.has(k)).toBe(true);
  });

  it('logs nothing and returns 0 when there are no stale entries', async () => {
    const { ledger } = fakeLedger([]);
    const { logger, lines } = capture();
    expect(await reconcileStaleClaims({ notificationLedger: ledger, logger })).toEqual({
      staleCount: 0,
    });
    expect(lines()).toHaveLength(0);
  });

  it('passes a custom threshold through', async () => {
    const { ledger, listStaleClaimed } = fakeLedger([]);
    const { logger } = capture();
    await reconcileStaleClaims({ notificationLedger: ledger, logger, olderThanMs: 5 * MIN });
    expect(listStaleClaimed).toHaveBeenCalledWith(5 * MIN);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    'falls back to the default threshold for invalid olderThanMs %s',
    async (bad) => {
      const { ledger, listStaleClaimed } = fakeLedger([]);
      const { logger, lines } = capture();
      const result = await reconcileStaleClaims({
        notificationLedger: ledger,
        logger,
        olderThanMs: bad,
      });
      expect(result).toEqual({ staleCount: 0 });
      expect(listStaleClaimed).toHaveBeenCalledTimes(1);
      expect(listStaleClaimed).toHaveBeenCalledWith(DEFAULT_STALE_CLAIM_THRESHOLD_MS);
      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toMatchObject({ level: 40 });
    },
  );

  it('does not throw or log the error message when the ledger fails', async () => {
    const { ledger, listStaleClaimed } = fakeLedger([]);
    const err = Object.assign(new Error('secret +14155550123 failure'), { code: 'EIO' });
    listStaleClaimed.mockRejectedValueOnce(err);
    const { logger, lines } = capture();

    const result = await reconcileStaleClaims({ notificationLedger: ledger, logger });

    expect(result).toEqual({ staleCount: 0 });
    const raw = JSON.stringify(lines());
    expect(raw).not.toContain('secret');
    expect(raw).not.toContain('4155550123');
    expect(raw).toContain('EIO');
  });

  it('does not throw when the ledger throws synchronously', async () => {
    const { ledger, listStaleClaimed } = fakeLedger([]);
    listStaleClaimed.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    const { logger } = capture();
    await expect(reconcileStaleClaims({ notificationLedger: ledger, logger })).resolves.toEqual({
      staleCount: 0,
    });
  });
});

describe('reconcileStaleClaims with the file ledger', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reconcile-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reports only old CLAIMED entries, ignores fresh and terminal ones, and never mutates', async () => {
    let clock = new Date(T0);
    const ledger = await createFileNotificationLedger({ dataDir: dir, now: () => clock });
    await ledger.claim('ORD-100001', OrderStatus.SHIPPED); // stays CLAIMED, old
    await ledger.claim('ORD-100002', OrderStatus.SHIPPED);
    await ledger.mark('ORD-100002', OrderStatus.SHIPPED, LedgerState.SENT);
    await ledger.claim('ORD-100003', OrderStatus.SHIPPED);
    await ledger.mark('ORD-100003', OrderStatus.SHIPPED, LedgerState.FAILED);
    await ledger.claim('ORD-100004', OrderStatus.SHIPPED);
    await ledger.mark('ORD-100004', OrderStatus.SHIPPED, LedgerState.SKIPPED);

    clock = new Date(T0.getTime() + 20 * MIN);
    await ledger.claim('ORD-100005', OrderStatus.SHIPPED); // fresh CLAIMED
    clock = new Date(T0.getTime() + 21 * MIN);

    const file = path.join(dir, 'notification-ledger.json');
    const before = await fs.readFile(file, 'utf8');
    const { logger, lines } = capture();

    const first = await reconcileStaleClaims({
      notificationLedger: ledger,
      logger,
      now: () => clock,
    });
    expect(first).toEqual({ staleCount: 1 });
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toMatchObject({ orderId: 'ORD-100001', status: 'SHIPPED', ageMs: 21 * MIN });

    const second = await reconcileStaleClaims({
      notificationLedger: ledger,
      logger,
      now: () => clock,
    });
    expect(second).toEqual({ staleCount: 1 });
    expect(lines()).toHaveLength(4);

    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect(await ledger.claim('ORD-100001', OrderStatus.SHIPPED)).toBe(false);
  });

  it('does not report CLAIMED entries younger than the threshold', async () => {
    const ledger = await createFileNotificationLedger({ dataDir: dir, now: () => T0 });
    await ledger.claim('ORD-100001', OrderStatus.SHIPPED);
    const { logger, lines } = capture();
    const later = new Date(T0.getTime() + DEFAULT_STALE_CLAIM_THRESHOLD_MS - 1);
    const result = await reconcileStaleClaims({
      notificationLedger: ledger,
      logger,
      now: () => later,
    });
    expect(result).toEqual({ staleCount: 0 });
    expect(lines()).toHaveLength(0);
  });
});
