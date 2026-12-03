import { PermanentSmsError, RetryableSmsError } from '../../src/providers/sms/SmsProvider';

describe('SMS error classes', () => {
  it('RetryableSmsError is distinguishable via instanceof', () => {
    const err = new RetryableSmsError('provider timeout');
    expect(err).toBeInstanceOf(RetryableSmsError);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PermanentSmsError);
    expect(err.name).toBe('RetryableSmsError');
    expect(err.message).toBe('provider timeout');
  });

  it('PermanentSmsError is distinguishable via instanceof', () => {
    const err = new PermanentSmsError('invalid destination');
    expect(err).toBeInstanceOf(PermanentSmsError);
    expect(err).not.toBeInstanceOf(RetryableSmsError);
    expect(err.name).toBe('PermanentSmsError');
  });

  it('preserves cause when given and leaves it undefined otherwise', () => {
    const cause = new Error('socket hang up');
    expect(new RetryableSmsError('x', { cause }).cause).toBe(cause);
    expect(new PermanentSmsError('x').cause).toBeUndefined();
  });

  it('has a stack trace naming the class', () => {
    expect(new PermanentSmsError('x').stack).toContain('PermanentSmsError');
  });
});
