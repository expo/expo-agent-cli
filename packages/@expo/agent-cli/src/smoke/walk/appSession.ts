import type { OpenRouteResult } from '../../navigate/openRoute';
import type { SmokeDeps } from '../contract';
import { APP_SETTLE_MS } from '../timeouts';
import type { SmokeRunReport } from './walk';

// Mutable: later phases write it and closures made earlier read it.
export class AppSession {
  #opened = false;
  #routeSent = false;
  #moved = false;
  #devLauncherLeftOnScreen = false;
  #settled = false;

  constructor(
    private readonly deps: SmokeDeps,
    private readonly report: SmokeRunReport,
    private readonly remaining: () => number
  ) {}

  get routeSent(): boolean {
    return this.#routeSent;
  }

  get openedByThisRun(): boolean {
    return this.#opened;
  }

  /** Opened or reloaded, so it may still be coming up. */
  get movedByThisRun(): boolean {
    return this.#moved;
  }

  noteOpened(opened: OpenRouteResult): void {
    this.#opened = true;
    this.#routeSent = !opened.expoGoProjectOpen && opened.exitCode === 0;
    this.#moved = true;
    // @ref llp/0005-runtime-loop-tools.rfc.md §Loading the app is not navigating it.
    // A refused launcher open also has `attached: false`; only an open that succeeded left the launcher.
    this.#devLauncherLeftOnScreen =
      opened.launch != null && opened.launch.exitCode === 0 && !opened.launch.attached;
    this.report.deviceId = opened.deviceId;
    this.report.deviceBackend = opened.deviceBackend;
    if (this.report.route != null) {
      this.report.routeCheck = opened.routeCheck;
    }
  }

  noteReloaded(): void {
    this.#moved = true;
  }

  showingWithoutApp(): 'dev-launcher' | 'device' {
    return this.#devLauncherLeftOnScreen ? 'dev-launcher' : 'device';
  }

  /** @ref ../timeouts §APP_SETTLE_MS. At most once, shared by the runtime read and the picture. */
  async settleAsync(): Promise<void> {
    if (!this.#moved || this.#settled) {
      return;
    }
    this.#settled = true;
    await this.deps.waitForStableTargets(
      this.report.devServerUrl,
      Math.min(APP_SETTLE_MS, Math.max(0, this.remaining()))
    );
  }
}
