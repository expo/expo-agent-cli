import fs from 'node:fs';
import path from 'node:path';

import { isValidAppId } from '../../runtime/appId';
import { spawnCaptureAsync } from '../../utils/spawnCapture';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// @ref llp/0005-runtime-loop-tools.rfc.md §An app that cannot be named still has to be installed
export async function readNativeIosAppIdAsync(projectRoot: string): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const iosDir = path.join(projectRoot, 'ios');
    const projects = fs.readdirSync(iosDir).filter((name) => name.endsWith('.xcodeproj'));
    const [project] = projects;
    if (projects.length !== 1 || project == null) return null;

    const projectFile = path.join(iosDir, project, 'project.pbxproj');
    const result = await spawnCaptureAsync('plutil', ['-convert', 'json', '-o', '-', projectFile], {
      timeoutMs: 10_000,
    });
    if (result.exitCode !== 0) return null;

    const plist: unknown = JSON.parse(result.stdout);
    if (!isRecord(plist) || !isRecord(plist.objects)) return null;

    const { objects } = plist;
    const apps = Object.values(objects)
      .filter(isRecord)
      .filter(
        (target) =>
          target.isa === 'PBXNativeTarget' &&
          target.productType === 'com.apple.product-type.application'
      );
    const [app] = apps;
    if (apps.length !== 1 || typeof app?.buildConfigurationList !== 'string') return null;

    const list = objects[app.buildConfigurationList];
    if (!isRecord(list) || !Array.isArray(list.buildConfigurations)) return null;

    const bundleIds = new Set<string>();
    for (const configId of list.buildConfigurations) {
      const config = typeof configId === 'string' ? objects[configId] : null;
      if (!isRecord(config) || !isRecord(config.buildSettings)) return null;

      const { PRODUCT_BUNDLE_IDENTIFIER: id } = config.buildSettings;
      if (typeof id !== 'string' || !isValidAppId(id)) return null;
      if (
        Object.keys(config.buildSettings).some((key) =>
          key.startsWith('PRODUCT_BUNDLE_IDENTIFIER[')
        )
      ) {
        return null;
      }
      bundleIds.add(id);
    }

    return bundleIds.size === 1 ? ([...bundleIds][0] ?? null) : null;
  } catch {
    return null;
  }
}
