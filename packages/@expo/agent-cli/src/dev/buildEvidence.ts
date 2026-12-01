// @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
// `expo run:*` builds, installs and launches in one subprocess, so its exit code does not say
// which part got through. The install line is the evidence that the app reached a device.
//
// The lines are `@expo/cli`'s: `run/ios/launchApp.ts` and `run/android/runAndroidAsync.ts` print
// `› Installing …`, and Android prints `› Failed to locate binary file, installing with
// Gradle...` when it cannot name the APK. The `›` prefix keeps out Gradle's own `Installing
// Android SDK Build-Tools …`, which says nothing about this project.

const INSTALLING_ITEM = /^\s*›\s*Installing\b/m;

const GRADLE_INSTALL_FALLBACK = /installing with Gradle/i;

/**
 * Whether this step's output shows the app it built reaching a device.
 *
 * @param output the step's stdout and stderr. Empty in `inherit` mode, so the result is false.
 */
export function appReachedDevice(output: string): boolean {
  return INSTALLING_ITEM.test(output) || GRADLE_INSTALL_FALLBACK.test(output);
}
