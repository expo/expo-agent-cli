// How this CLI writes a command that its reader runs in a shell. The CLI itself spawns an argv, so
// these quotes are only for the reader.

/**
 * Characters that make a shell do something other than pass the word through.
 *
 * Kept deliberately wide: the cost of quoting a word that did not need it is an extra pair of
 * quotes in a line that still runs, and the cost of missing one is a line that runs *something
 * else*.
 */
const NEEDS_QUOTING = /[^\w@%+=:,./-]/;

/** One argument, as a shell would have to be given it to arrive unchanged. */
export function quoteArgument(argument: string): string {
  if (argument !== '' && !NEEDS_QUOTING.test(argument)) {
    return argument;
  }
  return `'${argument.replace(/'/g, `'\\''`)}'`;
}

/** One argument for the shell of the reader: PowerShell on Windows, a POSIX shell elsewhere. */
export function shellWord(argument: string): string {
  if (process.platform !== 'win32') {
    return quoteArgument(argument);
  }
  // `@` at the start of a word is an operator of PowerShell, so only a later `@` stays bare.
  return /^[\w./\\:-][\w./\\:@=+%?-]*$/.test(argument)
    ? argument
    : `'${argument.replaceAll("'", "''")}'`;
}

/** An argv as one line for the shell of the reader. */
export function shellLine(argv: readonly string[]): string {
  const words = argv.map(shellWord);
  // PowerShell runs a quoted program only after `&`.
  const call = process.platform === 'win32' && words[0] !== argv[0] ? '& ' : '';
  return call + words.join(' ');
}
