// @ref llp/0021-honest-reports.rfc.md §The rules
// @ref llp/0027-everything-on-eas.rfc.md §What EAS said
import { easFailureReason, readEasFailure } from '../easFailure';

// On a cold scratch directory bunx writes its install progress to stderr before the EAS CLI writes
// there [observed — 2026-10-05].
const BUNX = 'Resolving dependencies\nResolved, downloaded and extracted [214]\nSaved lockfile\n';
// `npx --yes eas-cli@latest notacommand` on an empty npm cache [observed — npm 10.9.4, abridged].
const NPX_BEFORE =
  'npm warn deprecated inflight@1.0.6: This module is not supported, and leaks memory.\n';
const NPX_AFTER = 'npm notice\nnpm notice To update run: npm install -g npm@12.2.0\n';

describe(readEasFailure, () => {
  it.each([
    [
      // The text of ENG-29838. Each notice before the error used to hide the error.
      'the error below the upgrade notice',
      '★ eas-cli@28.5.1 is now available.\nTo upgrade, run:\nnpm install -g eas-cli\nProceeding with outdated version.\n\nSlug for project identified by "extra.eas.projectId" (expo-agent-cli) does not match the "slug" field (eas-example).\n    Error: simulator:list command failed.\n',
      '',
      '★ eas-cli@28.5.1 is now available. | To upgrade, run: | npm install -g eas-cli | Proceeding with outdated version. | Slug for project identified by "extra.eas.projectId" (expo-agent-cli) does not match the "slug" field (eas-example). | Error: simulator:list command failed.',
    ],
    [
      'an explanation on stdout and the closing line on stderr',
      'Error: build:list command failed.\n',
      'Entity not authorized: Build (ID 123)\n',
      'Error: build:list command failed. | Entity not authorized: Build (ID 123)',
    ],
    [
      'the EAS lines after the lines of bunx',
      `${BUNX}Error: quota exceeded\n`,
      '',
      'Error: quota exceeded',
    ],
    [
      'the EAS lines between the lines of npx',
      `${NPX_BEFORE} ›   Error: command notacommand not found\n${NPX_AFTER}`,
      '',
      '›   Error: command notacommand not found',
    ],
    [
      'a line that FORCE_COLOR made eas-cli color',
      '\u001b[33mFound \u001b[1meas-cli\u001b[22m in your project dependencies.\u001b[39m\n',
      '',
      'Found eas-cli in your project dependencies.',
    ],
  ])('quotes %s', (_name, stderr, stdout, text) => {
    expect(readEasFailure({ stdout, stderr })).toEqual({ kind: 'text', text });
  });

  it('cuts a long text at its start, because EAS prints the error last', () => {
    const said = readEasFailure({
      stdout: '',
      stderr: `${'a notice\n'.repeat(500)}Error: quota exceeded\n`,
    });

    expect(said).toMatchObject({
      kind: 'text',
      text: expect.stringMatching(/^….+quota exceeded$/),
    });
    expect(said.kind === 'text' && said.text.length).toBeLessThan(2100);
  });

  it.each([
    ['bunx', BUNX, 'Resolving dependencies'],
    ['npx', NPX_BEFORE + NPX_AFTER, NPX_BEFORE.trim()],
  ])('reads the output of %s alone as the runner', (_name, stderr, runnerLine) => {
    expect(readEasFailure({ stdout: '', stderr })).toEqual({ kind: 'runner-only', runnerLine });
  });

  it('reads nothing when nothing was printed', () => {
    expect(readEasFailure({ stdout: '  \n', stderr: '' })).toEqual({ kind: 'nothing' });
  });
});

describe(easFailureReason, () => {
  const invocation = 'bunx eas-cli simulator:start';

  it.each([
    [
      'what EAS said',
      { exitCode: 1, stderr: 'Error: quota exceeded\n' },
      '"bunx eas-cli simulator:start" exited 1: Error: quota exceeded',
    ],
    [
      'a run that printed nothing',
      { exitCode: null, stderr: '' },
      '"bunx eas-cli simulator:start" exited on a signal: it printed nothing',
    ],
  ])('names %s', (_name, result, reason) => {
    expect(easFailureReason({ stdout: '', ...result }, invocation)).toBe(reason);
  });

  it('says the runner did not deliver the CLI when only the runner printed', () => {
    const reason = easFailureReason({ exitCode: null, stdout: '', stderr: BUNX }, invocation);

    expect(reason).toContain('failed to deliver the eas CLI: it exited on a signal');
    expect(reason).toContain('("Resolving dependencies")');
    expect(reason).toContain('run it again');
  });
});
