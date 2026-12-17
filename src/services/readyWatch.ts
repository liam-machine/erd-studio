/**
 * Did a webview panel come up? (ERD Studio 2.0 B13.) A panel says `ready`
 * once its page has mounted; one that never does is a blank tab. This watch
 * times that from when the panel is visible — a panel opened behind another
 * tab, or hidden before it was ready, is not judged while it is hidden — and
 * reports once:
 *
 *  - `ready(slow)`: the page said ready; `slow` when it came more than
 *    {@link READY_SLOW_MS} after the panel was last shown;
 *  - `noReady()`: the panel stayed visible {@link READY_TIMEOUT_MS} without
 *    a ready;
 *  - `lateReady(range)`: the page said ready after `noReady()` had already
 *    been reported (#320): it was slow, not broken. Not reported for the
 *    ready of a page the user reloaded from the no-ready notification
 *    ({@link ReadyWatch.reloaded}): that page was replaced, it did not come up;
 *  - `noReadyHostHeld()`: right after `noReady()`, when its timer ran
 *    {@link NO_READY_HOST_HELD_MS} or more late (#364): the extension host was
 *    too busy to run timers, so it was busy at 30 s. It does not say the page
 *    had mounted: a ready that reached the host would have cleared the timer
 *    or followed as `lateReady`. Timed on a monotonic clock, so a machine that
 *    slept through the 30 s is not counted;
 *  - `closedBlank(range)`: the panel was disposed after `noReady()` with no
 *    ready and no reload since (#364): the tab went away still blank, `range`
 *    after it was shown. Once, from {@link ReadyWatch.dispose}.
 *
 * The user's Reload ({@link ReadyWatch.retried}, #442) gives the page one
 * more watch of its own, reported apart from the first so nothing above is
 * counted twice:
 *
 *  - `reloadReady()`: the new page said ready;
 *  - `reloadNoReady()`: it stayed visible {@link READY_TIMEOUT_MS} without a
 *    ready too. Once: a further Reload is not watched again, so there is never
 *    a third notice, and nothing is reported for that page after it (no late
 *    ready, no close, no held host);
 *  - `reloadClosed()`: the panel was disposed while that watch ran.
 *
 * A page that can never say ready (the static "ERD Studio was updated" page)
 * is not a failed open: {@link ReadyWatch.scriptless} stops the watch.
 *
 * It never throws into its caller (a hook that throws is swallowed), holds
 * no `vscode` and keeps no process alive (the timer is unref'd). Dispose it
 * with the panel.
 */

import type { LateReadyRange } from '../types/webviewError';

/** A visible panel with no `ready` after this long counts as one that never became ready. */
export const READY_TIMEOUT_MS = 30_000;

/** A `ready` later than this after the panel was shown counts as slow (`readySlowOver10s`). */
export const READY_SLOW_MS = 10_000;

/**
 * A late `ready` that came this long or more after the panel was shown counts
 * as over a minute (`readyLateOver60s`): a timeout twice as long would still
 * have reported it.
 */
export const READY_LATE_LONG_MS = 60_000;

/**
 * A `noReady()` whose timer ran this long or more after its 30 s were up
 * counts as on a held host (`noReadyHostHeld`, #364): a timer that late means
 * the host's one thread was not running timers.
 */
export const NO_READY_HOST_HELD_MS = 5_000;

/**
 * How long after the panel was shown a late `ready` came, timed by the clock
 * from the show that ran out (hidden or not since): `visibleSince` starts
 * again each time the panel is shown, and a busy host runs the timer late, so
 * neither the last show nor the moment `noReady()` ran is the start.
 */
export type { LateReadyRange };

export interface ReadyWatchHooks {
  ready?(slow: boolean): void;
  noReady(): void;
  /** After `ready`, when `noReady()` had already been reported for this page. */
  lateReady?(range: LateReadyRange): void;
  /** Right after `noReady()`, when its timer ran 5 s or more late (#364). */
  noReadyHostHeld?(): void;
  /** On dispose, when `noReady()` was reported and no ready or reload came since (#364). */
  closedBlank?(range: LateReadyRange): void;
  /** After {@link ReadyWatch.retried} following `noReady()`: the new page said ready (#442). */
  reloadReady?(): void;
  /** After {@link ReadyWatch.retried} following `noReady()`: the new page did not say ready either (#442). Once. */
  reloadNoReady?(): void;
  /** After {@link ReadyWatch.retried} following `noReady()`: the panel closed before the new page said ready or timed out (#442). */
  reloadClosed?(): void;
}

/** A part of a slow open longer than this is counted ({@link slowOpenFeatures}). */
export const SLOW_OPEN_PART_MS = 10_000;

export type SlowOpenFeature = 'slowOpenScriptOver10s' | 'slowOpenMountOver10s' | 'slowOpenOutsidePageOver10s';

/**
 * Where a slow open's time went (#442 follow-up), from the page's own clock
 * (`timing`: when its script began to run and when it said ready, in ms since
 * the page began loading) and the host's (`sinceShownMs`: how long after the
 * panel was last shown the ready reached the host). Each part over
 * {@link SLOW_OPEN_PART_MS} is one key:
 *
 *  - `slowOpenScriptOver10s`: the bundle began to run more than 10 s after the
 *    page began loading (fetching and parsing it);
 *  - `slowOpenMountOver10s`: from then to ready (React's first render, our
 *    own start-up code) took more than 10 s;
 *  - `slowOpenOutsidePageOver10s`: the rest of the wait the user saw, outside
 *    the page, was more than 10 s: VS Code creating the webview, or the ready
 *    waiting for a busy extension host. Not counted when the panel was hidden
 *    at the ready, or shown after the page had started (a tab restored behind
 *    another): then the two clocks do not line up.
 *
 * Never a number; the log line holds the times.
 */
export function slowOpenFeatures(
  timing: { scriptMs: number; readyMs: number },
  sinceShownMs: number | undefined,
): SlowOpenFeature[] {
  const keys: SlowOpenFeature[] = [];
  if (timing.scriptMs > SLOW_OPEN_PART_MS) keys.push('slowOpenScriptOver10s');
  if (timing.readyMs - timing.scriptMs > SLOW_OPEN_PART_MS) keys.push('slowOpenMountOver10s');
  if (sinceShownMs !== undefined && sinceShownMs - timing.readyMs > SLOW_OPEN_PART_MS) keys.push('slowOpenOutsidePageOver10s');
  return keys;
}

/** The feature key a tab closed while still blank counts (#364): how long after it was shown. */
export function closedBlankFeature(range: LateReadyRange): 'noReadyClosed30to60s' | 'noReadyClosedOver60s' {
  return range === 'over60s' ? 'noReadyClosedOver60s' : 'noReadyClosed30to60s';
}

/** The feature keys one late ready counts: the total, and its range beside it. */
export function lateReadyFeatures(range: LateReadyRange): ['readyAfterNoReady', 'readyLate30to60s' | 'readyLateOver60s'] {
  return ['readyAfterNoReady', range === 'over60s' ? 'readyLateOver60s' : 'readyLate30to60s'];
}

export class ReadyWatch {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** When the panel was last shown; undefined while hidden. */
  private visibleSince: number | undefined;
  private readySeen = false;
  /** When the panel was shown for the 30 s `noReady()` reported; undefined until it is reported. */
  private noReadyShownAt: number | undefined;
  /** The page `noReady()` was about has been replaced by a new one. */
  private replaced = false;
  /**
   * The second watch, on the page the user's Reload made after `noReady()`
   * (#442): `off` until then, `armed` while it runs, `spent` once it reported.
   */
  private second: 'off' | 'armed' | 'spent' = 'off';
  /** The page can never say ready ({@link ReadyWatch.scriptless}): nothing is judged or reported. */
  private silenced = false;
  private disposed = false;

  constructor(
    visible: boolean,
    private readonly hooks: ReadyWatchHooks,
    private readonly now: () => number = () => Date.now(),
    /**
     * A monotonic clock, used only to tell how late the timer ran (#364): it
     * does not jump with the wall clock, and on macOS and Linux it does not
     * run while the machine sleeps, so a sleep is not a held host.
     */
    private readonly elapsed: () => number = () => performance.now(),
  ) {
    if (visible) this.shown();
  }

  /** The panel's visibility changed (`onDidChangeViewState`). */
  visibility(visible: boolean): void {
    if (this.disposed || this.readySeen || this.silenced) return;
    if (visible) {
      if (this.visibleSince === undefined) this.shown();
    } else {
      this.visibleSince = undefined;
      this.clear();
    }
  }

  /** The page said `ready` (only the first one counts). */
  ready(): void {
    if (this.disposed || this.readySeen || this.silenced) return;
    this.readySeen = true;
    const slow = this.visibleSince !== undefined && this.now() - this.visibleSince > READY_SLOW_MS;
    this.clear();
    safely(() => this.hooks.ready?.(slow));
    if (this.second === 'armed') {
      this.second = 'spent';
      safely(() => this.hooks.reloadReady?.());
      return;
    }
    if (this.noReadyShownAt === undefined || this.replaced) return;
    const sinceShown = this.now() - this.noReadyShownAt;
    const range: LateReadyRange = sinceShown >= READY_LATE_LONG_MS ? 'over60s' : '30to60s';
    safely(() => this.hooks.lateReady?.(range));
  }

  /**
   * The page was replaced by a new one (Reload on the no-ready notification
   * or the crash screen, or a panel that does not keep its page was hidden):
   * the `ready` that follows is the new page's, not a late one from the page
   * that was reported.
   */
  reloaded(): void {
    if (this.timedOut && !this.readySeen) this.replaced = true;
  }

  /**
   * The user pressed Reload (on the no-ready notification or the crash
   * screen) and the panel got a new page (#442). Before `noReady()` the 30 s
   * start again for the new page, so a page that just loaded is not reported
   * for the old one's time. After it, the new page gets one watch of its own
   * ({@link ReadyWatchHooks.reloadNoReady} and its siblings); once that has
   * reported, a further Reload is not watched. Nothing after a ready.
   */
  retried(): void {
    if (this.disposed || this.readySeen || this.silenced) return;
    if (!this.timedOut) {
      // The first watch, started again from now for the new page.
      this.clear();
      if (this.visibleSince !== undefined) this.shown();
      return;
    }
    this.replaced = true;
    if (this.second !== 'off') return;
    this.second = 'armed';
    if (this.visibleSince !== undefined) this.shown();
  }

  /**
   * The panel shows a page that has no script and so can never say ready
   * (the static "ERD Studio was updated" page, #442). It is not a failed open:
   * the watch stops, and nothing is reported for this panel from now on.
   */
  scriptless(): void {
    this.silenced = true;
    this.clear();
  }

  /** How long ago the panel was last shown, on this watch's clock; undefined while it is hidden. */
  msSinceShown(): number | undefined {
    return this.visibleSince === undefined ? undefined : this.now() - this.visibleSince;
  }

  /** Whether the page has said `ready`. */
  get isReady(): boolean {
    return this.readySeen;
  }

  /**
   * The panel closed. A page that was reported as not ready, never said ready
   * and was not replaced went away blank (#364): `closedBlank` is told once,
   * with how long after the show that ran out.
   */
  dispose(): void {
    if (!this.disposed && !this.silenced && this.second === 'armed' && !this.readySeen) {
      safely(() => this.hooks.reloadClosed?.());
    } else if (!this.disposed && !this.silenced && this.timedOut && !this.readySeen && !this.replaced) {
      const sinceShown = this.now() - this.noReadyShownAt!;
      const range: LateReadyRange = sinceShown >= READY_LATE_LONG_MS ? 'over60s' : '30to60s';
      safely(() => this.hooks.closedBlank?.(range));
    }
    this.disposed = true;
    this.clear();
  }

  /** Whether `noReady()` has been reported. */
  private get timedOut(): boolean {
    return this.noReadyShownAt !== undefined;
  }

  private shown(): void {
    const shownAt = this.now();
    this.visibleSince = shownAt;
    this.clear();
    if (this.silenced) return;
    if (this.second === 'armed') {
      this.armSecond();
      return;
    }
    if (this.timedOut) return;
    const armedAt = this.elapsed();
    const timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.readySeen || this.timedOut) return;
      this.noReadyShownAt = shownAt;
      safely(() => this.hooks.noReady());
      if (this.elapsed() - armedAt >= READY_TIMEOUT_MS + NO_READY_HOST_HELD_MS) {
        safely(() => this.hooks.noReadyHostHeld?.());
      }
    }, READY_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    this.timer = timer;
  }

  /** The second watch's 30 s, timed from this show like the first. */
  private armSecond(): void {
    const timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.readySeen || this.silenced || this.second !== 'armed') return;
      this.second = 'spent';
      safely(() => this.hooks.reloadNoReady?.());
    }, READY_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    this.timer = timer;
  }

  private clear(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // Telemetry never breaks a panel.
  }
}
