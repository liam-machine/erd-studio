/**
 * Time budgets for opening a small diagram beside a big layer (the shape of
 * `largeLibraryOpenFixture.ts`: 2,100 tables, one relationships file of
 * 31,000 Refs, hub tables thousands of others point at). A secondary guard:
 * the counts in `largeLibraryOpen.test.ts` are the primary one. A time over
 * its budget is printed; the test fails above three times the budget (eight
 * on CI), which the regressions it guards against (parsing the big file, or
 * reading every table that points at a hub) exceed many times over: before
 * the fix the small diagram took about 2 s and the hub diagram about 3 s on
 * a laptop, one stall each. `DBML_PERF_LOG=1` prints every time.
 * In `TIMING_TEST_FILES`: it asserts how long CPU work takes.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';

import { _resetMockWorkspace } from '../__mocks__/vscode';
import { buildLargeLibraryProvider, openCanvas, writeLargeLibrary, type LargeLibrary } from './largeLibraryOpenFixture';

const MARGIN = process.env.CI ? 8 : 3;

let lib: LargeLibrary;

beforeAll(() => {
  lib = writeLargeLibrary();
}, 120_000);

afterAll(() => {
  fs.rmSync(lib.root, { recursive: true, force: true });
});

beforeEach(() => {
  _resetMockWorkspace();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The longest the event loop went without turning while `fn` ran (sampled every 2 ms), and how long `fn` took. */
async function stalls(fn: () => Promise<unknown>): Promise<{ ms: number; longestStallMs: number }> {
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 2);
  const start = performance.now();
  try {
    await fn();
  } finally {
    clearInterval(timer);
  }
  longest = Math.max(longest, performance.now() - last);
  return { ms: performance.now() - start, longestStallMs: longest };
}

function within(label: string, budgetMs: number, elapsed: number): void {
  if (elapsed > budgetMs || process.env.DBML_PERF_LOG) {
    process.stderr.write(`[largeLibraryOpen] ${label}: ${elapsed.toFixed(0)} ms, budget ${budgetMs} ms (fails above ${MARGIN}×)\n`);
  }
  expect(elapsed, `${label} took ${elapsed.toFixed(0)} ms (budget ${budgetMs} ms, ${MARGIN}× margin)`).toBeLessThanOrEqual(budgetMs * MARGIN);
}

describe('opening a diagram beside a 31,000-Ref layer', () => {
  it('the unrelated small diagram: open and the work after it, and the longest stall, stay small', async () => {
    const { provider } = buildLargeLibraryProvider(lib.root);
    const run = await stalls(() => openCanvas(provider, lib.smallDiagram));
    within('small diagram, cold open through the after-paint work', 400, run.ms);
    within('small diagram, longest stall', 250, run.longestStallMs);
  }, 120_000);

  it('a diagram showing a hub table: no stall in proportion to the hub\'s thousands of inbound Refs', async () => {
    const { provider } = buildLargeLibraryProvider(lib.root);
    const run = await stalls(() => openCanvas(provider, lib.bigDiagram));
    // Most of it is the one relationships file this diagram needs, parsed once.
    within('hub diagram, cold open through the after-paint work', 700, run.ms);
    within('hub diagram, longest stall', 600, run.longestStallMs);
  }, 120_000);
});
