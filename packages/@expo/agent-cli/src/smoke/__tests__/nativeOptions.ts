import { resolveSmokeOptions } from '../resolveOptions';

export function resolveNativeSmokeOptions(argv: string[]) {
  const options = resolveSmokeOptions(argv);
  if (options.platform === 'web') throw new Error('Expected native smoke options');
  return options;
}
