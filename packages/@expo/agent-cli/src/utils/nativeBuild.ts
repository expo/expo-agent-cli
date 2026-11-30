/**
 * How long a native build may take: the dev run's `building` phase, and the build of a development
 * build that `smoke` installs.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
 *
 * Thirty minutes, and the number is the shape of the work rather than a measurement: a cold
 * `expo run:ios` is a pod install and a full native compile, and a machine doing it for the first
 * time on a cold Xcode cache is the slow end of that. The cost of a bound that is too short is the
 * worst kind of failure: twenty minutes spent and then a timeout reported for a build that was
 * going fine.
 */
export const NATIVE_BUILD_TIMEOUT_MS = 1_800_000;
