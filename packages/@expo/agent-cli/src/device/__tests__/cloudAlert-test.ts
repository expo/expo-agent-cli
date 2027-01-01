// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
import { hasAlertElement, parseAlert } from '../cloudAlert';
import type { CloudVerbResult } from '../cloudSimulator';
import { readControllerAnswer } from '../controllerAnswer';
import { controllerRefusal } from './controllerRefusal';

const RUN: CloudVerbResult = {
  command: 'eas simulator:exec npx agent-device alert get',
  stdout: '',
  stderr: '',
  exitCode: 0,
  spawnError: null,
  binPath: null,
  controller: null,
};
const answer = (data: Record<string, unknown>) => ({ ...RUN, controller: { data } });
const dialog = {
  status: 'visible',
  title: 'Delete?',
  message: null,
  buttons: ['Cancel', 'OK'],
  canBeSheet: false,
  isOpenPrompt: false,
};

describe(parseAlert, () => {
  it.each([
    {
      name: 'an iOS dialog, which has its title in `message`',
      run: answer({ message: 'Delete?', items: ['Cancel', 'OK'] }),
      alert: { ...dialog, canBeSheet: true },
    },
    // The mark decides, not the words: the title is in the language of the device.
    {
      name: 'the prompt of iOS to open a link',
      run: answer({
        message: 'In „Expo Go“ öffnen?',
        items: ['Abbrechen', 'Öffnen'],
        launchConfirmationPrompt: true,
      }),
      alert: {
        ...dialog,
        title: 'In „Expo Go“ öffnen?',
        buttons: ['Abbrechen', 'Öffnen'],
        canBeSheet: true,
        isOpenPrompt: true,
      },
    },
    {
      name: 'an Android dialog',
      run: answer({
        status: 'visible',
        alert: { title: 'Delete?', message: 'For ever.', buttons: ['Cancel', 'OK'] },
      }),
      alert: { ...dialog, message: 'For ever.' },
    },
    {
      name: 'an Android dialog with no title',
      run: answer({ status: 'visible', alert: { buttons: ['OK'] } }),
      alert: { ...dialog, title: null, buttons: ['OK'] },
    },
    {
      name: 'no dialog',
      run: answer({ status: 'none', alert: null, message: 'No alert visible' }),
      alert: { status: 'none' },
    },
    {
      name: 'a screen the controller cannot decide',
      run: answer({ status: 'undecided', alert: null }),
      alert: { status: 'unknown', reason: expect.stringContaining('could not read it') },
    },
    {
      name: 'a refusal',
      run: {
        ...RUN,
        controller: readControllerAnswer(
          controllerRefusal({ code: 'SESSION_NOT_FOUND', message: 'No active session.' }).stdout
        ),
        exitCode: 1,
      },
      alert: { status: 'unknown', reason: 'SESSION_NOT_FOUND: "No active session."' },
    },
    {
      name: 'an EAS CLI that failed before the controller ran',
      run: { ...RUN, stderr: 'Request failed\n', exitCode: 1 },
      alert: { status: 'unknown', reason: 'Request failed' },
    },
  ])('reads $name', ({ run, alert }) => {
    expect(parseAlert(run)).toEqual(alert);
  });
});

// `e2e/__tests__/screen-cover-test.ts` has the alert and the sheet of the other reader.
it('finds the alert of the reader that gives no class', () => {
  const run = answer({
    nodes: [
      { index: 0, type: 'Application' },
      { index: 1, parentIndex: 0, type: 'Alert', label: 'Delete?' },
    ],
  });
  expect(hasAlertElement(run)).toBe(true);
  expect(hasAlertElement({ controller: null })).toBe(false);
});
