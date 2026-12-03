import { FIXED_NOW, advanceTime, withFakeTimers } from '../helpers/fake-timers';

describe('fake-timer helper', () => {
  withFakeTimers();

  it('pins the clock to the fixed time', () => {
    expect(Date.now()).toBe(FIXED_NOW.getTime());
  });

  it('advances time and fires pending timers', async () => {
    const callback = jest.fn();
    setTimeout(callback, 1000);

    await advanceTime(999);
    expect(callback).not.toHaveBeenCalled();

    await advanceTime(1);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBe(FIXED_NOW.getTime() + 1000);
  });
});
