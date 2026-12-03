import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ConfigError } from '../../src/config';
import { createLogger } from '../../src/logger';
import { createFileNotificationLedger } from '../../src/repositories/FileNotificationLedger';
import { OrderStatus } from '../../src/domain/status';
import { createServer, gracefulShutdown, SERVICE_NAME } from '../../src/server';

const SECRET_A = 'sms-secret-value-AAAA';
const SECRET_B = 'carrier-secret-value-BBBB';
const HOUR_MS = 3_600_000;

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'server-test-'));
  dirs.push(d);
  return d;
}

function capture() {
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (c: string) => void lines.push(c) },
  });
  return { lines, logger };
}

const env = (dataDir: string) => ({
  SMS_PROVIDER: 'mock',
  SMS_WEBHOOK_SECRET: SECRET_A,
  CARRIER_WEBHOOK_SECRET: SECRET_B,
  DATA_DIR: dataDir,
});

function snapshot(dataDir: string): string {
  return readdirSync(dataDir)
    .sort()
    .map((f) => `${f}:${readFileSync(join(dataDir, f), 'utf8')}`)
    .join('\n');
}

describe('createServer', () => {
  it('keeps exporting SERVICE_NAME', () => {
    expect(SERVICE_NAME).toBe('guest-order-tracking');
  });

  it('rejects invalid config with variable names only', async () => {
    const err = await createServer({
      env: { SMS_PROVIDER: 'mock', CARRIER_WEBHOOK_SECRET: SECRET_B, PORT: 'not-a-port' },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    const message = (err as Error).message;
    expect(message).toContain('SMS_WEBHOOK_SECRET');
    expect(message).toContain('PORT');
    expect(message).not.toContain(SECRET_B);
    expect(message).not.toContain('not-a-port');
  });

  it('runs reconcileStaleClaims once, resends nothing and leaves the ledger unchanged', async () => {
    const dataDir = tempDir();
    const ledger = await createFileNotificationLedger({
      dataDir,
      now: () => new Date(Date.now() - HOUR_MS),
    });
    await ledger.claim('ORD-STALE001', OrderStatus.CONFIRMED);
    const before = snapshot(dataDir);
    const { lines, logger } = capture();
    await createServer({ env: env(dataDir), logger });
    const warnings = lines.filter((l) => l.includes('stale CLAIMED ledger entry left as-is'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ORD-STALE001');
    expect(snapshot(dataDir)).toBe(before);
  });

  it('start(0) serves GET /track over real HTTP and shuts down cleanly', async () => {
    const { logger } = capture();
    const server = await createServer({ env: env(tempDir()), logger });
    const http = await server.start(0);
    const { port } = http.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/track`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    await server.shutdown(http);
    expect(http.listening).toBe(false);
  });
});

describe('gracefulShutdown', () => {
  function fakeServer(calls: string[]) {
    return {
      close: (cb: (err?: Error) => void) => {
        calls.push('close');
        cb();
      },
      closeIdleConnections: () => void calls.push('closeIdle'),
    };
  }

  it('stops accepting connections, then flushes the dispatcher', async () => {
    const calls: string[] = [];
    const dispatcher = {
      flush: jest.fn(async () => void calls.push('flush')),
      pending: () => 0,
      enqueue: jest.fn(),
    };
    const { logger, lines } = capture();
    await gracefulShutdown({ server: fakeServer(calls), dispatcher, logger, timeoutMs: 1000 });
    expect(calls.indexOf('close')).toBeLessThan(calls.indexOf('flush'));
    expect(dispatcher.flush).toHaveBeenCalledTimes(1);
    expect(lines.some((l) => l.includes('shutdown complete'))).toBe(true);
  });

  it('gives up waiting for a flush that never settles', async () => {
    const dispatcher = {
      flush: () => new Promise<void>(() => undefined),
      pending: () => 2,
      enqueue: jest.fn(),
    };
    const { logger, lines } = capture();
    await gracefulShutdown({ server: fakeServer([]), dispatcher, logger, timeoutMs: 20 });
    expect(lines.some((l) => l.includes('flush timed out'))).toBe(true);
  });

  it('works without a dispatcher', async () => {
    const { logger } = capture();
    await expect(
      gracefulShutdown({ server: fakeServer([]), logger, timeoutMs: 20 }),
    ).resolves.toBeUndefined();
  });
});
