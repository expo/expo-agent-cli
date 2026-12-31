/** Whether one of the names of an option is an argument of its own, before a `--` separator. */
export function argvHasOption(argv: string[], names: string[]): boolean {
  const separator = argv.indexOf('--');
  const own = separator >= 0 ? argv.slice(0, separator) : argv;
  return own.some((argument) => names.includes(argument));
}
