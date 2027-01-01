import { readControllerAnswer } from '../controllerAnswer';
import { controllerRefusal } from './controllerRefusal';

const NPX_INSTALL_NOTICE =
  'npm warn exec The following package was not found and will be installed: agent-device@0.22.21\n';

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
