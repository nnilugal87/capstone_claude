import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  JsonFileStore,
  StoreCorruptError,
  StoreWriteError,
} from '../../src/repositories/JsonFileStore';

interface Doc {
  counter: number;
  items: string[];
}
const emptyDoc = (): Doc => ({ counter: 0, items: [] });
const SECRET = 'SECRET-PHONE-+15551234567';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jsonstore-'));
});

afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

function makeStore(overrides: Partial<ConstructorParameters<typeof JsonFileStore<Doc>>[0]> = {}) {
  return new JsonFileStore<Doc>({
    dataDir: dir,
    fileName: 'doc.json',
    defaultValue: emptyDoc,
    ...overrides,
  });
}

describe('JsonFileStore load', () => {
  it('returns the default when the file is missing, and creates the directory', async () => {
    const nested = path.join(dir, 'a', 'b');
    const store = makeStore({ dataDir: nested });
    expect(await store.load()).toEqual(emptyDoc());
    await expect(fs.stat(nested)).resolves.toBeDefined();
  });

  it('loads persisted data across instances', async () => {
    await makeStore().update((d) => {
      d.counter = 7;
    });
    expect((await makeStore().load()).counter).toBe(7);
  });

  it('get() throws before load', () => {
    expect(() => makeStore().get()).toThrow('not loaded');
  });

  it('ignores and removes stale temp files from a crashed run', async () => {
    await makeStore().update((d) => {
      d.counter = 3;
    });
    const stale = path.join(dir, 'doc.json.tmp-999-1');
    await fs.writeFile(stale, '{"counter": 99, "items": [');
    const unrelated = path.join(dir, 'other.json.tmp-1-1');
    await fs.writeFile(unrelated, 'x');
    const loaded = await makeStore().load();
    expect(loaded.counter).toBe(3);
    await expect(fs.stat(stale)).rejects.toThrow();
    await expect(fs.stat(unrelated)).resolves.toBeDefined();
  });

  it('fails closed on a truncated target and leaves the file untouched', async () => {
    const target = path.join(dir, 'doc.json');
    const truncated = `{"counter": 1, "items": ["${SECRET}`;
    await fs.writeFile(target, truncated);
    const error = await makeStore()
      .load()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StoreCorruptError);
    expect((error as Error).message).toContain('doc.json');
    expect((error as Error).message).not.toContain(SECRET);
    expect(await fs.readFile(target, 'utf8')).toBe(truncated);
  });

  it('quarantine policy renames the corrupt file and starts from default', async () => {
    const target = path.join(dir, 'doc.json');
    await fs.writeFile(target, 'not json');
    const store = makeStore({ onCorrupt: 'quarantine', now: () => 1234 });
    expect(await store.load()).toEqual(emptyDoc());
    await expect(fs.stat(target)).rejects.toThrow();
    expect(await fs.readFile(`${target}.corrupt-1234`, 'utf8')).toBe('not json');
  });

  it('applies the validator on load; rejection is a corrupt-file error without contents', async () => {
    const schema = z.object({ counter: z.number(), items: z.array(z.string()) }).strict();
    await fs.writeFile(path.join(dir, 'doc.json'), JSON.stringify({ counter: SECRET, items: [] }));
    const error = await makeStore({ validate: (raw) => schema.parse(raw) })
      .load()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StoreCorruptError);
    expect((error as Error).message).not.toContain(SECRET);
  });

  it('accepts valid data through the validator', async () => {
    const schema = z.object({ counter: z.number(), items: z.array(z.string()) });
    await fs.writeFile(path.join(dir, 'doc.json'), JSON.stringify({ counter: 2, items: ['a'] }));
    const store = makeStore({ validate: (raw) => schema.parse(raw) });
    expect(await store.load()).toEqual({ counter: 2, items: ['a'] });
  });
});

describe('JsonFileStore path confinement', () => {
  it.each(['../evil.json', 'a/b.json', 'a\\b.json', '..', 'x..y.json', '', 'C:evil.json', '/abs'])(
    'rejects file name %p',
    (fileName) => {
      expect(() => makeStore({ fileName })).toThrow('Invalid store file name');
    },
  );

  it('rejects an empty data dir', () => {
    expect(() => makeStore({ dataDir: '' })).toThrow('data directory');
  });
});

describe('JsonFileStore writes', () => {
  it('serialises concurrent update() calls with no lost updates', async () => {
    const store = makeStore();
    await store.load();
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        store.update((d) => {
          d.counter += 1;
          d.items.push(`i${i}`);
        }),
      ),
    );
    expect(store.get().counter).toBe(50);
    expect(store.get().items).toEqual(Array.from({ length: 50 }, (_, i) => `i${i}`));
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'doc.json'), 'utf8')) as Doc;
    expect(onDisk.counter).toBe(50);
  });

  it('update() before an explicit load() loads lazily', async () => {
    const store = makeStore();
    await store.update((d) => {
      d.counter = 1;
    });
    expect(store.get().counter).toBe(1);
  });

  it('last queued write() wins', async () => {
    const store = makeStore();
    const writes = [1, 2, 3, 4, 5].map((n) => store.write({ counter: n, items: [] }));
    await Promise.all(writes);
    expect(store.get().counter).toBe(5);
    expect((await makeStore().load()).counter).toBe(5);
  });

  it('mutator may return a replacement value', async () => {
    const store = makeStore();
    await store.update(() => ({ counter: 9, items: ['z'] }));
    expect(store.get()).toEqual({ counter: 9, items: ['z'] });
  });

  it('leaves no temp files behind after successful writes', async () => {
    const store = makeStore();
    await Promise.all([
      store.write({ counter: 1, items: [] }),
      store.write({ counter: 2, items: [] }),
    ]);
    expect((await fs.readdir(dir)).sort()).toEqual(['doc.json']);
  });

  it('get() returns a copy so callers cannot mutate internal state', async () => {
    const store = makeStore();
    await store.load();
    store.get().items.push('hack');
    expect(store.get().items).toEqual([]);
  });

  it('failed rename rejects, keeps prior state and disk, cleans temp, and queue continues', async () => {
    const store = makeStore();
    await store.update((d) => {
      d.counter = 1;
    });
    const spy = jest.spyOn(fs, 'rename').mockRejectedValueOnce(new Error(`EPERM ${SECRET}`));
    const failing = store.update((d) => {
      d.counter = 2;
    });
    const following = store.update((d) => {
      d.counter += 10;
    });
    const error = await failing.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StoreWriteError);
    expect((error as Error).message).not.toContain(SECRET);
    await following;
    expect(spy).toHaveBeenCalledTimes(2);
    expect(store.get().counter).toBe(11);
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'doc.json'), 'utf8')) as Doc;
    expect(onDisk.counter).toBe(11);
    expect((await fs.readdir(dir)).sort()).toEqual(['doc.json']);
  });

  it('state unchanged when the only write fails', async () => {
    const store = makeStore();
    await store.load();
    jest.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('boom'));
    await expect(store.write({ counter: 5, items: [] })).rejects.toBeInstanceOf(StoreWriteError);
    expect(store.get()).toEqual(emptyDoc());
    await expect(fs.stat(path.join(dir, 'doc.json'))).rejects.toThrow();
  });

  it('a throwing mutator rejects and leaves state unchanged', async () => {
    const store = makeStore();
    await store.update((d) => {
      d.counter = 1;
    });
    await expect(
      store.update((d) => {
        d.counter = 100;
        throw new Error('mutator failed');
      }),
    ).rejects.toThrow('mutator failed');
    expect(store.get().counter).toBe(1);
  });

  it('write failure from an unwritable location rejects', async () => {
    const blocker = path.join(dir, 'blocker');
    await fs.writeFile(blocker, 'file, not a directory');
    const store = makeStore({ dataDir: path.join(blocker, 'sub') });
    await expect(store.load()).rejects.toThrow();
  });
});
