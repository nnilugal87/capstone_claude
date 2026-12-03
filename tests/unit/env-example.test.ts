import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENV_KEYS, SECRET_ENV_KEYS } from '../../src/config';

/** Architecture s9 configuration keys come from config.ts so the two cannot drift (T-04, T-05). */
const REQUIRED_KEYS: readonly string[] = ENV_KEYS;
const SECRET_KEYS: readonly string[] = SECRET_ENV_KEYS;

function parseEnvExample(): { values: Map<string, string>; lines: string[] } {
  const lines = readFileSync(join(__dirname, '..', '..', '.env.example'), 'utf8').split(/\r?\n/);
  const values = new Map<string, string>();
  for (const line of lines) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      values.set(match[1], match[2]);
    }
  }
  return { values, lines };
}

describe('.env.example', () => {
  const { values, lines } = parseEnvExample();

  it('lists every architecture s9 variable', () => {
    expect(REQUIRED_KEYS.filter((key) => !values.has(key))).toEqual([]);
  });

  it('has no undocumented extra variables', () => {
    expect([...values.keys()].filter((key) => !REQUIRED_KEYS.includes(key))).toEqual([]);
  });

  it('documents each variable with a comment (a comment may cover adjacent variables)', () => {
    lines.forEach((line, i) => {
      if (/^[A-Z][A-Z0-9_]*=/.test(line)) {
        let j = i - 1;
        while (j >= 0 && /^[A-Z][A-Z0-9_]*=/.test(lines[j] ?? '')) {
          j -= 1;
        }
        expect(lines[j]?.startsWith('# ')).toBe(true);
      }
    });
  });

  it('leaves secrets empty', () => {
    for (const key of SECRET_KEYS) {
      expect(values.get(key)).toBe('');
    }
  });

  it('uses the architecture v2 defaults', () => {
    expect(values.get('TRUST_PROXY')).toBe('false');
    expect(values.get('NOTIFY_ON_DELIVERED')).toBe('false');
    expect(values.get('WEBHOOK_MAX_SKEW_SECONDS')).toBe('300');
    expect(values.get('RATE_LIMIT_ORDER_GLOBAL_MAX')).toBe('20');
    expect(values.get('RATE_LIMIT_WINDOW_MINUTES')).toBe('15');
  });

  it('contains nothing that looks like a real secret', () => {
    const suspicious = /(sk_live|sk_test|AKIA[0-9A-Z]{16}|[A-Za-z0-9+/_-]{32,}|\+\d{10,})/;
    for (const [key, value] of values) {
      expect({ key, flagged: suspicious.test(value) }).toEqual({ key, flagged: false });
    }
  });
});
