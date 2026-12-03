import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Atomic JSON file store (DR-16, NFR-6).
 *
 * Durability: every write goes to `<name>.tmp-<pid>-<n>` in the same directory, is fsynced, then
 * renamed over the target (atomic on the same volume). Writes and loads run through one promise
 * chain, so they never interleave. In-memory state only advances after the rename succeeded.
 *
 * Corrupt-file policy (default `throw`, fail closed): an unreadable, truncated or
 * validator-rejected target file raises StoreCorruptError and the file is left untouched.
 * Silently starting from an empty default would forget opt-outs and re-enable SMS to opted-out
 * numbers or duplicate sends (a compliance failure), so a human must decide. `onCorrupt:
 * 'quarantine'` is available for callers that prefer availability: the file is renamed to
 * `<name>.corrupt-<timestamp>` and the default is used. Because of the atomic rename, a crash
 * mid-write can only leave a stale temp file (ignored and deleted on load), never a torn target.
 *
 * Errors never include file contents, only the file name.
 */

export class StoreCorruptError extends Error {
  constructor(fileName: string) {
    super(
      `Data file "${fileName}" is unreadable or failed validation. It was left untouched; repair or move it aside.`,
    );
    this.name = 'StoreCorruptError';
  }
}

export class StoreWriteError extends Error {
  constructor(fileName: string) {
    super(`Failed to persist data file "${fileName}". Previous state was kept.`);
    this.name = 'StoreWriteError';
  }
}

/** Mutates the draft in place (returns nothing) or returns a replacement value. */
// eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- void lets in-place mutators omit a return
export type Mutator<T> = (draft: T) => T | void;

export interface JsonFileStoreOptions<T> {
  /** Configured DATA_DIR; created if missing. */
  dataDir: string;
  /** Plain file name (no separators, no `..`). */
  fileName: string;
  /** Factory so each store gets a fresh object. */
  defaultValue: () => T;
  /** Throws if the parsed JSON is not a valid T (e.g. `schema.parse`). Returns the value to use. */
  validate?: (raw: unknown) => T;
  onCorrupt?: 'throw' | 'quarantine';
  /** Clock for quarantine names (tests). */
  now?: () => number;
}

const SAFE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertSafeFileName(fileName: string): void {
  if (!SAFE_FILE_NAME.test(fileName) || fileName.includes('..')) {
    throw new Error('Invalid store file name');
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

let tempCounter = 0;

export class JsonFileStore<T> {
  private readonly dataDir: string;
  private readonly fileName: string;
  private readonly filePath: string;
  private readonly defaultValue: () => T;
  private readonly validate: ((raw: unknown) => T) | undefined;
  private readonly onCorrupt: 'throw' | 'quarantine';
  private readonly now: () => number;
  private readonly staleTempPattern: RegExp;
  private state: T | undefined;
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: JsonFileStoreOptions<T>) {
    if (options.dataDir.trim() === '') throw new Error('A data directory is required');
    assertSafeFileName(options.fileName);
    this.dataDir = path.resolve(options.dataDir);
    this.fileName = options.fileName;
    this.filePath = path.join(this.dataDir, options.fileName);
    this.defaultValue = options.defaultValue;
    this.validate = options.validate;
    this.onCorrupt = options.onCorrupt ?? 'throw';
    this.now = options.now ?? Date.now;
    this.staleTempPattern = new RegExp(`^${escapeRegExp(options.fileName)}\\.tmp-\\d+-\\d+$`);
  }

  /** Loads (once) and returns a copy of the current value. */
  load(): Promise<T> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      return this.snapshot();
    });
  }

  /** Synchronous copy of the current state; requires a prior load/update/write. */
  get(): T {
    if (!this.loaded) throw new Error('Store not loaded; await load() first');
    return this.snapshot();
  }

  /**
   * Applies `mutator` to a draft copy (mutate in place or return a replacement) and persists it.
   * Rejects, leaving state unchanged, if the mutator throws or the write fails.
   */
  update(mutator: Mutator<T>): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      const draft = this.snapshot();
      const replacement = mutator(draft);
      await this.persist(replacement === undefined ? draft : replacement);
    });
  }

  /** Replaces the whole value. */
  write(value: T): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      await this.persist(structuredClone(value));
    });
  }

  private enqueue<R>(task: () => Promise<R>): Promise<R> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private snapshot(): T {
    return structuredClone(this.state as T);
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    await fs.mkdir(this.dataDir, { recursive: true });
    await this.removeStaleTempFiles();
    this.state = await this.readTarget();
    this.loaded = true;
  }

  private async readTarget(): Promise<T> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isNotFound(error)) return this.defaultValue();
      throw error;
    }
    try {
      const raw: unknown = JSON.parse(text);
      return this.validate ? this.validate(raw) : (raw as T);
    } catch {
      // Cause deliberately dropped: parser/validator messages can echo file contents.
      return this.handleCorrupt();
    }
  }

  private async handleCorrupt(): Promise<T> {
    if (this.onCorrupt === 'throw') throw new StoreCorruptError(this.fileName);
    await fs.rename(this.filePath, `${this.filePath}.corrupt-${this.now()}`);
    return this.defaultValue();
  }

  private async removeStaleTempFiles(): Promise<void> {
    const entries = await fs.readdir(this.dataDir);
    await Promise.all(
      entries
        .filter((entry) => this.staleTempPattern.test(entry))
        .map((entry) =>
          fs.rm(path.join(this.dataDir, entry), { force: true }).catch(() => undefined),
        ),
    );
  }

  private async persist(next: T): Promise<void> {
    const tempPath = `${this.filePath}.tmp-${process.pid}-${++tempCounter}`;
    try {
      const handle = await fs.open(tempPath, 'w');
      try {
        await handle.writeFile(JSON.stringify(next), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tempPath, this.filePath);
    } catch {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw new StoreWriteError(this.fileName);
    }
    await this.syncDirectory();
    this.state = next;
  }

  /** Best effort: persists the rename itself on POSIX; unsupported on Windows. */
  private async syncDirectory(): Promise<void> {
    try {
      const handle = await fs.open(this.dataDir, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      // Directory fsync is not supported on every platform.
    }
  }
}
