import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileConsentRepository } from '../../src/repositories/FileConsentRepository';
import { StoreCorruptError } from '../../src/repositories/JsonFileStore';

const PHONE = '+14155552671';
const OTHER = '+442071838750';
const FILE = 'consent.json';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'consent-'));
});

afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('FileConsentRepository', () => {
  it('returns undefined when nothing is recorded', async () => {
    const repo = await createFileConsentRepository({ dataDir: dir });
    expect(await repo.getConsent(PHONE)).toBeUndefined();
  });

  it('records an opt-out with a timestamp, for a phone with no order', async () => {
    const repo = await createFileConsentRepository({
      dataDir: dir,
      now: () => new Date('2026-01-02T03:04:05.000Z'),
    });
    expect(await repo.setOptOut(PHONE)).toBe(true);
    expect(await repo.getConsent(PHONE)).toEqual({
      phoneE164: PHONE,
      optedOut: true,
      optedOutAt: '2026-01-02T03:04:05.000Z',
    });
    expect(await repo.getConsent(OTHER)).toBeUndefined();
  });

  it('returns false on a second opt-out and keeps the original timestamp', async () => {
    let tick = 0;
    const repo = await createFileConsentRepository({
      dataDir: dir,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    });
    expect(await repo.setOptOut(PHONE)).toBe(true);
    const first = await repo.getConsent(PHONE);
    expect(await repo.setOptOut(PHONE)).toBe(false);
    expect(await repo.getConsent(PHONE)).toEqual(first);
  });

  it('yields exactly one true for concurrent opt-outs of the same phone', async () => {
    const repo = await createFileConsentRepository({ dataDir: dir });
    const results = await Promise.all(Array.from({ length: 25 }, () => repo.setOptOut(PHONE)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('returns a copy, not live state', async () => {
    const repo = await createFileConsentRepository({ dataDir: dir });
    await repo.setOptOut(PHONE);
    const copy = (await repo.getConsent(PHONE)) as { optedOut: boolean };
    copy.optedOut = false;
    expect((await repo.getConsent(PHONE))?.optedOut).toBe(true);
  });

  it('does not re-opt-in an opted-out phone (DR-11): setOptIn returns false', async () => {
    const repo = await createFileConsentRepository({ dataDir: dir });
    await repo.setOptOut(PHONE);
    expect(await repo.setOptIn(PHONE)).toBe(false);
    expect((await repo.getConsent(PHONE))?.optedOut).toBe(true);
  });

  it('setOptIn on an unknown phone returns false and records nothing', async () => {
    const repo = await createFileConsentRepository({ dataDir: dir });
    expect(await repo.setOptIn(PHONE)).toBe(false);
    expect(await repo.getConsent(PHONE)).toBeUndefined();
  });

  it('survives re-instantiation over the same directory', async () => {
    const first = await createFileConsentRepository({ dataDir: dir });
    await first.setOptOut(PHONE);
    const second = await createFileConsentRepository({ dataDir: dir });
    expect((await second.getConsent(PHONE))?.optedOut).toBe(true);
    expect(await second.setOptOut(PHONE)).toBe(false);
  });

  it('honours a custom file name', async () => {
    const repo = await createFileConsentRepository({ dataDir: dir, fileName: 'x.json' });
    await repo.setOptOut(PHONE);
    await expect(fs.access(path.join(dir, 'x.json'))).resolves.toBeUndefined();
  });

  describe('invalid keys', () => {
    const bad = ['4155552671', '+0123', 'abc', '', '(415) 555-2671', '+1415555267112345678'];
    it.each(bad)('rejects non-E.164 key %j on every method without echoing it', async (key) => {
      const repo = await createFileConsentRepository({ dataDir: dir });
      const calls: Array<(k: string) => Promise<unknown>> = [
        (k) => repo.getConsent(k),
        (k) => repo.setOptOut(k),
        (k) => repo.setOptIn(k),
      ];
      for (const call of calls) {
        const error = await call(key).catch((e: unknown) => e as Error);
        expect(error).toBeInstanceOf(Error);
        if (key.length > 3) expect((error as Error).message).not.toContain(key);
      }
    });

    it('rejects non-string keys', async () => {
      const repo = await createFileConsentRepository({ dataDir: dir });
      await expect(repo.setOptOut(undefined as unknown as string)).rejects.toThrow(/E\.164/);
    });

    it('masks the number in the message', async () => {
      const repo = await createFileConsentRepository({ dataDir: dir });
      const error = await repo.setOptOut('4155552671').catch((e: unknown) => e as Error);
      expect((error as Error).message).toContain('***2671');
      expect((error as Error).message).not.toContain('4155552671');
    });
  });

  describe('corrupt data (fail closed)', () => {
    it.each(['{not json', '[]', '{"+14155552671":{"optedOut":"yes"}}', '{"bad":{}}'])(
      'refuses to start on %j and leaves the file untouched',
      async (content) => {
        await fs.writeFile(path.join(dir, FILE), content);
        await expect(createFileConsentRepository({ dataDir: dir })).rejects.toBeInstanceOf(
          StoreCorruptError,
        );
        expect(await fs.readFile(path.join(dir, FILE), 'utf8')).toBe(content);
      },
    );

    it('error messages never contain a stored phone number', async () => {
      await fs.writeFile(path.join(dir, FILE), `{"${PHONE}":{"optedOut":"yes"}}`);
      const error = await createFileConsentRepository({ dataDir: dir }).catch((e: unknown) => e);
      expect((error as Error).message).not.toContain(PHONE);
      expect((error as Error).message).not.toContain('4155552671');
    });
  });
});
