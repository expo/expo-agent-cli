// The one `eas whoami` answer of the e2e tier, in both forms of eas-cli 28 [observed — `eas whoami`
// and `eas whoami --json`, eas-cli 28.0.0 and 28.5.0, signed out and with a rejected token; the
// signed-in and the `indeterminate` forms are from its source, `build/commands/account/view.js`].
//
// - STUB_EAS_WHOAMI: `signed-in` (default), `signed-out`, `token-rejected`, `indeterminate` (the
//   service did not answer), `no-json` (an eas-cli below 28: it prints text with `--json` too), or
//   `crash` (what ran is not the EAS CLI)
// - STUB_EAS_USER: the account named (default `e2e-user`)
// - STUB_EAS_ACCOUNTS: the accounts of the login, separated by commas (default: the user)
'use strict';

const SAID = {
  'signed-out': 'Not logged in',
  'token-rejected': 'The bearer token is invalid.',
  indeterminate: 'Could not determine the account: request to https://api.expo.dev/graphql failed',
};

/** Print the answer and exit. */
module.exports = function answerWhoami(args) {
  const status = process.env.STUB_EAS_WHOAMI || 'signed-in';
  if (status === 'crash') {
    process.stderr.write('Stack backtrace:\n   2: tuft::main\n');
    process.exit(101);
  }
  const user = process.env.STUB_EAS_USER || 'e2e-user';
  const signedIn = !(status in SAID);
  const json = args.includes('--json') && status !== 'no-json';
  if (!json) {
    (signedIn ? process.stdout : process.stderr).write(`${signedIn ? user : SAID[status]}\n`);
  } else if (signedIn) {
    const accounts = (process.env.STUB_EAS_ACCOUNTS || user).split(',');
    process.stdout.write(
      JSON.stringify({
        status: 'signed-in',
        actor: { id: 'user-e2e', type: 'User', displayName: user },
        accounts: accounts.map((name) => ({ name })),
      }) + '\n'
    );
  } else {
    if (status === 'indeterminate') process.stderr.write(`${SAID[status]}\n`);
    process.stdout.write(JSON.stringify({ status }) + '\n');
  }
  process.exit(signedIn ? 0 : 1);
};
