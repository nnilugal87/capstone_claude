/** Fake-timer helpers for deterministic time-based tests (retries, rate limits, SLAs). */

export const FIXED_NOW = new Date('2026-01-01T00:00:00.000Z');

/** Install Jest modern fake timers pinned to a fixed clock. Pair with `useRealTimers`. */
export function useFakeTimers(now: Date = FIXED_NOW): void {
  jest.useFakeTimers({ now });
}

export function useRealTimers(): void {
  jest.useRealTimers();
}

/** Advance the fake clock and flush pending timers and promise callbacks. */
export async function advanceTime(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
}

/** Register beforeEach/afterEach hooks that install and remove fake timers for a suite. */
export function withFakeTimers(now: Date = FIXED_NOW): void {
  beforeEach(() => useFakeTimers(now));
  afterEach(() => useRealTimers());
}
