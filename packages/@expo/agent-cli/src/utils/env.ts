import { boolish, int } from 'getenv';

import { NATIVE_BUILD_TIMEOUT_MS } from './nativeBuild';

/**
 * Environment variables `@expo/agent-cli` reads. This is a deliberately small subset of the
 * `@expo/cli` `Env` class: the process boundary means `@expo/agent-cli` forwards the rest to
 * the `expo` subprocess instead of interpreting them.
 *
 * @see llp/0001-agentic-cli-on-expo-cli.rfc.md §Constraints
 */
class Env {
  /** Enable debug logging */
  get EXPO_DEBUG() {
    return boolish('EXPO_DEBUG', false);
  }

  /** Is running in non-interactive CI mode */
  get CI() {
    return boolish('CI', false);
  }

  /** Disable telemetry */
  get EXPO_NO_TELEMETRY() {
    return isPrivacyFlagEnabled('EXPO_NO_TELEMETRY');
  }

  /** Hide the feedback offer line; telemetry and the `feedback` command stay on */
  get EXPO_NO_FEEDBACK_PROMPT() {
    return boolish('EXPO_NO_FEEDBACK_PROMPT', false);
  }

  /** @internal Chance that a successful command offers feedback, from 0 to 1 */
  get AGENT_CLI_FEEDBACK_OFFER_RATE() {
    const rate = Number(process.env.AGENT_CLI_FEEDBACK_OFFER_RATE);
    return process.env.AGENT_CLI_FEEDBACK_OFFER_RATE && rate >= 0 && rate <= 1 ? rate : 0.2;
  }

  /** Disable network requests */
  get EXPO_OFFLINE() {
    return boolish('EXPO_OFFLINE', false);
  }

  /** Use Expo's staging services and settings */
  get EXPO_STAGING() {
    return readServiceFlag('EXPO_STAGING');
  }

  /** Use locally running Expo services and settings */
  get EXPO_LOCAL() {
    return readServiceFlag('EXPO_LOCAL');
  }

  /**
   * Do not print or emit the follow-up suggestions commands attach to their output.
   * `--no-followups` does the same for one run.
   *
   * @see llp/0009-smart-followups.rfc.md §The follow-up block
   */
  get AGENT_CLI_NO_FOLLOWUPS() {
    return boolish('AGENT_CLI_NO_FOLLOWUPS', false);
  }

  /**
   * Compute every fingerprint from scratch: never answer one out of the project's `.expo` record.
   * `--no-fingerprint-cache` does the same for one run of the commands that take it.
   *
   * For the case the record cannot cover on its own — a dynamic `app.config.js` whose answer
   * depends on an environment variable or another file, which is the same bytes with a different
   * result. The in-process memo is unaffected: it holds this run's own measurement.
   *
   * @see llp/0023-fingerprint-caching.rfc.md §What the stamps miss
   */
  /**
   * Never sync the Expo docs on its own: not in `agents:setup` or `new`, not after an install, and
   * not in the background of a stale `docs:search`. `docs:sync` and a first search still download.
   *
   * @see llp/0030-local-docs.rfc.md §Automatic sync
   */
  get AGENT_CLI_NO_DOCS_SYNC() {
    return boolish('AGENT_CLI_NO_DOCS_SYNC', false);
  }

  get AGENT_CLI_NO_FINGERPRINT_CACHE() {
    return boolish('AGENT_CLI_NO_FINGERPRINT_CACHE', false);
  }

  /**
   * How long a guarded subprocess may stay silent before its last line is checked for a question
   * it is waiting on. Widen it for a tool that is legitimately quiet for minutes at a time.
   *
   * @see llp/0010-agent-conventions.rfc.md §Needs-human protocol
   */
  get AGENT_CLI_PROMPT_TIMEOUT_MS() {
    return int('AGENT_CLI_PROMPT_TIMEOUT_MS', 20_000);
  }

  /**
   * How long `dev --eas --detach --wait-ready` waits for the EAS session binding after the bundler.
   *
   * @see llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
   */
  get AGENT_CLI_EAS_SESSION_WAIT_MS() {
    return int('AGENT_CLI_EAS_SESSION_WAIT_MS', 180_000);
  }

  /**
   * How long `dev --detach --wait-ready` waits for the app after the bundler and the session.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Daemonization
   */
  get AGENT_CLI_DEV_APP_WAIT_MS() {
    return int('AGENT_CLI_DEV_APP_WAIT_MS', 120_000);
  }

  /**
   * How long `dev --detach` waits for the dev server after its run planned and built.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Daemonization
   */
  get AGENT_CLI_DETACH_TIMEOUT_MS() {
    return int('AGENT_CLI_DETACH_TIMEOUT_MS', 120_000);
  }

  /**
   * How long a detached caller waits for a build, or a foreground run waits for a peer’s local build.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Daemonization
   */
  get AGENT_CLI_DETACH_BUILD_TIMEOUT_MS() {
    return int('AGENT_CLI_DETACH_BUILD_TIMEOUT_MS', NATIVE_BUILD_TIMEOUT_MS);
  }

  /** @internal Force the webcontainer environment checks to pass */
  get EXPO_FORCE_WEBCONTAINER_ENV() {
    return boolish('EXPO_FORCE_WEBCONTAINER_ENV', false);
  }

  /** @internal Configure other environment variables for headless operations */
  get EXPO_UNSTABLE_HEADLESS() {
    return boolish('EXPO_UNSTABLE_HEADLESS', envIsWebcontainer());
  }
}

export const env = new Env();

/** Unrecognized privacy values disable collection, including an explicitly empty value. */
function isPrivacyFlagEnabled(name: 'EXPO_NO_TELEMETRY' | 'DO_NOT_TRACK'): boolean {
  const value = process.env[name];
  return value !== undefined && value !== '0' && value.toLowerCase() !== 'false';
}

/** Shared privacy policy for command telemetry and feedback. */
export function isTelemetryDisabled(): boolean {
  return env.EXPO_NO_TELEMETRY || isPrivacyFlagEnabled('DO_NOT_TRACK');
}

function readServiceFlag(name: 'EXPO_STAGING' | 'EXPO_LOCAL'): boolean {
  try {
    return boolish(name, false);
  } catch {
    // Load only on failure: error rendering also reads env, and normal telemetry must stay small.
    const { CommandError } = require('./errors') as typeof import('./errors');
    throw new CommandError('BAD_ENV', `Invalid value for ${name}. Expected 0, 1, false, or true.`);
  }
}

export function envIsWebcontainer() {
  // See: https://github.com/unjs/std-env/blob/4b1e03c4efce58249858efc2cc5f5eac727d0adb/src/providers.ts#L134-L143
  return (
    env.EXPO_FORCE_WEBCONTAINER_ENV ||
    (process.env.SHELL === '/bin/jsh' && !!process.versions.webcontainer)
  );
}

export function envIsHeadless() {
  return env.EXPO_UNSTABLE_HEADLESS;
}
