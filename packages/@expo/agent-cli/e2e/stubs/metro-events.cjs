// A lock holder with the same 2g session and client_log schema as Expo CLI.
const { events, flushEventLogger, installEventLogger } = require(process.argv[2]);
installEventLogger({ command: '@expo/agent-cli dev' });
const metro = events('metro');
process.on('message', async ({ port, records }) => {
  if (port) metro('instantiate', { port });
  for (const record of records) metro('client_log', record);
  await flushEventLogger();
  process.send('flushed');
});
