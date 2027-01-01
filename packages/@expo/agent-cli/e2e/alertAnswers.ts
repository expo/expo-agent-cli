// The `data` of `alert get --json` for a visible dialog, for `STUB_SIM_ALERT`.
// Read from the source of `agent-device` 0.22.21: `RunnerTests+Alert.swift` (iOS) and the Android
// alert status. `e2e-live/__tests__/live-cloud-test.ts` reads the real answers.

export function alertAnswer(
  platform: 'ios' | 'android',
  {
    title,
    message,
    buttons,
    isOpenPrompt,
  }: { title: string; message?: string; buttons: string[]; isOpenPrompt?: true }
): string {
  return JSON.stringify(
    platform === 'ios'
      ? { message: title, items: buttons, launchConfirmationPrompt: isOpenPrompt }
      : {
          kind: 'alertStatus',
          platform,
          action: 'get',
          alert: { title, message, buttons },
          status: 'visible',
          message: 'Alert visible',
        }
  );
}

/**
 * The elements of an `Alert.alert` and of a page sheet of React Native. Cut from the trees of iOS
 * simulators in `contracts/fixtures/ios-presented-surface.json` of the `agent-device` repository.
 */
export const IOS_ELEMENTS = {
  alert: [
    { index: 0, type: 'Application', role: 'UIApplication' },
    { index: 1, parentIndex: 0, type: 'Window', role: 'UIWindow' },
    { index: 2, parentIndex: 1, type: 'Other', role: 'UITransitionView' },
    { index: 3, parentIndex: 2, type: 'Group', role: '_UIAlertControllerGradientView' },
  ],
  sheet: [
    { index: 0, type: 'Application', role: 'UIApplication' },
    { index: 1, parentIndex: 0, type: 'Window', role: 'UIWindow' },
    { index: 2, parentIndex: 1, type: 'Other', role: 'UITransitionView' },
    { index: 3, parentIndex: 2, type: 'Other', role: 'UIDimmingView' },
  ],
};
