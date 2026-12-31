// @ref llp/0010-agent-conventions.rfc.md §The `--json` error envelope
//
// The half of this that can be wrong is the *accepting*: a flag missing from the `expo start` list
// turns a correct command into an error. So the accepted table is the long one, transcribed from
// the upstream command's schema.

import { assertKnownDevFlags, EXPO_START_FLAGS } from '../knownFlags';

describe(assertKnownDevFlags, () => {
  // @ref llp/0005-runtime-loop-tools.rfc.md §Where a device reaches the dev server — the tunnel
  // rows are literal, because a row built from `EXPO_START_FLAGS` leaves with its flag.
  it.each([
    ...['--plan', '--json', '--detach', '--wait-ready', '--no-agent-skills', '--no-followups'].map(
      (flag) => [[flag]]
    ),
    ...EXPO_START_FLAGS.map((flag) => [[flag]]),
    [['--port=8082']],
    [['--port', '8082']],
    [['--port', '-1']],
    [['--tunnel']],
    [['--tunnel', '--go']],
    [['--host', 'tunnel']],
    [['--host=tunnel']],
    [['--lan']],
    [['--localhost']],
    [['./some/project']],
    [['-']],
    [['--plan', '--', '--whatever-it-wants']],
  ])(`accepts %j`, (argv) => {
    expect(() => assertKnownDevFlags(argv)).not.toThrow();
  });

  it(`refuses an option neither CLI has, before anything is planned`, () => {
    expect(() => assertKnownDevFlags(['--plan', '--bogus'])).toThrow(
      expect.objectContaining({
        code: 'BAD_ARGS',
        message: expect.stringContaining('--bogus'),
        suggestedCommand: 'npx @expo/agent-cli dev --help',
      })
    );
  });

  it.each([
    [['--bogus=1'], /--bogus/],
    [['--ios', '-1'], /-1/],
    [['--tail'], /dev:logs/],
  ])(`refuses %j and names %s`, (argv, message) => {
    expect(() => assertKnownDevFlags(argv)).toThrow(message);
  });
});
