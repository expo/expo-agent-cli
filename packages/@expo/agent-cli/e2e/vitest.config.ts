import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';
import type { TestSpecification } from 'vitest/node';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Start long files first even on a cold Vitest cache, where file size would otherwise decide.
 * Pack the same ordering onto CI shards, always assigning the next file to the lightest shard.
 * Refresh the millisecond weights with test:e2e --reporter=json. New files get the median.
 */
const WEIGHTS: Record<string, number> = JSON.parse(
  readFileSync(path.join(rootDir, 'shard-weights.json'), 'utf8')
);
const WEIGHT_VALUES = Object.values(WEIGHTS).sort((a, b) => a - b);
const MEDIAN_WEIGHT = WEIGHT_VALUES[Math.floor(WEIGHT_VALUES.length / 2)] ?? 10_000;

function weight(spec: TestSpecification): number {
  return WEIGHTS[path.basename(spec.moduleId)] ?? MEDIAN_WEIGHT;
}

class DurationBalancedSequencer extends BaseSequencer {
  async sort(specs: TestSpecification[]): Promise<TestSpecification[]> {
    return [...specs].sort((a, b) => weight(b) - weight(a));
  }

  async shard(specs: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const bins = Array.from({ length: count }, () => ({
      load: 0,
      specs: [] as TestSpecification[],
    }));
    for (const spec of await this.sort(specs)) {
      const lightest = bins.reduce((min, bin) => (bin.load < min.load ? bin : min));
      lightest.specs.push(spec);
      lightest.load += weight(spec);
    }
    return bins[index - 1]!.specs;
  }
}

export default defineConfig({
  test: {
    name: 'agent-cli-e2e',
    root: rootDir,
    environment: 'node',
    globals: true,
    include: ['__tests__/**/*-test.ts'],
    // Refuse a missing or stale `build/`: the tests run the bundle, not `src/`.
    globalSetup: ['./buildGuard.ts'],
    // The fixtures ship committed `node_modules` directories as test data. Vitest must never treat
    // them as modules of this project.
    exclude: ['**/node_modules/**', 'fixtures/**'],
    testTimeout: process.platform === 'win32' ? 300_000 : 180_000,
    pool: 'forks',
    // Concurrent cases each spawn a CLI and often a device tool. Bound that fan-out per worker.
    maxConcurrency: 3,
    sequence: {
      // @see DurationBalancedSequencer — balances shards by measured per-file runtime.
      sequencer: DurationBalancedSequencer,
    },
    env: {
      EXPO_NO_TELEMETRY: '1',
      npm_config_user_agent: '',
      npm_execpath: '',
    },
  },
});
