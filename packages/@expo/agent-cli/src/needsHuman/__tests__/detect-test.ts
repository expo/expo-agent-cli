import { classifySubprocessFailure, type SubprocessFailure } from '../detect';

/**
 * Recorded output, as each tool prints it.
 *
 * These are the strings the signatures exist for, copied from the source that writes them: the
 * table is only worth as much as the samples are real.
 */
const SAMPLES = {
  /** `packages/@expo/cli/src/utils/prompts.ts`. */
  expoNonInteractive:
    "Input is required, but 'npx expo' is in non-interactive mode.\nRequired input:\n> Which platform?",
  /** The wording the EAS CLI uses at its many other prompt sites. */
  easNonInteractive: 'Platform is required in non-interactive mode. Use the --platform flag.',
  /** eas-cli, the App Store Connect key setup. */
  ascApiKey:
    'A new App Store Connect API Key cannot be created in non-interactive mode. Provide one with EXPO_ASC_API_KEY_PATH.',
  /**
   * `expo start --ios` on a Mac that has granted no Automation permission
   * [observed live, 2026-08-23]. The `-1743` line is osascript's own; the Expo CLI usually shows
   * only the wrapper sentence, so both halves have to be recognised on their own.
   */
  osascriptRefused:
    'Error: osascript -e tell app "System Events" to count processes whose name is "Simulator" or name is "DeviceHub" exited with non-zero code: 1\n    at isSimulatorAppRunningAsync (/app/node_modules/@expo/cli/build/src/start/platforms/ios/ensureSimulatorAppRunning.js:98:58)',
  appleEventsRefused:
    'execution error: Not authorized to send Apple events to System Events. (-1743)',
} as const;

/** A failed run of one tool, with the sample it printed on stderr. */
function failure(overrides: Partial<SubprocessFailure> = {}): SubprocessFailure {
  return { tool: 'eas', exitCode: 1, stdout: '', stderr: '', ...overrides };
}

describe(classifySubprocessFailure, () => {
  it('recognises the Expo CLI non-interactive stop, and names the command that stopped', () => {
    const needsHuman = classifySubprocessFailure(
      failure({
        tool: 'expo',
        stderr: SAMPLES.expoNonInteractive,
        invocation: 'npx expo export --platform web',
      })
    );

    expect(needsHuman).toMatchObject({
      scenario: 'expo-prompt',
      command: 'npx expo export --platform web',
      detectedBy: 'exit-signature',
    });
  });

  it('falls back to the generic EAS scenario for a prompt it cannot name', () => {
    expect(
      classifySubprocessFailure(
        failure({
          stderr: SAMPLES.easNonInteractive,
          invocation: 'npx --yes eas-cli deploy',
        })
      )
    ).toMatchObject({ scenario: 'eas-prompt', command: 'npx --yes eas-cli deploy' });
  });

  it.each([
    ['the wrapper sentence the Expo CLI prints', SAMPLES.osascriptRefused],
    ['the -1743 line osascript itself prints', SAMPLES.appleEventsRefused],
  ])('recognises a refused macOS Automation permission from %s', (_label, stderr) => {
    expect(
      classifySubprocessFailure(
        failure({ tool: 'expo', stderr, invocation: 'npx expo start --go --ios' })
      )
    ).toMatchObject({
      scenario: 'macos-automation',
      // Not the invocation that stopped: this row is specific, so it keeps its own recovery —
      // the command that puts the permission switch on screen.
      command: 'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"',
      url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
      detectedBy: 'exit-signature',
    });
  });

  it('leaves an AppleScript failure of another tool alone', () => {
    // The row is scoped to `expo`: the EAS CLI drives no simulator, so its output must not be read
    // for one.
    expect(classifySubprocessFailure(failure({ stderr: SAMPLES.osascriptRefused }))).toBeNull();
  });

  it('prefers the specific scenario over the generic one that also matches', () => {
    // The App Store Connect sentence ends in "non-interactive mode", which the generic EAS
    // signature matches too. Registry order is what keeps the answer specific.
    expect(classifySubprocessFailure(failure({ stderr: SAMPLES.ascApiKey }))).toMatchObject({
      scenario: 'asc-api-key-create',
    });
  });

  it('never matches a signature against another tool’s output', () => {
    // The generic EAS signature would match this text; the tool it belongs to did not run.
    expect(
      classifySubprocessFailure(
        failure({ tool: 'create-launch', stderr: SAMPLES.easNonInteractive })
      )
    ).toBeNull();
  });

  it('answers null for a failure nobody has to fix by hand', () => {
    expect(
      classifySubprocessFailure(
        failure({ tool: 'expo', exitCode: 1, stderr: 'Unable to resolve module ./missing' })
      )
    ).toBeNull();
  });

  it('answers null for a tool that succeeded, whatever it printed', () => {
    expect(
      classifySubprocessFailure(failure({ exitCode: 0, stderr: SAMPLES.easNonInteractive }))
    ).toBeNull();
  });

  // Layer 4: the child was killed on a question, so the scenario is the tool's generic one and
  // the way it was found is the prompt, not the exit.
  it('answers the generic scenario for a killed prompt', () => {
    expect(
      classifySubprocessFailure(
        failure({
          tool: 'eas',
          exitCode: null,
          promptHang: '? Select a platform',
          invocation: 'npx --yes eas-cli deploy',
        })
      )
    ).toMatchObject({
      scenario: 'eas-prompt',
      command: 'npx --yes eas-cli deploy',
      detectedBy: 'prompt-pattern',
    });
  });

  it('answers null for a killed prompt of a tool with no generic scenario', () => {
    expect(
      classifySubprocessFailure(
        failure({ tool: 'create-launch', exitCode: null, promptHang: 'Password:' })
      )
    ).toBeNull();
  });
});
