/**
 * `ready`'s optional timing (#442 follow-up): the page's own start, checked
 * before the host reads it, and sent only with the page's first ready.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { CANVAS_PAINTED_MAX_MS, validateReadyTiming } from '../../src/providers/payloadValidation';
import { pageTiming } from '../../webview/lib/pageTiming';

describe('validateReadyTiming', () => {
  it('takes two times on the page\'s clock, the script\'s start no later than the ready', () => {
    expect(validateReadyTiming({ scriptMs: 0, readyMs: 0 })).toBe(true);
    expect(validateReadyTiming({ scriptMs: 120.5, readyMs: 900.25 })).toBe(true);
    expect(validateReadyTiming({ scriptMs: CANVAS_PAINTED_MAX_MS, readyMs: CANVAS_PAINTED_MAX_MS })).toBe(true);
  });

  it('refuses anything else', () => {
    for (const bad of [
      undefined, null, 5, 'x', [], {}, { scriptMs: 1 }, { readyMs: 1 },
      { scriptMs: -1, readyMs: 5 }, { scriptMs: 5, readyMs: 4 }, { scriptMs: '1', readyMs: 2 },
      { scriptMs: 1, readyMs: Number.NaN }, { scriptMs: 1, readyMs: Number.POSITIVE_INFINITY },
      { scriptMs: 1, readyMs: CANVAS_PAINTED_MAX_MS + 1 },
    ]) expect(validateReadyTiming(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe('pageTiming', () => {
  afterEach(() => {
    delete (globalThis as { __erdScriptStartMs?: unknown }).__erdScriptStartMs;
  });

  it('is undefined without the bundle\'s banner, and the two times with it', () => {
    expect(pageTiming()).toBeUndefined();
    (globalThis as { __erdScriptStartMs?: unknown }).__erdScriptStartMs = 0;
    const timing = pageTiming();
    expect(timing && validateReadyTiming(timing)).toBe(true);
    expect(timing!.scriptMs).toBe(0);
  });
});
