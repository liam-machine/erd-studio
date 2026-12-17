/**
 * How long this page took to start, on its own clock: when the script bundle
 * began to run (esbuild's banner sets `__erdScriptStartMs` as the bundle's
 * first statement) and now, as the page says ready. Sent with the page's
 * first `ready` so the host can tell a bundle slow to load, a page slow to
 * mount and a wait outside the page apart (`slowOpenFeatures`). Undefined
 * where there is no banner (tests) or no clock.
 */
import type { ReadyTiming } from '../../src/types/messages';

export function pageTiming(): ReadyTiming | undefined {
  try {
    const start = (globalThis as { __erdScriptStartMs?: unknown }).__erdScriptStartMs;
    if (typeof start !== 'number' || !Number.isFinite(start)) return undefined;
    return { scriptMs: start, readyMs: Math.max(start, performance.now()) };
  } catch {
    return undefined;
  }
}
