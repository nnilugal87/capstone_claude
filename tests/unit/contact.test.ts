import {
  classifyContact,
  contactDigest,
  digestsEqual,
  maskPhone,
  normaliseEmail,
  normalisePhone,
} from '../../src/services/contact';

const KEY = 'test-digest-key';
const weird: unknown[] = [
  undefined,
  null,
  42,
  {},
  [],
  () => 1,
  Symbol('x'),
  '',
  '   ',
  'x'.repeat(10_000),
  '+'.repeat(10_000),
  '😀😀😀@😀.com',
  '\u0000‮',
  {
    toString: () => {
      throw new Error('boom');
    },
  },
];

describe('normalisePhone', () => {
  it.each([
    '(415) 555-2671',
    '415-555-2671',
    '415.555.2671',
    '+1 415 555 2671',
    '+14155552671',
    '  1 (415) 555-2671 ',
  ])('normalises %s to the same E.164', (raw) => {
    expect(normalisePhone(raw, 'US')).toBe('+14155552671');
  });

  it('applies the default region', () => {
    expect(normalisePhone('020 7946 0958', 'GB')).toBe('+442079460958');
    expect(normalisePhone('020 7946 0958', 'US')).toBeNull();
  });

  it('ignores the default region when a country code is given', () => {
    expect(normalisePhone('+44 20 7946 0958', 'US')).toBe('+442079460958');
  });

  it.each(['12345', '+1 415', 'abcdefg', 'not a phone', 'a@b.com', '+999999999999999999'])(
    'rejects invalid input %s',
    (raw) => {
      expect(normalisePhone(raw, 'US')).toBeNull();
    },
  );

  it('rejects too-long input and bad regions without throwing', () => {
    expect(normalisePhone('4'.repeat(40), 'US')).toBeNull();
    expect(normalisePhone('4155552671', 'ZZ')).toBeNull();
    expect(normalisePhone('4155552671', undefined as unknown as string)).toBeNull();
  });
});

describe('normaliseEmail', () => {
  it('trims and lowercases', () => {
    expect(normaliseEmail('  Jane.Doe@Example.COM ')).toBe('jane.doe@example.com');
  });

  it('is case-insensitive for equality', () => {
    expect(normaliseEmail('A@B.com')).toBe(normaliseEmail('a@b.COM'));
  });

  it.each(['', 'plain', 'a@@b.com', 'a@b@c.com', '@b.com', 'a@', 'a b@c.com', 'a@b .com', 'a@b'])(
    'rejects %j',
    (raw) => {
      expect(normaliseEmail(raw)).toBeNull();
    },
  );

  it('rejects overlong input', () => {
    expect(normaliseEmail(`${'a'.repeat(250)}@example.com`)).toBeNull();
  });

  it('rejects non-strings', () => {
    expect(normaliseEmail(undefined)).toBeNull();
    expect(normaliseEmail(5)).toBeNull();
  });
});

describe('classifyContact', () => {
  it('classifies phone', () => {
    expect(classifyContact('(415) 555-2671', 'US')).toEqual({
      type: 'phone',
      value: '+14155552671',
    });
  });

  it('classifies email', () => {
    expect(classifyContact(' Jane@Example.com ', 'US')).toEqual({
      type: 'email',
      value: 'jane@example.com',
    });
  });

  it('returns null for neither, without distinguishing failure', () => {
    expect(classifyContact('garbage', 'US')).toBeNull();
    expect(classifyContact('12', 'US')).toBeNull();
    expect(classifyContact(undefined, 'US')).toBeNull();
  });
});

describe('contactDigest and digestsEqual', () => {
  it('produces equal-length digests for short and long inputs', () => {
    const short = contactDigest('a', KEY);
    const long = contactDigest('b'.repeat(10_000), KEY);
    expect(short).toHaveLength(32);
    expect(long).toHaveLength(32);
  });

  it('is deterministic and input/key dependent', () => {
    expect(digestsEqual(contactDigest('x', KEY), contactDigest('x', KEY))).toBe(true);
    expect(digestsEqual(contactDigest('x', KEY), contactDigest('y', KEY))).toBe(false);
    expect(digestsEqual(contactDigest('x', KEY), contactDigest('x', 'other-key'))).toBe(false);
  });

  it('digestsEqual does not throw on length mismatch', () => {
    expect(digestsEqual(Buffer.alloc(32), Buffer.alloc(5))).toBe(false);
    expect(digestsEqual(Buffer.alloc(0), Buffer.alloc(32))).toBe(false);
  });

  it('digestsEqual returns false for non-buffers', () => {
    expect(digestsEqual(undefined as unknown as Buffer, Buffer.alloc(32))).toBe(false);
    expect(digestsEqual('a' as unknown as Buffer, 'a' as unknown as Buffer)).toBe(false);
  });

  it('contactDigest rejects an empty key (no silent unkeyed hash)', () => {
    expect(() => contactDigest('x', '')).toThrow('digest key');
  });

  it('contactDigest tolerates non-string values', () => {
    expect(contactDigest(undefined as unknown as string, KEY)).toHaveLength(32);
  });
});

describe('maskPhone', () => {
  it('keeps only the last four digits', () => {
    expect(maskPhone('+14155552671')).toBe('***2671');
  });

  it('is safe for non-phone input', () => {
    expect(maskPhone('abc')).toBe('***');
    expect(maskPhone('')).toBe('***');
    expect(maskPhone(undefined)).toBe('***');
    expect(maskPhone({})).toBe('***');
    expect(maskPhone('a@b.com')).toBe('***');
  });

  it('never reveals more than four digits', () => {
    for (const raw of ['+14155552671', '12345', '+442079460958', '1234']) {
      const masked = maskPhone(raw);
      expect(masked.replace(/\D/g, '').length).toBeLessThanOrEqual(4);
    }
    expect(maskPhone('123')).toBe('***');
  });
});

describe('robustness: no function throws on weird input', () => {
  it.each(weird.map((w, i) => [i, w]))('input #%s', (_i, input) => {
    expect(() => normalisePhone(input, 'US')).not.toThrow();
    expect(() => normaliseEmail(input)).not.toThrow();
    expect(() => classifyContact(input, 'US')).not.toThrow();
    expect(() => maskPhone(input)).not.toThrow();
    expect(typeof maskPhone(input)).toBe('string');
  });

  it('handles unicode and 10k strings with null results', () => {
    expect(normalisePhone('x'.repeat(10_000), 'US')).toBeNull();
    expect(normaliseEmail('x'.repeat(10_000))).toBeNull();
    expect(classifyContact('😀'.repeat(5000), 'US')).toBeNull();
  });
});
