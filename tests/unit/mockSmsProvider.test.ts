import { MockSmsProvider } from '../../src/providers/sms/MockSmsProvider';
import { PermanentSmsError, RetryableSmsError } from '../../src/providers/sms/SmsProvider';
import {
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  signWebhook,
  verifyWebhook,
} from '../../src/providers/webhookSignature';

const SECRET = 'sms-test-secret';
const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);

function makeProvider(): MockSmsProvider {
  return new MockSmsProvider({
    webhookSecret: SECRET,
    maxSkewSeconds: 300,
    defaultRegion: 'US',
    nowMs: () => NOW,
  });
}

function signed(body: string, opts: { secret?: string; ts?: string } = {}) {
  const ts = opts.ts ?? TS;
  return {
    headers: {
      [WEBHOOK_TIMESTAMP_HEADER]: ts,
      [WEBHOOK_SIGNATURE_HEADER]: signWebhook(opts.secret ?? SECRET, ts, body),
    } as Record<string, string | string[] | undefined>,
    rawBody: body,
  };
}

const good = JSON.stringify({ from: '(415) 555-2671', body: 'STOP' });

describe('MockSmsProvider.send', () => {
  it('records messages and returns provider ids', async () => {
    const p = makeProvider();
    const a = await p.send('+14155552671', 'hello');
    const b = await p.send('+14155552672', 'again');
    expect(a.providerMessageId).not.toBe(b.providerMessageId);
    expect(p.sentMessages()).toHaveLength(2);
    expect(p.sentMessages()[0]).toMatchObject({ to: '+14155552671', body: 'hello' });
  });

  it('fails N retryable sends then succeeds', async () => {
    const p = makeProvider();
    p.failNext(2, 'retryable');
    await expect(p.send('+14155552671', 'x')).rejects.toBeInstanceOf(RetryableSmsError);
    await expect(p.send('+14155552671', 'x')).rejects.toBeInstanceOf(RetryableSmsError);
    await expect(p.send('+14155552671', 'x')).resolves.toBeDefined();
    expect(p.sentMessages()).toHaveLength(1);
  });

  it('fails with a permanent error', async () => {
    const p = makeProvider();
    p.failNext(1, 'permanent');
    await expect(p.send('+14155552671', 'x')).rejects.toBeInstanceOf(PermanentSmsError);
    await expect(p.send('+14155552671', 'x')).resolves.toBeDefined();
  });

  it('fails by predicate and can clear it', async () => {
    const p = makeProvider();
    p.failWhen((to) => (to.endsWith('0000') ? 'permanent' : undefined));
    await expect(p.send('+14155550000', 'x')).rejects.toBeInstanceOf(PermanentSmsError);
    await expect(p.send('+14155552671', 'x')).resolves.toBeDefined();
    p.failWhen(undefined);
    await expect(p.send('+14155550000', 'x')).resolves.toBeDefined();
  });

  it('error messages carry no PII', async () => {
    const p = makeProvider();
    p.failNext(1, 'retryable');
    const err = await p.send('+14155552671', 'secret body').catch((e: Error) => e);
    expect((err as Error).message).not.toMatch(/4155552671|secret body/);
  });

  it('never exposes the outbox through console, stdout or the masked view', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation(() => undefined),
    );
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const p = makeProvider();
    await p.send('+14155552671', 'private text');
    p.failNext(1, 'retryable');
    await p.send('+14155552671', 'private text').catch(() => undefined);
    p.verifyAndParseInbound(signed(good));
    expect(p.maskedSentMessages()).toEqual([{ providerMessageId: 'mock-sms-1', to: '***2671' }]);
    expect(JSON.stringify(p.maskedSentMessages())).not.toContain('private text');
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    stdout.mockRestore();
    spies.forEach((s) => s.mockRestore());
  });

  it('clear resets outbox and failures', async () => {
    const p = makeProvider();
    await p.send('+14155552671', 'x');
    p.failNext(5, 'retryable');
    p.clear();
    expect(p.sentMessages()).toHaveLength(0);
    await expect(p.send('+14155552671', 'x')).resolves.toBeDefined();
  });
});

describe('MockSmsProvider.verifyAndParseInbound', () => {
  it('parses an authentic message and normalises the number', () => {
    expect(makeProvider().verifyAndParseInbound(signed(good))).toEqual({
      fromE164: '+14155552671',
      body: 'STOP',
    });
  });

  it('accepts Buffer bodies', () => {
    const r = signed(good);
    expect(
      makeProvider().verifyAndParseInbound({ ...r, rawBody: Buffer.from(good) }),
    ).not.toBeNull();
  });

  it('rejects stale and future timestamps (replay)', () => {
    const p = makeProvider();
    expect(p.verifyAndParseInbound(signed(good, { ts: String(NOW / 1000 - 301) }))).toBeNull();
    expect(p.verifyAndParseInbound(signed(good, { ts: String(NOW / 1000 + 301) }))).toBeNull();
    expect(p.verifyAndParseInbound(signed(good, { ts: String(NOW / 1000 - 299) }))).not.toBeNull();
  });

  it('rejects tampered body, wrong secret, missing and malformed headers', () => {
    const p = makeProvider();
    const r = signed(good);
    expect(p.verifyAndParseInbound({ ...r, rawBody: good.replace('STOP', 'GO') })).toBeNull();
    expect(p.verifyAndParseInbound(signed(good, { secret: 'other' }))).toBeNull();
    expect(p.verifyAndParseInbound({ headers: {}, rawBody: good })).toBeNull();
    expect(
      p.verifyAndParseInbound({
        ...r,
        headers: { ...r.headers, [WEBHOOK_SIGNATURE_HEADER]: 'abcd' },
      }),
    ).toBeNull();
    expect(
      p.verifyAndParseInbound({
        ...r,
        headers: { ...r.headers, [WEBHOOK_TIMESTAMP_HEADER]: 'abc' },
      }),
    ).toBeNull();
  });

  it('rejects malformed payloads even when correctly signed', () => {
    const p = makeProvider();
    const bodies = [
      'not json',
      '[]',
      'null',
      JSON.stringify({ from: '+14155552671' }),
      JSON.stringify({ from: '+14155552671', body: 'x', extra: 1 }),
      JSON.stringify({ from: 12345, body: 'x' }),
      JSON.stringify({ from: '+14155552671', body: 5 }),
      JSON.stringify({ from: 'garbage', body: 'x' }),
      JSON.stringify({ from: '+14155552671', body: 'x'.repeat(1601) }),
    ];
    for (const b of bodies) expect(p.verifyAndParseInbound(signed(b))).toBeNull();
  });
});

describe('verifyWebhook headers', () => {
  const opts = { secret: SECRET, maxSkewSeconds: 300, nowMs: () => NOW };

  it('rejects duplicated headers (array or differing case)', () => {
    const r = signed(good);
    const sig = r.headers[WEBHOOK_SIGNATURE_HEADER] as string;
    expect(
      verifyWebhook(
        { ...r, headers: { ...r.headers, [WEBHOOK_SIGNATURE_HEADER]: [sig, sig] } },
        opts,
      ),
    ).toBe(false);
    expect(
      verifyWebhook({ ...r, headers: { ...r.headers, 'X-Webhook-Signature': sig } }, opts),
    ).toBe(false);
  });

  it('accepts a single-element array and mixed-case header names', () => {
    const r = signed(good);
    const sig = r.headers[WEBHOOK_SIGNATURE_HEADER] as string;
    expect(
      verifyWebhook(
        { rawBody: good, headers: { 'X-Webhook-Timestamp': [TS], 'X-WEBHOOK-SIGNATURE': sig } },
        opts,
      ),
    ).toBe(true);
  });

  it('never throws on weird input and rejects an empty secret', () => {
    const r = signed(good);
    expect(verifyWebhook({ headers: null, rawBody: good } as never, opts)).toBe(false);
    expect(verifyWebhook({ headers: r.headers, rawBody: undefined } as never, opts)).toBe(false);
    expect(verifyWebhook(r, { ...opts, secret: '' })).toBe(false);
    expect(
      verifyWebhook(
        { ...r, headers: { ...r.headers, [WEBHOOK_SIGNATURE_HEADER]: 'z'.repeat(64) } },
        opts,
      ),
    ).toBe(false);
  });

  it('works with the real clock by default', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = {
      [WEBHOOK_TIMESTAMP_HEADER]: ts,
      [WEBHOOK_SIGNATURE_HEADER]: signWebhook(SECRET, ts, good),
    };
    expect(verifyWebhook({ headers, rawBody: good }, { secret: SECRET, maxSkewSeconds: 300 })).toBe(
      true,
    );
  });
});
