/**
 * What the host says while a diagram opens (`loading`, host → webview), as
 * the loading screen shows it. Pure: no React, no VS Code.
 *
 * A message without `step`, `done` or `total` means what it meant before
 * they existed: the table count and the dbt line, each message replacing the
 * last (so a second `loading` without a step never leaves an old step on
 * screen). A message with a `step` keeps the table count of the one before
 * when it carries none, so the first line does not flick back to "Loading
 * diagram…" while the open works through its steps, and keeps the dbt line
 * the same way (`reading`): reading the relationships or table files says
 * what the open does while that step's own work runs, and once its count is
 * complete (`done` = `total`) the screen goes back to the dbt line if dbt's
 * files are still to read (`activeStep`). `drawing` comes after dbt's files,
 * so it ends the dbt line.
 */

import type { LoadingMessage, LoadingStep } from '../../src/types/messages';

export interface HostLoading {
  /** How many tables the diagram shows, when the host has counted them. */
  tables?: number;
  /** The open reads the dbt project's files first (#371). */
  reading?: 'dbt';
  /** What the open is doing now. */
  step?: LoadingStep;
  /** Files read so far in this step, with `total`: both or neither, `done` ≤ `total`. */
  done?: number;
  total?: number;
}

const STEPS: readonly LoadingStep[] = ['relationships', 'tables', 'drawing'];

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** The next loading state from a `loading` message's payload and the state before it. */
export function nextHostLoading(payload: LoadingMessage['payload'] | undefined, previous: HostLoading | null): HostLoading {
  const next: HostLoading = {};
  if (typeof payload?.tables === 'number') next.tables = payload.tables;
  if (payload?.reading === 'dbt') next.reading = 'dbt';
  const step = payload?.step;
  if (step !== undefined && STEPS.includes(step)) {
    next.step = step;
    if (next.tables === undefined && previous?.tables !== undefined) next.tables = previous.tables;
    // The dbt line carries on under a reading step; drawing is after dbt's files.
    if (step === 'drawing') delete next.reading;
    else if (previous?.reading === 'dbt') next.reading = 'dbt';
    if (isCount(payload?.done) && isCount(payload?.total) && payload.total > 0) {
      next.total = Math.floor(payload.total);
      next.done = Math.min(Math.floor(payload.done), next.total);
    }
  }
  return next;
}

/** Line 1: today's text. */
export function loadingTitle(loading: HostLoading | null): string {
  const tables = loading?.tables;
  return tables !== undefined && tables > 0
    ? `Loading ${tables.toLocaleString()} ${tables === 1 ? 'table' : 'tables'}…`
    : 'Loading diagram…';
}

const STEP_WORDS: Record<LoadingStep, string> = {
  relationships: 'Reading relationship files',
  tables: 'Reading table files',
  drawing: 'Drawing the diagram',
};

/**
 * The step line 2 and the bar show: the last step, unless it is a reading
 * step whose count is complete while dbt's files are still to read (the
 * dbt line then, as the open has moved on to them). Undefined: no step.
 */
export function activeStep(loading: HostLoading | null): LoadingStep | undefined {
  const step = loading?.step;
  if (step === undefined) return undefined;
  const finished = loading!.total !== undefined && loading!.done !== undefined && loading!.done >= loading!.total;
  return step !== 'drawing' && finished && loading!.reading === 'dbt' ? undefined : step;
}

/**
 * Line 2, in two parts: the words (what a screen reader hears, once per
 * step) and, when the step has one, the count after them ("Reading table files"
 * + ": 12 of 36"), which changes as the step runs. Without a count the line
 * is the words and "…". `null` when there is nothing to say.
 */
export function loadingStepLine(loading: HostLoading | null): { words: string; count?: string } | null {
  const step = activeStep(loading);
  if (step) {
    const words = STEP_WORDS[step];
    return loading!.total !== undefined && loading!.done !== undefined
      ? { words, count: `: ${loading!.done.toLocaleString()} of ${loading!.total.toLocaleString()}` }
      : { words };
  }
  if (loading?.reading === 'dbt') return { words: 'Reading your dbt project\'s files' };
  return null;
}

/** "8 seconds so far", "1 minute so far", "2 minutes 5 seconds so far". */
export function elapsedLine(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  const part = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (minutes === 0) return `${part(rest, 'second')} so far`;
  return rest === 0 ? `${part(minutes, 'minute')} so far` : `${part(minutes, 'minute')} ${part(rest, 'second')} so far`;
}

/**
 * Shown after about 10 seconds. True of the code (checked 2026-12): the
 * host keeps every table and relationships file it has read in memory for
 * the window (`TableLibraryService`'s caches, checked against each file's
 * mtime + size; the dbt project's manifest and schema yml likewise), and
 * reads the rest of the library in the background after the first open
 * (`LibraryWarmUp`), so a later open re-reads only files that changed.
 */
export const LOADING_PATIENCE_LINE =
  'The first diagram you open in a window can take a while, because ERD Studio reads your project\'s files first. Diagrams you open after it are usually quicker.';
