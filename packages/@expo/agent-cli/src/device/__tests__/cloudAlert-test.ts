// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
import { hasAlertElement, isOpenInAppAlert, parseAlert, type VisibleAlert } from '../cloudAlert';

const answer = (data: object) => ({
  stdout: JSON.stringify({ success: true, data }),
  stderr: '',
  exitCode: 0,
});
const visible = (title: string | null): VisibleAlert => ({
  status: 'visible',
  title,
  message: null,
  buttons: ['Cancel', 'Open'],
  canBeSheet: false,
});

describe(parseAlert, () => {
  it.each([
    {
      name: 'an iOS dialog, which has its title in `message`',
      run: answer({ message: 'Delete?', items: ['Cancel', 'OK'] }),
      alert: {
        status: 'visible',
        title: 'Delete?',
        message: null,
        buttons: ['Cancel', 'OK'],
        canBeSheet: true,
      },
    },
    {
      name: 'an Android dialog',
      run: answer({
        status: 'visible',
        alert: { title: 'Delete?', message: 'For ever.', buttons: ['Cancel', 'OK'] },
      }),
      alert: {
        status: 'visible',
        title: 'Delete?',
        message: 'For ever.',
        buttons: ['Cancel', 'OK'],
        canBeSheet: false,
      },
    },
    {
      name: 'an Android dialog with no title',
      run: answer({ status: 'visible', alert: { buttons: ['OK'] } }),
      alert: {
        status: 'visible',
        title: null,
        message: null,
        buttons: ['OK'],
        canBeSheet: false,
      },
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
        stdout: JSON.stringify({
          success: false,
          error: { code: 'SESSION_NOT_FOUND', message: 'No active session.' },
        }),
        stderr: '',
        exitCode: 1,
      },
      alert: { status: 'unknown', reason: 'No active session.' },
    },
    {
      name: 'an EAS CLI that failed before the controller ran',
      run: { stdout: '', stderr: 'Request failed\n', exitCode: 1 },
      alert: { status: 'unknown', reason: 'Request failed' },
    },
  ])('reads $name', ({ run, alert }) => {
    expect(parseAlert(run)).toEqual(alert);
  });
});

// `e2e/__tests__/screen-cover-test.ts` has the alert and the sheet of the other reader.
describe(hasAlertElement, () => {
  const { stdout } = answer({
    nodes: [
      { index: 0, type: 'Application' },
      { index: 1, parentIndex: 0, type: 'Alert', label: 'Delete?' },
    ],
  });

  it('finds the alert of the reader that gives no class', () => {
    expect(hasAlertElement(stdout)).toBe(true);
  });

  it('finds none in an answer that is cut', () => {
    expect(hasAlertElement(stdout.slice(0, -1))).toBe(false);
  });
});

describe(isOpenInAppAlert, () => {
  it.each([
    { title: 'Open in “Expo Go”?', app: 'Expo Go', open: true },
    { title: 'Open in "Exponent"?', app: 'host.exp.Exponent', open: true },
    { title: 'Open in "Safari"?', app: 'Expo Go', open: false },
    // To answer a permission prompt grants something that the caller did not ask for (llp/0008).
    { title: '"Expo Go" Would Like to Send You Notifications', app: 'Expo Go', open: false },
    { title: null, app: 'Expo Go', open: false },
  ])('is $open for $title and $app', ({ title, app, open }) => {
    expect(isOpenInAppAlert(visible(title), app)).toBe(open);
  });
});
