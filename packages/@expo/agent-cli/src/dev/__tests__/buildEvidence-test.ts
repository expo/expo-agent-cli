import { appReachedDevice } from '../buildEvidence';

describe(appReachedDevice, () => {
  it.each([
    [
      'a step that failed before it built anything',
      [
        '› Planning build',
        "CommandError: 'pod install' failed.",
        'Unicode Normalization not appropriate for ASCII-8BIT',
      ],
      false,
    ],
    // The record is a claim about the app on a device, so a binary that stayed in the build
    // directory is not one.
    [
      'a build that succeeded and installed nothing',
      ['› Build Succeeded', '› 0 error(s), and 1 warning(s)'],
      false,
    ],
    // @ref `wave29-devclient/evidence/07-dev-build-ios-2.log` — F121's own log, verbatim.
    [
      'the iOS run that built, installed, and died at the launch',
      [
        '› Build Succeeded',
        '',
        'Starting Metro Bundler',
        '› Installing /Users/me/Library/Developer/Xcode/DerivedData/dcapp-ffj/Build/Products/Debug-iphonesimulator/dcapp.app',
        '› Installing on iPhone 17 Pro',
        '› Opening on iPhone 17 Pro (com.example.dcapp)',
        'Error: osascript -e tell app "System Events" to count processes exited with non-zero code: 1',
      ],
      true,
    ],
    [
      'the Android run that installed the APK it built',
      [
        'BUILD SUCCESSFUL in 4m 11s',
        '› Installing /project/android/app/build/outputs/apk/debug/app-debug.apk',
        'Error: adb: failed to start activity',
      ],
      true,
    ],
    [
      'the Gradle install fallback',
      ['› Failed to locate binary file, installing with Gradle...', ''],
      true,
    ],
    ['output that was never captured', [''], false],
    // The marker is the Expo CLI's own `›`-prefixed item, not the word "Installing".
    [
      "a package installer's line",
      ['Installing NDK (Side by side) 27.1.12297006 in /Users/me/Library/Android/sdk/ndk'],
      false,
    ],
  ])(`is right for %s`, (_case, lines, expected) => {
    expect(appReachedDevice(lines.join('\n'))).toBe(expected);
  });
});
