import { getMetroServerRoot, resolveEntryPoint } from '@expo/config/paths';
import { resolveFrom } from '@expo/require-utils';
import fs from 'fs';
import { parseTsconfig } from 'get-tsconfig';
import path from 'path';

import { fileExistsAsync } from '../utils/dir';
import { parsePackageNameFromModulePath, type ProjectPackageJson } from './nodeModules';

const SOURCE_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'];
const MAX_SOURCE_FILES = 128;
const PLATFORM_IMPORTS = new Set(['expo', 'react', 'react-native', '@react-navigation/native']);

/** Look for React Navigation in the native startup imports when both navigators are available.
 * Keep the file-based check if either entry uses Expo Router or cannot be classified. */
export async function startsReactNavigationAsync(
  projectRoot: string,
  manifest: ProjectPackageJson
): Promise<boolean> {
  try {
    if (manifest.metro != null || (await hasCustomResolutionAsync(projectRoot))) return false;
    for (const platform of ['ios', 'android']) {
      const entry = resolveEntryPoint(projectRoot, { platform, pkg: manifest });
      if (!(await importsReactNavigationAsync(entry, platform))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function hasCustomResolutionAsync(projectRoot: string): Promise<boolean> {
  const serverRoot = getMetroServerRoot(projectRoot);
  for (let directory = projectRoot; ; directory = path.dirname(directory)) {
    const files = await fs.promises.readdir(directory);
    if (
      files.some((file) =>
        /^(?:metro\.config(?:\.|$)|\.metrorc|babel\.config\.|\.babelrc)/.test(file)
      )
    ) {
      return true;
    }
    if (
      resolveFrom(directory, './.config/metro', {
        extensions: ['.js', '.cjs', '.mjs', '.json', '.ts', '.cts', '.mts'],
      })
    ) {
      return true;
    }
    if (directory === serverRoot || path.dirname(directory) === directory) break;
  }
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const configPath = path.join(projectRoot, name);
    if (await fileExistsAsync(configPath)) {
      const { compilerOptions } = parseTsconfig(configPath);
      return compilerOptions?.paths != null || compilerOptions?.baseUrl != null;
    }
  }
  return false;
}

async function importsReactNavigationAsync(entry: string, platform: string): Promise<boolean> {
  const extensions = SOURCE_EXTENSIONS.flatMap((extension) => [
    `.${platform}${extension}`,
    `.native${extension}`,
    extension,
  ]);
  const pending = [entry];
  const visited = new Set(pending);
  let foundReactNavigation = false;
  while (pending.length > 0) {
    const file = pending.pop()!;
    const specifiers = await readImportsAsync(file);
    if (specifiers == null) return false;
    for (const specifier of specifiers) {
      const packageName = parsePackageNameFromModulePath(specifier);
      if (packageName != null) {
        // A bare specifier might be an alias or another workspace package's startup code.
        if (!PLATFORM_IMPORTS.has(specifier)) return false;
        if (specifier === '@react-navigation/native') foundReactNavigation = true;
        continue;
      }

      const imported = resolveFrom(path.dirname(file), specifier, { extensions });
      if (imported == null) return false;
      if (visited.has(imported) || !SOURCE_EXTENSIONS.includes(path.extname(imported))) continue;
      if (visited.size >= MAX_SOURCE_FILES) return false;
      visited.add(imported);
      pending.push(imported);
    }
  }
  return foundReactNavigation;
}

async function readImportsAsync(file: string): Promise<string[] | null> {
  const [{ parse }, { traverseFast }, source] = await Promise.all([
    import('@babel/parser'),
    import('@babel/types'),
    fs.promises.readFile(file, 'utf8'),
  ]);
  const ast = parse(source, {
    sourceType: 'unambiguous',
    plugins: ['jsx', 'typescript'],
    createImportExpressions: true,
  });
  const specifiers: string[] = [];
  const stopped = traverseFast(ast, (node) => {
    if (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration'
    ) {
      if (node.source) specifiers.push(node.source.value);
    } else if (
      node.type === 'ImportExpression' ||
      (node.type === 'CallExpression' &&
        node.callee.type === 'Identifier' &&
        node.callee.name === 'require')
    ) {
      const argument = node.type === 'ImportExpression' ? node.source : node.arguments[0];
      if (argument?.type !== 'StringLiteral') return traverseFast.stop;
      specifiers.push(argument.value);
    }
    return undefined;
  });
  return stopped ? null : specifiers;
}
