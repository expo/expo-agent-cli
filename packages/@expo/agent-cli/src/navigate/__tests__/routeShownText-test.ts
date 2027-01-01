import { explainRouteMissing } from '../routeShownText';

const ASKED = { platform: 'ios', devServerUrl: null, again: 'navigate /settings' } as const;

it(`keeps an EAS session in the commands that have a flag for it`, () => {
  const { how } = explainRouteMissing(
    { shown: false, screen: '/login', reason: 'the app shows another screen', error: null },
    { ...ASKED, cloud: true }
  );

  expect(how).toContain('"npx @expo/agent-cli runtime:tree --ios"');
  expect(how).toContain('"npx @expo/agent-cli runtime:reload --ios --eas"');
});

it('names the error that LogBox shows, and the command that reads its stack', () => {
  const { why, how } = explainRouteMissing(
    { shown: false, screen: null, reason: 'the app shows an error', error: 'x is "null"' },
    { ...ASKED, cloud: false }
  );

  expect(why).toContain(JSON.stringify('x is "null"'));
  expect(how).toContain('"npx @expo/agent-cli runtime:errors --ios"');
  expect(how).toContain('navigate /settings');
});
