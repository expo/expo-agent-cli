import { isProcessAlive } from '../processLiveness';

afterEach(() => {
  vi.restoreAllMocks();
});

describe(isProcessAlive, () => {
  it.each([
    ['an answer', null, true],
    ['ESRCH', 'ESRCH', false],
    // A process this user may not signal (a dev server started under sudo) is there.
    ['EPERM', 'EPERM', true],
    ['an error with no code, rather than throwing out of a report', undefined, false],
  ])(`should read %s from signal 0`, (_name, code, alive) => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      if (code === null) return true;
      throw Object.assign(new Error(`kill ${code}`), code ? { code } : {});
    });

    expect(isProcessAlive(4242)).toBe(alive);
    expect(kill).toHaveBeenCalledWith(4242, 0);
  });
});
