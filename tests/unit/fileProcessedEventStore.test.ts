import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFileProcessedEventStore,
  DEFAULT_RETENTION_MS,
  MIN_RETENTION_MS,
} from '../../src/repositories/FileProcessedEventStore';
import { StoreCorruptError } from '../../src/repositories/JsonFileStore';

const FILE = 'processed-events.json';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'events-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('FileProcessedEventStore markProcessed', () => {
  it('first call true, duplicate false, hasProcessed reflects it', async () => {
    const store = await createFileProcessedEventStore({ dataDir: dir });
    expect(await store.hasProcessed('evt-1')).toBe(false);
    expect(await store.markProcessed('evt-1')).toBe(true);
    expect(await store.markProcessed('evt-1')).toBe(false);
    expect(await store.hasProcessed('evt-1')).toBe(true);
    expect(await store.markProcessed('evt-2')).toBe(true);
  });

  it('hasProcessed does not record the id', async () => {
    const store = await createFileProcessedEventStore({ dataDir: dir });
    await store.hasProcessed('evt-1');
    expect(await store.markProcessed('evt-1')).toBe(true);
  });

  it('50 concurrent duplicates yield exactly one true', async () => {
    const store = await createFileProcessedEventStore({ dataDir: dir });
    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.markProcessed('evt-dup')),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('persists across re-instantiation', async () => {
    const first = await createFileProcessedEventStore({ dataDir: dir });
    expect(await first.markProcessed('evt-1')).toBe(true);
    const second = await createFileProcessedEventStore({ dataDir: dir });
    expect(await second.hasProcessed('evt-1')).toBe(true);
    expect(await second.markProcessed('evt-1')).toBe(false);
  });

  it('rejects invalid ids with a fixed message that does not echo the input', async () => {
    const store = await createFileProcessedEventStore({ dataDir: dir });
    const hostile = ['', 'a b', 'evt/../x', '<script>alert(1)</script>', 'x'.repeat(129), 'é'];
    for (const id of hostile) {
      const mark = store.markProcessed(id);
      await expect(mark).rejects.toThrow('Invalid event id');
      await mark.catch((error: Error) => {
        expect(error.message).not.toContain(id === '' ? '\u0000' : id);
      });
      await expect(store.hasProcessed(id)).rejects.toThrow('Invalid event id');
    }
    await expect(store.markProcessed(42 as unknown as string)).rejects.toThrow('Invalid event id');
    await expect(fs.access(path.join(dir, FILE))).rejects.toThrow();
  });

  it('accepts the safe charset up to 128 chars', async () => {
    const store = await createFileProcessedEventStore({ dataDir: dir });
    expect(await store.markProcessed('Aa0._:-')).toBe(true);
    expect(await store.markProcessed('x'.repeat(128))).toBe(true);
  });
});

describe('FileProcessedEventStore retention', () => {
  it('default retention is far larger than the 300s webhook skew window', () => {
    expect(DEFAULT_RETENTION_MS).toBe(7 * DAY);
    expect(DEFAULT_RETENTION_MS).toBeGreaterThanOrEqual(100 * 300 * 1000);
    expect(MIN_RETENTION_MS).toBeGreaterThanOrEqual(HOUR);
  });

  it('prunes only entries older than retention and keeps recent ones', async () => {
    let nowMs = Date.parse('2026-01-01T00:00:00Z');
    const store = await createFileProcessedEventStore({
      dataDir: dir,
      retentionMs: 2 * DAY,
      now: () => new Date(nowMs),
    });
    await store.markProcessed('old');
    nowMs += 1 * DAY;
    await store.markProcessed('mid');
    nowMs += 1.5 * DAY; // old is 2.5d, mid is 1.5d
    expect(await store.markProcessed('new')).toBe(true);

    const doc = JSON.parse(await fs.readFile(path.join(dir, FILE), 'utf8')) as Record<
      string,
      string
    >;
    expect(Object.keys(doc).sort()).toEqual(['mid', 'new']);
    expect(await store.hasProcessed('mid')).toBe(true);
    expect(await store.markProcessed('mid')).toBe(false);
  });

  it('never forgets an event inside the skew window even with a tiny cap', async () => {
    const nowMs = Date.parse('2026-01-01T00:00:00Z');
    const store = await createFileProcessedEventStore({
      dataDir: dir,
      maxEntries: 2,
      now: () => new Date(nowMs),
    });
    for (const id of ['a', 'b', 'c', 'd']) await store.markProcessed(id);
    for (const id of ['a', 'b', 'c', 'd']) expect(await store.markProcessed(id)).toBe(false);
  });

  it('cap evicts the oldest entries only once they exceed the minimum retention', async () => {
    let nowMs = Date.parse('2026-01-01T00:00:00Z');
    const store = await createFileProcessedEventStore({
      dataDir: dir,
      maxEntries: 2,
      now: () => new Date(nowMs),
    });
    await store.markProcessed('a');
    nowMs += 2 * HOUR;
    await store.markProcessed('b');
    await store.markProcessed('c');
    expect(await store.hasProcessed('a')).toBe(false);
    expect(await store.hasProcessed('b')).toBe(true);
    expect(await store.hasProcessed('c')).toBe(true);
  });

  it('rejects retention below the minimum and invalid caps', async () => {
    await expect(
      createFileProcessedEventStore({ dataDir: dir, retentionMs: MIN_RETENTION_MS - 1 }),
    ).rejects.toThrow('Invalid retention');
    await expect(createFileProcessedEventStore({ dataDir: dir, maxEntries: 0 })).rejects.toThrow(
      'Invalid maxEntries',
    );
  });
});

describe('FileProcessedEventStore corrupt file', () => {
  it('fails closed naming only the file and leaves it untouched', async () => {
    const secret = 'SECRET-PAYLOAD';
    await fs.writeFile(path.join(dir, FILE), `{"evt-1": "${secret}`, 'utf8');
    const failure = createFileProcessedEventStore({ dataDir: dir });
    await expect(failure).rejects.toBeInstanceOf(StoreCorruptError);
    await failure.catch((error: Error) => {
      expect(error.message).toContain(FILE);
      expect(error.message).not.toContain(secret);
    });
    expect(await fs.readFile(path.join(dir, FILE), 'utf8')).toContain(secret);
  });

  it('fails closed on schema-invalid content', async () => {
    await fs.writeFile(path.join(dir, FILE), JSON.stringify({ 'bad id!': 'x' }), 'utf8');
    await expect(createFileProcessedEventStore({ dataDir: dir })).rejects.toBeInstanceOf(
      StoreCorruptError,
    );
  });

  it('supports a custom file name', async () => {
    const store = await createFileProcessedEventStore({ dataDir: dir, fileName: 'x.json' });
    await store.markProcessed('evt-1');
    await expect(fs.access(path.join(dir, 'x.json'))).resolves.toBeUndefined();
  });
});
