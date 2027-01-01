import { explainRouteMissing } from '../routeShownText';

it(`keeps an EAS session in the commands that have a flag for it`, () => {
  const { how } = explainRouteMissing(
    { shown: false, screen: '/login', reason: 'the app shows another screen' },
    { platform: 'ios', cloud: true, devServerUrl: null, again: 'navigate /settings' }
  );

  expect(how).toContain('"npx @expo/agent-cli runtime:tree --ios"');
  expect(how).toContain('"npx @expo/agent-cli runtime:reload --ios --eas"');
});
