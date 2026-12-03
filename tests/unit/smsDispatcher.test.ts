import { createSmsDispatcher, type SmsDispatcherDeps } from '../../src/services/SmsDispatcher';
import { MockSmsProvider } from '../../src/providers/sms/MockSmsProvider';
import { RetryableSmsError, type SmsProvider } from '../../src/providers/sms/SmsProvider';
import type { ConsentRepository } from '../../src/repositories/ConsentRepository';
import type { NotificationLedger } from '../../src/repositories/NotificationLedger';
import { LedgerState, type Consent } from '../../src/domain/types';
import { OrderStatus } from '../../src/domain/status';
import { createLogger } from '../../src/logger';
import { advanceTime, withFakeTimers } from '../helpers/fake-timers';

const PHONE = '+14155552671';
const ORDER = 'ORD-ABC123';
const BASE_URL = 'https://track.example.com/t';

class FakeLedger implements NotificationLedger {
  readonly states = new Map<string, LedgerState>();
  failClaim = false;
  failMark = false;
  claim(orderId: string, status: OrderStatus): Promise<boolean> {
    if (this.failClaim) return Promise.reject(new Error('claim boom'));
    const key = `${orderId}|${status}`;
    if (this.states.has(key)) return Promise.resolve(false);
    this.states.set(key, LedgerState.CLAIMED);
    return Promise.resolve(true);
  }
  mark(orderId: string, status: OrderStatus, state: LedgerState): Promise<void> {
    if (this.failMark) return Promise.reject(new Error('mark boom'));
    this.states.set(`${orderId}|${status}`, state);
    return Promise.resolve();
  }
  listStaleClaimed(): Promise<never[]> {
    return Promise.resolve([]);
  }
  state(orderId = ORDER, status: OrderStatus = OrderStatus.SHIPPED): LedgerState | undefined {
    return this.states.get(`${orderId}|${status}`);
  }
}

class FakeConsent implements ConsentRepository {
  optedOut = false;
  fail = false;
  getConsent(phone: string): Promise<Consent | undefined> {
    if (this.fail) return Promise.reject(new Error('consent boom'));
    return Promise.resolve({ phoneE164: phone, optedOut: this.optedOut, optedOutAt: null });
  }
  setOptOut(): Promise<boolean> {
    return Promise.resolve(true);
  }
  setOptIn(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

function setup(overrides: Partial<SmsDispatcherDeps> = {}) {
  const provider = new MockSmsProvider({
    webhookSecret: 's',
    maxSkewSeconds: 300,
    defaultRegion: 'US',
  });
  const ledger = new FakeLedger();
  const consent = new FakeConsent();
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: { write: (c: string) => void lines.push(c) },
  });
  const delays: number[] = [];
  const dispatcher = createSmsDispatcher({
    smsProvider: provider,
    consentRepository: consent,
    notificationLedger: ledger,
    logger,
    trackingBaseUrl: BASE_URL,
    baseDelayMs: 200,
    random: () => 0,
    sleep: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
    ...overrides,
  });
  return { provider, ledger, consent, dispatcher, delays, output: () => lines.join('') };
}

const job = (orderId = ORDER, status: OrderStatus = OrderStatus.SHIPPED) => ({
  orderId,
  status,
  toPhoneE164: PHONE,
});

describe('SmsDispatcher (NFR-7, FR-10, FR-11, DR-09, DR-17)', () => {
  it('sends one message and marks SENT on success', async () => {
    const { provider, ledger, dispatcher } = setup();
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(1);
    expect(provider.sentMessages()[0]?.to).toBe(PHONE);
    expect(provider.sentMessages()[0]?.body).toContain(ORDER);
    expect(ledger.state()).toBe(LedgerState.SENT);
    expect(dispatcher.pending()).toBe(0);
  });

  it('sends once for 50 concurrent enqueues of the same (orderId, status)', async () => {
    const { provider, dispatcher } = setup();
    for (let i = 0; i < 50; i += 1) dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(1);
  });

  it('retries retryable errors with exponential backoff and marks SENT', async () => {
    const { provider, ledger, dispatcher, delays } = setup();
    provider.failNext(2, 'retryable');
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(delays).toEqual([200, 400]);
    expect(provider.sentMessages()).toHaveLength(1);
    expect(ledger.state()).toBe(LedgerState.SENT);
  });

  it('adds bounded jitter to the backoff', async () => {
    const { provider, dispatcher, delays } = setup({ random: () => 0.8 });
    provider.failNext(2, 'retryable');
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(delays).toEqual([240, 480]);
  });

  it('clamps a misbehaving random source', async () => {
    const { provider, dispatcher, delays } = setup({ random: () => 50 });
    provider.failNext(1, 'retryable');
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(delays[0]).toBeLessThanOrEqual(250);
  });

  it('marks FAILED after exactly 3 retryable attempts', async () => {
    const { provider, ledger, dispatcher, delays } = setup();
    const send = jest.spyOn(provider, 'send');
    provider.failWhen(() => 'retryable');
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(send).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([200, 400]);
    expect(ledger.state()).toBe(LedgerState.FAILED);
  });

  it('does not retry a permanent error', async () => {
    const { provider, ledger, dispatcher, delays } = setup();
    const send = jest.spyOn(provider, 'send');
    provider.failNext(1, 'permanent');
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
    expect(ledger.state()).toBe(LedgerState.FAILED);
  });

  it('treats an unknown error as permanent (no retry, FAILED)', async () => {
    const send = jest.fn().mockRejectedValue(new Error('socket hang up +14155552671'));
    const provider = { send, verifyAndParseInbound: () => null } as SmsProvider;
    const { ledger, dispatcher, delays, output } = setup({ smsProvider: provider });
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
    expect(ledger.state()).toBe(LedgerState.FAILED);
    expect(output()).not.toContain('socket hang up');
  });

  it('skips with no send when opted out before the first attempt', async () => {
    const { provider, ledger, consent, dispatcher } = setup();
    consent.optedOut = true;
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(0);
    expect(ledger.state()).toBe(LedgerState.SKIPPED);
  });

  it('re-checks consent between attempts and skips when it flips', async () => {
    const { provider, ledger, consent, dispatcher } = setup({
      sleep: () => Promise.resolve(),
    });
    const send = jest.spyOn(provider, 'send');
    provider.failNext(5, 'retryable');
    send.mockImplementationOnce(() => {
      consent.optedOut = true;
      return Promise.reject(new RetryableSmsError('x'));
    });
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(provider.sentMessages()).toHaveLength(0);
    expect(ledger.state()).toBe(LedgerState.SKIPPED);
  });

  it('never exceeds the concurrency bound', async () => {
    let inFlight = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const provider: SmsProvider = {
      send: () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return new Promise((resolve) => {
          releases.push(() => {
            inFlight -= 1;
            resolve({ providerMessageId: 'm' });
          });
        });
      },
      verifyAndParseInbound: () => null,
    };
    const { dispatcher } = setup({ smsProvider: provider, maxConcurrency: 2 });
    for (let i = 0; i < 6; i += 1) dispatcher.enqueue(job(`ORD-ABC12${i}`));
    const done = dispatcher.flush();
    for (let guard = 0; guard < 100 && dispatcher.pending() > 0; guard += 1) {
      await new Promise((r) => setImmediate(r));
      expect(inFlight).toBeLessThanOrEqual(2);
      releases.splice(0).forEach((release) => release());
    }
    await done;
    expect(peak).toBe(2);
  });

  it('enqueue never throws and flush resolves with repository errors', async () => {
    const { provider, ledger, consent, dispatcher } = setup();
    ledger.failClaim = true;
    expect(() => dispatcher.enqueue(job())).not.toThrow();
    await expect(dispatcher.flush()).resolves.toBeUndefined();
    ledger.failClaim = false;

    consent.fail = true;
    dispatcher.enqueue(job('ORD-ABC124'));
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(0);
    expect(ledger.state('ORD-ABC124')).toBe(LedgerState.FAILED);
    consent.fail = false;

    ledger.failMark = true;
    dispatcher.enqueue(job('ORD-ABC125'));
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(1);
  });

  it('does not resend when marking SENT fails', async () => {
    const { provider, ledger, dispatcher } = setup();
    ledger.failMark = true;
    dispatcher.enqueue(job());
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(1);
  });

  it('flush resolves immediately when idle and waits for in-flight work', async () => {
    const { dispatcher, provider } = setup();
    await expect(dispatcher.flush()).resolves.toBeUndefined();
    dispatcher.enqueue(job());
    expect(dispatcher.pending()).toBe(1);
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(1);
  });

  it('logs never contain the full phone or the message body', async () => {
    const { provider, dispatcher, output } = setup();
    provider.failNext(1, 'retryable');
    dispatcher.enqueue(job());
    dispatcher.enqueue(job('ORD-ABC126', OrderStatus.OUT_FOR_DELIVERY));
    await dispatcher.flush();
    const body = provider.sentMessages()[0]?.body ?? '';
    const text = output();
    expect(text).toContain('***2671');
    expect(text).not.toContain('4155552671');
    expect(text).not.toContain(body);
    expect(text).not.toContain('Track:');
  });

  it('drops invalid jobs without throwing and logs them masked', async () => {
    const { provider, ledger, dispatcher, output } = setup();
    const bad: unknown[] = [
      { orderId: 'bad', status: OrderStatus.SHIPPED, toPhoneE164: PHONE },
      { orderId: ORDER, status: 'LOST', toPhoneE164: PHONE },
      { orderId: ORDER, status: OrderStatus.CONFIRMED, toPhoneE164: PHONE },
      { orderId: ORDER, status: OrderStatus.SHIPPED, toPhoneE164: '4155552671' },
      { orderId: ORDER, status: OrderStatus.SHIPPED, toPhoneE164: 42 },
      null,
      undefined,
    ];
    for (const b of bad) expect(() => dispatcher.enqueue(b as never)).not.toThrow();
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(0);
    expect(ledger.states.size).toBe(0);
    expect(output()).not.toContain('4155552671');
  });

  it('does not throw if the logger itself throws on enqueue', () => {
    const logger = {
      warn: () => {
        throw new Error('log boom');
      },
      error: () => {
        throw new Error('log boom');
      },
    };
    const { dispatcher } = setup({ logger: logger as never });
    expect(() => dispatcher.enqueue(null as never)).not.toThrow();
  });

  it('falls back to defaults for invalid options', async () => {
    const { provider, dispatcher } = setup({
      maxConcurrency: 0,
      maxAttempts: Number.NaN,
      baseDelayMs: -1,
      random: undefined,
    });
    provider.failNext(1, 'retryable');
    dispatcher.enqueue(job());
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(1);
  });
});

describe('SmsDispatcher with fake timers and the default sleep', () => {
  withFakeTimers();

  it('waits the backoff delay in real (fake) time', async () => {
    const { provider, dispatcher } = setup({ sleep: undefined });
    provider.failNext(1, 'retryable');
    dispatcher.enqueue(job());
    await advanceTime(0);
    expect(provider.sentMessages()).toHaveLength(0);
    await advanceTime(199);
    expect(provider.sentMessages()).toHaveLength(0);
    await advanceTime(1);
    await dispatcher.flush();
    expect(provider.sentMessages()).toHaveLength(1);
  });
});
