import { describeControllerError, readControllerAnswer } from '../controllerAnswer';
import { controllerRefusal } from './controllerRefusal';

const NPX_INSTALL_NOTICE =
  'npm warn exec The following package was not found and will be installed: agent-device@0.22.21\n';

const NO_VERSION_MESSAGE =
  'Remote daemon RPC protocol is incompatible: this client runs agent-device 0.22.21 (RPC protocol 3); the remote agent-device-daemon runs latest (RPC protocol 4). Upgrade agent-device on this client.';

describe(readControllerAnswer, () => {
  it.each([
    // [observed: `agent-device@0.22.21 open … --json` with a daemon URL that no daemon answers]
    [
      'a daemon that is not there',
      controllerRefusal({
        code: 'COMMAND_FAILED',
        message: 'Remote daemon is unavailable',
        hint: 'Fix or unset --daemon-base-url.',
        details: { reason: 'remote_daemon_unavailable', dispatched: 'no' },
      }).stdout,
      {
        error: {
          code: 'COMMAND_FAILED',
          reason: 'remote_daemon_unavailable',
          message: 'Remote daemon is unavailable',
          hint: 'Fix or unset --daemon-base-url.',
          dispatched: 'no',
          session: null,
          sessionVersion: null,
        },
      },
    ],
    [
      'a device that another session holds',
      controllerRefusal({
        code: 'DEVICE_IN_USE',
        message: 'Device is already in use by session "default".',
        details: { session: 'default' },
      }).stdout,
      {
        error: {
          code: 'DEVICE_IN_USE',
          reason: null,
          message: 'Device is already in use by session "default".',
          hint: null,
          dispatched: null,
          session: 'default',
          sessionVersion: null,
        },
      },
    ],
    [
      'a session that names no version',
      controllerRefusal({
        code: 'COMMAND_FAILED',
        message: NO_VERSION_MESSAGE,
        details: { remoteVersion: 'latest', dispatched: 'no' },
      }).stdout,
      {
        error: {
          code: 'COMMAND_FAILED',
          reason: null,
          message: NO_VERSION_MESSAGE,
          hint: null,
          dispatched: 'no',
          session: null,
          sessionVersion: null,
        },
      },
    ],
    [
      'an error with no details',
      controllerRefusal({ code: 'INVALID_ARGS', message: 'Unknown command: x' }).stdout,
      {
        error: {
          code: 'INVALID_ARGS',
          reason: null,
          message: 'Unknown command: x',
          hint: null,
          dispatched: null,
          session: null,
          sessionVersion: null,
        },
      },
    ],
    [
      'text of the package runner before the answer',
      `${NPX_INSTALL_NOTICE}{\n  "success": true,\n  "data": { "message": "Closed: default" }\n}\n`,
      { data: { message: 'Closed: default' } },
    ],
  ])('reads %s', (_, stdout, answer) => {
    expect(readControllerAnswer(stdout)).toEqual(answer);
  });

  it.each([
    ['no output', ''],
    ['only text of the package runner', NPX_INSTALL_NOTICE],
    ['an answer that was cut off', '{\n  "success": false,\n  "error": {'],
    ['an object that is not an envelope', '{"id":"session"}'],
    ['a failure with no code', '{"success":false,"error":{"message":"it failed"}}'],
  ])('has no answer for %s', (_, stdout) => {
    expect(readControllerAnswer(stdout)).toBeNull();
  });
});

it('describes an error of more than one line on one line, with all its words', () => {
  const answer = readControllerAnswer(
    controllerRefusal({
      code: 'COMMAND_FAILED',
      message: 'The open failed.\n  The app is not installed.',
      hint: 'Install the app.\nThen open it again.',
      details: { reason: 'app_not_installed', dispatched: 'no' },
    }).stdout
  );

  expect(answer && 'error' in answer && describeControllerError(answer.error)).toBe(
    'COMMAND_FAILED (app_not_installed): "The open failed. The app is not installed.", and it sent no command to the device (hint: "Install the app. Then open it again.")'
  );
});
