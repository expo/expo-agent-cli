import recordedUnconfigured from '../../__fixtures__/eas/build-list-unconfigured.json';
import { describeLookupFailure } from '../../utils/easBuildView';

/** How the invocation is written when it has to be named, per `easCliLabel`. */
const INVOCATION = 'bunx eas-cli';

describe(describeLookupFailure, () => {
  // `status` checks the login and the link before it asks, so the lookup only quotes. The recorded
  // answer has its explanation on stdout and one sentence on stderr.
  it('quotes everything that EAS printed', () => {
    expect(describeLookupFailure(recordedUnconfigured, INVOCATION)).toMatch(
      /^Error: build:list command failed\. \| EAS project not configured\..*--account <account-name> --non-interactive/
    );
  });

  it('says so when the lookup ran and printed nothing at all', () => {
    expect(describeLookupFailure({ exitCode: 1, stdout: '', stderr: '' }, INVOCATION)).toBe(
      'the EAS CLI refused the lookup and printed nothing'
    );
  });

  // F93 — the one line this function may never return. `status` prints what comes back here as what
  // EAS answered about the caller's builds, and this is bun installing [observed — live, 2026-08-27,
  // six runs of `status --explain`: `reason: "Resolving dependencies"` on 3 of them].
  it("never reports the package runner's progress as the service's answer", () => {
    const reason = describeLookupFailure(
      {
        exitCode: 1,
        stdout: '',
        stderr: 'Resolving dependencies\nResolved, downloaded and extracted [214]\n',
      },
      INVOCATION
    );

    expect(reason).not.toBe('Resolving dependencies');
    expect(reason).toContain('failed to deliver the eas CLI');
    expect(reason).toContain(INVOCATION);
    // The runner's line is still shown, as the runner's: a reader who wants to know what happened
    // can see it without being told it is a fact about their account.
    expect(reason).toContain('"Resolving dependencies"');
  });
});
