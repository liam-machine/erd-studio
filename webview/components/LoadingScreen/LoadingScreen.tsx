/**
 * LoadingScreen — what the canvas shows while a diagram opens, until the
 * diagram (or the error page) takes its place.
 *
 * - The spinner shows at once. The page's HTML carries this screen's first
 *   state as static markup (`SemanticEditorProvider.getHtmlForWebview`), so
 *   it is on screen before the script bundle has run; React's first render
 *   is the same markup, and the spinner keeps its turn across the handover
 *   (and when the screen moves over the arrived diagram, App's LoadingCover).
 * - Nothing else shows for the first {@link LOADING_QUIET_MS}: a quick open
 *   is a spinner and then the diagram, no text flashing past.
 * - Line 1 is the table count ("Loading 36 tables…"), line 2 what the open is
 *   doing (a `step`, or the dbt line), with a bar under it: filled as far as
 *   the step's `done` of `total`, or moving when the step has no count.
 * - From {@link LOADING_ELAPSED_MS}: how long it has been, counted here, each
 *   second. From {@link LOADING_PATIENCE_MS}: one line on why the first open
 *   takes longest.
 * - Before this component runs (the page's static markup, its script not yet
 *   running), the stylesheet alone shows "Still opening. …" after 10 s
 *   (LoadingScreen.css, `loading-screen-still-opening`).
 *
 * Nothing moves as lines appear: the spinner and the two lines keep their
 * places from the first frame (line 2's room is held), and everything after
 * them hangs below, out of the centring.
 *
 * Screen readers hear line 1 and the words of line 2 (`role="status"`), and
 * the 10 s line once; the count, the bar's value and the seconds are there
 * to read but never announced as they change.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import './LoadingScreen.css';
import {
  LOADING_PATIENCE_LINE,
  activeStep,
  elapsedLine,
  loadingStepLine,
  loadingTitle,
  type HostLoading,
} from '../../lib/hostLoading';

/** Until then, only the spinner. */
export const LOADING_QUIET_MS = 300;
/** From then, "N seconds so far". */
export const LOADING_ELAPSED_MS = 2_000;
/** From then, the line on why the first open takes longest. */
export const LOADING_PATIENCE_MS = 10_000;

export interface LoadingScreenProps {
  /** The host's last `loading` message, or `null` before the first. */
  loading: HostLoading | null;
  /** When this wait began, on `now`'s clock: the page's start (0) for the first open, a Retry's click after it. */
  startedAt: number;
  /** The clock (tests). Default `performance.now()`: milliseconds since the page started. */
  now?: () => number;
  /** Over the canvas (the diagram has arrived and is being drawn), rather than the whole page. */
  cover?: boolean;
}

const pageClock = (): number => performance.now();

/**
 * Where every spinner's turn starts on the page's timeline, so all of them
 * are in step: the page's own spinner's (the HTML's, drawn before this bundle
 * ran, read as the bundle runs, before React replaces it), else the
 * timeline's start. React's spinner takes the same start when it mounts, on
 * the page and again over the canvas, so the turn carries on instead of
 * jumping back to the top. Absent without Web Animations (tests).
 */
const spinnerEpoch: CSSNumberish = (() => {
  try {
    const spinner = typeof document === 'undefined' ? null : document.querySelector('#root .editor-message__spinner');
    return spinner?.getAnimations?.()[0]?.startTime ?? 0;
  } catch {
    return 0;
  }
})();

/** Milliseconds since `startedAt`, re-rendered at the moments the screen changes: the quiet period's end, then each whole second. */
function useElapsedMs(startedAt: number, now: () => number): number {
  const [, setTick] = useState(0);
  const elapsed = Math.max(0, now() - startedAt);
  useEffect(() => {
    const wait = elapsed < LOADING_QUIET_MS ? LOADING_QUIET_MS - elapsed : 1000 - (elapsed % 1000);
    const timer = setTimeout(() => setTick((t) => t + 1), Math.max(1, Math.ceil(wait)));
    return () => clearTimeout(timer);
  });
  return elapsed;
}

export function LoadingScreen({ loading, startedAt, now = pageClock, cover = false }: LoadingScreenProps) {
  const elapsed = useElapsedMs(startedAt, now);
  const spinnerRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    try {
      const turn = spinnerRef.current?.getAnimations?.()[0];
      if (turn) turn.startTime = spinnerEpoch;
    } catch {
      // A fresh turn is fine.
    }
  }, []);

  const quiet = elapsed < LOADING_QUIET_MS;
  const step = loadingStepLine(loading);
  // The step on screen (a finished reading step gives way to the dbt line): the bar shows only for it.
  const shownStep = activeStep(loading);
  const determinate = shownStep !== undefined && loading?.done !== undefined && loading.total !== undefined;
  const showElapsed = elapsed >= LOADING_ELAPSED_MS;
  const showPatience = elapsed >= LOADING_PATIENCE_MS;

  return (
    <div className={`editor-message loading-screen${cover ? ' loading-screen--cover' : ''}${quiet ? ' loading-screen--quiet' : ''}`}>
      <div className="loading-screen__main">
        <span ref={spinnerRef} className="editor-message__spinner" aria-hidden="true" />
        <div className="loading-screen__lines" role="status" aria-live="polite">
          <p className="loading-screen__title">{loadingTitle(loading)}</p>
          <p className="loading-screen__step">
            {step && (step.count === undefined ? `${step.words}…` : step.words)}
            {step?.count !== undefined && <span aria-hidden="true">{step.count}</span>}
          </p>
        </div>
        <div className="loading-screen__more">
          <div className="loading-screen__bar-slot">
            {shownStep !== undefined && (
              <div
                className={`loading-screen__bar${determinate ? '' : ' loading-screen__bar--indeterminate'}`}
                role="progressbar"
                aria-label={step?.words}
                {...(determinate
                  ? {
                    'aria-valuemin': 0,
                    'aria-valuemax': loading!.total,
                    'aria-valuenow': loading!.done,
                    'aria-valuetext': `${loading!.done} of ${loading!.total}`,
                  }
                  : {})}
              >
                <div
                  className="loading-screen__bar-fill"
                  style={determinate ? { width: `${(100 * loading!.done!) / loading!.total!}%` } : undefined}
                />
              </div>
            )}
          </div>
          <p className="loading-screen__elapsed">{showElapsed ? elapsedLine(elapsed / 1000) : ''}</p>
          <p className="loading-screen__patience" aria-live="polite">{showPatience ? LOADING_PATIENCE_LINE : ''}</p>
        </div>
      </div>
    </div>
  );
}
