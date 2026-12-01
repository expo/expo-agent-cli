import {
  DEFAULT_DEV_STOP_TIMEOUT_MS,
  DEV_STOP_SIGNALS,
  resolveDevStopOptions,
} from '../resolveStopOptions';

describe(resolveDevStopOptions, () => {
  // Null, not 8081: without a lock this command has not been told which dev server the caller
  // means, and guessing the default port is how one ends up reporting on another project's.
  it(`should look at no port and send SIGTERM by default`, () => {
    expect(resolveDevStopOptions([])).toEqual({
      eas: false,
      release: false,
      port: null,
      signal: 'SIGTERM',
      force: false,
      timeoutMs: DEFAULT_DEV_STOP_TIMEOUT_MS,
      json: false,
      followups: true,
    });
  });

  it(`should read every flag`, () => {
    expect(
      resolveDevStopOptions([
        '--eas',
        '--port',
        '8170',
        '--signal',
        'SIGKILL',
        '--force',
        '--timeout',
        '30s',
        '--json',
        '--no-followups',
      ])
    ).toEqual({
      eas: true,
      release: false,
      port: 8170,
      signal: 'SIGKILL',
      force: true,
      timeoutMs: 30_000,
      json: true,
      followups: false,
    });
    expect(resolveDevStopOptions(['-p', '8082']).port).toBe(8082);
    expect(DEV_STOP_SIGNALS).toEqual(['SIGTERM', 'SIGINT', 'SIGKILL']);
  });

  it.each([
    // A closed list of signals: the caller need not know what a dev server does with a signal.
    [['--signal', 'SIGHUP'], 'SIGTERM'],
    [['--port', '0'], '--port'],
    [['--port', '-1'], '--port'],
    [['--port', '70000'], '--port'],
    [['--port', 'eight-thousand'], '--port'],
    // @ref llp/0010-agent-conventions.rfc.md §Registry rules.
    [['8081'], '--port 8081'],
    [['--timeout', 'soon'], '--timeout'],
  ])(`should refuse %j and name %s`, (argv, named) => {
    expect(() => resolveDevStopOptions(argv)).toThrow(
      expect.objectContaining({ code: 'BAD_ARGS', message: expect.stringContaining(named) })
    );
  });
});
