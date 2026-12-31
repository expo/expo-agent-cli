import { extractFlagSpecs, mergeFlagSpecs, type CommandFlagSpec } from '../commandFlags';

const at = (source: string) => extractFlagSpecs('src/example.ts', source);

describe(extractFlagSpecs, () => {
  it(`reads a strict parse: the schema const and the command name it is given`, () => {
    expect(
      at(
        [
          `const WAIT_ARGS = { '--timeout': String, '--json': Boolean, '-h': '--help' };`,
          `const args = parseArgsOrThrow(WAIT_ARGS, argv, 'dev:stop');`,
        ].join('\n')
      ).specs
    ).toEqual([
      {
        command: 'dev:stop',
        flags: ['--timeout', '--json', '-h'],
        // `--json` is a `Boolean` and takes no value; `-h` is an alias of one.
        valueFlags: ['--timeout'],
        positionalArgs: 'unknown',
      },
    ]);
  });

  it(`reads an alias as carrying whatever its target carries`, () => {
    expect(
      at(
        [
          `const ARGS = { '--platform': String, '-p': '--platform', '--json': Boolean, '-j': '--json' };`,
          `const args = parseArgsOrThrow(ARGS, argv, 'build:wait');`,
        ].join('\n')
      ).specs[0]?.valueFlags
    ).toEqual(['--platform', '-p']);
  });

  it(`reads an inline schema and the positional policy`, () => {
    expect(
      at(
        `const args = assertWithOptionsArgs({ '--json': Boolean }, { argv, command: 'patch', positionalArgs: 'own' });`
      ).specs
    ).toEqual([
      {
        command: 'patch',
        flags: ['--json'],
        valueFlags: [],
        positionalArgs: 'own',
      },
    ]);
  });

  it(`takes both branches of a schema chosen by a conditional`, () => {
    expect(
      at(
        [
          `const A = { '--duration': String };`,
          `const B = { '--fail-on-error': Boolean };`,
          `const args = parseArgsOrThrow(x ? A : B, argv, 'runtime:errors');`,
        ].join('\n')
      ).specs[0]?.flags
    ).toEqual(['--duration', '--fail-on-error']);
  });

  it(`follows a spread of another schema declared in the same file`, () => {
    expect(
      at(
        [
          `const SHARED = { '--json': Boolean };`,
          `const OWN = { ...SHARED, '--force': Boolean };`,
          `const args = parseArgsOrThrow(OWN, argv, 'dev:stop');`,
        ].join('\n')
      ).specs[0]?.flags
    ).toEqual(['--json', '--force']);
  });

  it(`reports a parse whose command name is computed, instead of guessing one`, () => {
    const scan = at(
      [
        `const ARGS = { '--json': Boolean };`,
        'const args = parseArgsOrThrow(ARGS, argv, `runtime:${action}`);',
      ].join('\n')
    );
    expect(scan.specs).toEqual([]);
    expect(scan.unreadable).toEqual([
      {
        file: 'src/example.ts',
        line: 2,
        nameExpression: '`runtime:${action}`',
      },
    ]);
  });

  it(`reports a parse whose schema comes from another module, rather than a partial list`, () => {
    // A partial list is worse than none: it would reject options the command really accepts.
    const scan = at(`const args = parseArgsOrThrow(IMPORTED_ARGS, argv, 'impact');`);
    expect(scan.specs).toEqual([]);
    expect(scan.unreadable).toHaveLength(1);
  });
});

describe(mergeFlagSpecs, () => {
  const spec = (command: string, flags: string[]): CommandFlagSpec => ({
    command,
    flags,
    valueFlags: [],
    positionalArgs: 'unknown',
  });

  it(`gives a group's actions the group's schema when they parse under its name`, () => {
    // `skills:list` is the `skills` module with an action in front of it, so the options are the
    // group's — but only where the action declares none of its own.
    const merged = mergeFlagSpecs([spec('skills', ['--json', '--dry-run'])]);
    expect(merged.get('skills:list')?.flags).toEqual(['--json', '--dry-run']);
  });

  it(`leaves an action that has its own schema alone`, () => {
    const merged = mergeFlagSpecs([
      spec('runtime', ['--json']),
      spec('runtime:eval', ['--timeout']),
    ]);
    expect(merged.get('runtime:eval')).toEqual({
      command: 'runtime:eval',
      flags: ['--timeout'],
      valueFlags: [],
      positionalArgs: 'unknown',
    });
  });

  it(`answers for dev out of the two lists dev really checks against`, () => {
    // `dev` has no `arg` schema: it refuses anything outside `src/dev/knownFlags.ts`.
    const flags = mergeFlagSpecs([]).get('dev');
    expect(flags?.flags).toEqual(expect.arrayContaining(['--detach', '--wait-ready', '--tunnel']));
    expect(mergeFlagSpecs([]).get('dev:run')?.flags).toEqual(flags?.flags);
  });
});
