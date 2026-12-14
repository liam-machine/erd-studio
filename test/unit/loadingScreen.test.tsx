// @vitest-environment jsdom
/**
 * The loading screen a diagram shows while it opens (LoadingScreen, and the
 * host's `loading` message as it reads it, `webview/lib/hostLoading.ts`):
 * the spinner alone for a quick open, the table count, the step with its
 * bar (filled with a count, moving without one), the seconds from 2 s, the
 * line on the first open from 10 s, and an older host's messages (no
 * `step`) shown exactly as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { act, cleanup, render, screen } from '@testing-library/react';

import {
  LOADING_ELAPSED_MS,
  LOADING_PATIENCE_MS,
  LOADING_QUIET_MS,
  LoadingScreen,
} from '../../webview/components/LoadingScreen/LoadingScreen';
import {
  LOADING_PATIENCE_LINE,
  elapsedLine,
  loadingStepLine,
  activeStep,
  loadingTitle,
  nextHostLoading,
  type HostLoading,
} from '../../webview/lib/hostLoading';

let clock = 0;
const now = () => clock;
/** Move the page's clock and its timers together. */
function advance(ms: number) {
  act(() => {
    clock += ms;
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  clock = 0;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const root = (container: HTMLElement) => container.querySelector('.loading-screen') as HTMLElement;
const quiet = (container: HTMLElement) => root(container).classList.contains('loading-screen--quiet');
const stepLine = (container: HTMLElement) => container.querySelector('.loading-screen__step') as HTMLElement;
const elapsed = (container: HTMLElement) => container.querySelector('.loading-screen__elapsed')!.textContent;
const patience = (container: HTMLElement) => container.querySelector('.loading-screen__patience')!.textContent;

function show(loading: HostLoading | null, startedAt = 0) {
  return render(<LoadingScreen loading={loading} startedAt={startedAt} now={now} />);
}

describe('LoadingScreen', () => {
  it('bare: the spinner alone for the first 300 ms, then "Loading diagram…"; every line already in place', () => {
    const { container } = show(null);
    expect(container.querySelector('.editor-message__spinner')?.getAttribute('aria-hidden')).toBe('true');
    expect(quiet(container)).toBe(true);
    // The lines are there from the first frame (their room held), just unseen.
    expect(screen.getByText('Loading diagram…')).toBeTruthy();
    expect(stepLine(container).textContent).toBe('');
    expect(container.querySelector('.loading-screen__bar-slot')).not.toBeNull();
    advance(LOADING_QUIET_MS - 1);
    expect(quiet(container)).toBe(true);
    advance(1);
    expect(quiet(container)).toBe(false);
    expect(screen.getByRole('status').textContent).toBe('Loading diagram…');
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
  });

  it('a page that took longer than 300 ms to start shows its lines on the first render', () => {
    clock = 700;
    const { container } = show(null);
    expect(quiet(container)).toBe(false);
  });

  it('the table count, as before', () => {
    show({ tables: 1100 });
    expect(screen.getByText(`Loading ${(1100).toLocaleString()} tables…`)).toBeTruthy();
    cleanup();
    show({ tables: 1 });
    expect(screen.getByText('Loading 1 table…')).toBeTruthy();
    cleanup();
    show({ tables: 0 });
    expect(screen.getByText('Loading diagram…')).toBeTruthy();
  });

  it('the dbt line of an older host, with no bar', () => {
    const { container } = show({ tables: 40, reading: 'dbt' });
    expect(stepLine(container).textContent).toBe('Reading your dbt project\'s files…');
    expect(screen.getByText('Reading your dbt project\'s files…')).toBeTruthy();
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
  });

  it.each([
    ['relationships', 'Reading relationship files'],
    ['tables', 'Reading table files'],
    ['drawing', 'Drawing the diagram'],
  ] as const)('step %s without a count: "%s…" and a moving bar', (step, words) => {
    const { container } = show({ tables: 36, step });
    expect(stepLine(container).textContent).toBe(`${words}…`);
    const bar = screen.getByRole('progressbar');
    expect(bar.classList.contains('loading-screen__bar--indeterminate')).toBe(true);
    expect(bar.getAttribute('aria-label')).toBe(words);
    // Indeterminate: no value at all.
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(bar.hasAttribute('aria-valuemax')).toBe(false);
  });

  it('a step with a count: "Reading table files: 12 of 36" and a bar filled that far', () => {
    const { container } = show({ tables: 36, step: 'tables', done: 12, total: 36 });
    expect(stepLine(container).textContent).toBe('Reading table files: 12 of 36');
    const bar = screen.getByRole('progressbar');
    expect(bar.classList.contains('loading-screen__bar--indeterminate')).toBe(false);
    expect(bar.getAttribute('aria-valuenow')).toBe('12');
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('36');
    expect(bar.getAttribute('aria-valuetext')).toBe('12 of 36');
    expect((container.querySelector('.loading-screen__bar-fill') as HTMLElement).style.width).toBe(`${(100 * 12) / 36}%`);
  });

  it('screen readers hear the step\'s words, never its count: the count is outside the live region\'s spoken text', () => {
    const { container, rerender } = show({ tables: 36, step: 'tables', done: 12, total: 36 });
    const status = screen.getByRole('status');
    const hidden = status.querySelector('[aria-hidden="true"]');
    expect(hidden?.textContent).toBe(': 12 of 36');
    rerender(<LoadingScreen loading={{ tables: 36, step: 'tables', done: 13, total: 36 }} startedAt={0} now={now} />);
    expect(status.querySelector('[aria-hidden="true"]')?.textContent).toBe(': 13 of 36');
    // The seconds and the bar are outside every live region.
    expect(container.querySelector('.loading-screen__elapsed')?.closest('[aria-live]')).toBeNull();
    expect(screen.getByRole('progressbar').closest('[aria-live]')).toBeNull();
  });

  it('the seconds show from 2 s and count each second; the line on the first open from 10 s', () => {
    const { container } = show({ tables: 6 });
    advance(LOADING_ELAPSED_MS - 1);
    expect(elapsed(container)).toBe('');
    advance(1);
    expect(elapsed(container)).toBe('2 seconds so far');
    advance(1000);
    expect(elapsed(container)).toBe('3 seconds so far');
    advance(5000);
    expect(elapsed(container)).toBe('8 seconds so far');
    expect(patience(container)).toBe('');
    advance(LOADING_PATIENCE_MS - 8000 - 1);
    expect(patience(container)).toBe('');
    advance(1);
    expect(elapsed(container)).toBe('10 seconds so far');
    expect(patience(container)).toBe(LOADING_PATIENCE_LINE);
    // Said once: the live region holding it does not change again.
    advance(5000);
    expect(patience(container)).toBe(LOADING_PATIENCE_LINE);
    expect(elapsed(container)).toBe('15 seconds so far');
  });

  it('counts from when the wait began (a Retry), not from the page\'s start', () => {
    clock = 60_000;
    const { container } = show(null, 60_000);
    expect(quiet(container)).toBe(true);
    advance(LOADING_ELAPSED_MS);
    expect(elapsed(container)).toBe('2 seconds so far');
  });

  it('reduced motion: the spinner breathes instead of turning, and a step without a count is a still bar', () => {
    const appCss = fs.readFileSync(path.resolve(__dirname, '../../webview/App.css'), 'utf8');
    const screenCss = fs.readFileSync(path.resolve(__dirname, '../../webview/components/LoadingScreen/LoadingScreen.css'), 'utf8');
    const reduced = (css: string) => css.split('@media (prefers-reduced-motion: reduce)').slice(1).join('\n');
    expect(reduced(appCss)).toMatch(/\.editor-message__spinner\s*\{\s*animation:\s*editor-message-breathe/);
    expect(reduced(screenCss)).toMatch(/\.loading-screen__bar--indeterminate \.loading-screen__bar-fill\s*\{[^}]*animation:\s*none/);
  });

  it('a counted bar is drawn where its number says: no transition eases its width (#396)', () => {
    // An eased width restarts at each count and, while the page is busy, falls far behind the number.
    const css = fs.readFileSync(path.resolve(__dirname, '../../webview/components/LoadingScreen/LoadingScreen.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/\.loading-screen__bar-fill|\.loading-screen__bar\b/.test(selector)) continue;
      expect(body, selector.trim()).not.toMatch(/transition(-property)?\s*:[^;]*(width|all)/);
      expect(body, selector.trim()).not.toMatch(/transition\s*:\s*[^;]*var\(--duration/);
    }
  });

  it('colours come only from the theme\'s custom properties', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../webview/components/LoadingScreen/LoadingScreen.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    for (const [, value] of css.matchAll(/(?:^|[;{\s])(?:color|background|background-color|border-color)\s*:\s*([^;]+);/g)) {
      expect(value.trim()).toMatch(/^var\(--/);
    }
  });
});

describe('the host\'s loading message, read (nextHostLoading)', () => {
  it('a message without the new fields means what it always meant: it replaces the last', () => {
    expect(nextHostLoading({}, null)).toEqual({});
    expect(nextHostLoading({ tables: 40, reading: 'dbt' }, {})).toEqual({ tables: 40, reading: 'dbt' });
    expect(nextHostLoading({ tables: 40 }, { tables: 40, reading: 'dbt' })).toEqual({ tables: 40 });
    expect(nextHostLoading({}, { tables: 40 })).toEqual({});
    expect(nextHostLoading({ tables: 40, reading: 'catalog' } as never, null)).toEqual({ tables: 40 });
  });

  it('a step keeps the count of tables from the message before when it carries none', () => {
    expect(nextHostLoading({ step: 'relationships' }, { tables: 2202 })).toEqual({ tables: 2202, step: 'relationships' });
    expect(nextHostLoading({ step: 'tables', tables: 6 }, { tables: 2202 })).toEqual({ tables: 6, step: 'tables' });
  });

  it('done and total come as a pair, whole, with done no more than total', () => {
    expect(nextHostLoading({ step: 'tables', done: 3, total: 10 }, null)).toEqual({ step: 'tables', done: 3, total: 10 });
    expect(nextHostLoading({ step: 'tables', done: 3 }, null)).toEqual({ step: 'tables' });
    expect(nextHostLoading({ step: 'tables', total: 10 }, null)).toEqual({ step: 'tables' });
    expect(nextHostLoading({ step: 'tables', done: 12, total: 10 }, null)).toEqual({ step: 'tables', done: 10, total: 10 });
    expect(nextHostLoading({ step: 'tables', done: 1, total: 0 }, null)).toEqual({ step: 'tables' });
    expect(nextHostLoading({ step: 'tables', done: -1, total: 10 }, null)).toEqual({ step: 'tables' });
    expect(nextHostLoading({ step: 'tables', done: Number.NaN, total: 10 }, null)).toEqual({ step: 'tables' });
    // Without a step, a count means nothing.
    expect(nextHostLoading({ done: 3, total: 10 }, null)).toEqual({});
  });

  it('the dbt line carries on under a reading step, and drawing ends it', () => {
    const dbt = { tables: 6, reading: 'dbt' as const };
    expect(nextHostLoading({ step: 'relationships', done: 0, total: 1 }, dbt)).toEqual({ tables: 6, reading: 'dbt', step: 'relationships', done: 0, total: 1 });
    const tables = nextHostLoading({ tables: 6, step: 'tables', done: 2, total: 6 }, nextHostLoading({ step: 'relationships', done: 1, total: 1 }, dbt));
    expect(tables).toEqual({ tables: 6, reading: 'dbt', step: 'tables', done: 2, total: 6 });
    expect(nextHostLoading({ step: 'drawing' }, tables)).toEqual({ tables: 6, step: 'drawing' });
    // A message without a step replaces everything: no old step stays.
    expect(nextHostLoading({ tables: 6 }, tables)).toEqual({ tables: 6 });
    expect(nextHostLoading({}, tables)).toEqual({});
  });

  it('a reading step shows while its count runs; complete, it gives way to the dbt line when dbt\'s files are still to read', () => {
    expect(activeStep(null)).toBeUndefined();
    expect(activeStep({ reading: 'dbt' })).toBeUndefined();
    expect(activeStep({ reading: 'dbt', step: 'tables', done: 5, total: 6 })).toBe('tables');
    expect(activeStep({ reading: 'dbt', step: 'tables', done: 6, total: 6 })).toBeUndefined();
    expect(loadingStepLine({ reading: 'dbt', step: 'relationships', done: 1, total: 1 })).toEqual({ words: 'Reading your dbt project\'s files' });
    // Without dbt to read, a complete step stays until the next message.
    expect(activeStep({ step: 'tables', done: 6, total: 6 })).toBe('tables');
    // A step without a count runs until the next message.
    expect(activeStep({ reading: 'dbt', step: 'tables' })).toBe('tables');
    expect(activeStep({ step: 'drawing' })).toBe('drawing');
  });

  it('an unknown step is ignored', () => {
    expect(nextHostLoading({ tables: 5, step: 'catalog' } as never, null)).toEqual({ tables: 5 });
  });

  it('the lines', () => {
    expect(loadingTitle(null)).toBe('Loading diagram…');
    expect(loadingStepLine(null)).toBeNull();
    expect(loadingStepLine({ tables: 3 })).toBeNull();
    // A step says what the open is doing now, in place of the dbt line.
    expect(loadingStepLine({ reading: 'dbt', step: 'drawing' })).toEqual({ words: 'Drawing the diagram' });
    expect(loadingStepLine({ step: 'relationships', done: 1200, total: 2202 })).toEqual({
      words: 'Reading relationship files',
      count: `: ${(1200).toLocaleString()} of ${(2202).toLocaleString()}`,
    });
  });

  it('the seconds, in plain words', () => {
    expect(elapsedLine(1)).toBe('1 second so far');
    expect(elapsedLine(2.9)).toBe('2 seconds so far');
    expect(elapsedLine(60)).toBe('1 minute so far');
    expect(elapsedLine(61)).toBe('1 minute 1 second so far');
    expect(elapsedLine(125)).toBe('2 minutes 5 seconds so far');
  });
});
