/**
 * Spans: what ERD Studio was doing, and for how long, in the log.
 *
 * A span is one named piece of work (an open, an edit, a refresh, a tree
 * render, a library read). It is logged when it ends, as one line with its
 * steps and counts, and while it is open the host-lag monitor
 * (`hostLag.ts`) can name it when the extension host stops answering. So a
 * pasted log says which work held the host, without a profiler.
 *
 * - A span below the log level that shows builds no text at all
 *   (`logLevelEnabled`), so `debug` and `trace` spans cost two clock reads at
 *   the default level.
 * - A span's line holds names, paths, counts and milliseconds only: never a
 *   parser message and never a cell value (the sample-rows rule, D37).
 * - No `vscode` import: the CLI bundles services that open spans.
 *
 * Nothing here reaches telemetry (`test/unit/loggerBoundary.test.ts`) but a
 * span's {@link SpanGroup}: a fixed word saying which kind of work it was, never
 * its name (which may hold a path).
 */
import { logLevelEnabled, type Logger } from './logger';

export type SpanLevel = 'info' | 'debug' | 'trace';

/**
 * Which kind of work a span is, for the count of what held the extension host
 * (#450): opening or redrawing a diagram, an edit, reading the table library,
 * dbt's schema yml files, its manifest, its catalog, checking or writing
 * selectors.yml, handling a file change, the side panel's trees, anything else.
 */
export type SpanGroup =
  | 'open' | 'edit' | 'library' | 'dbtYml' | 'manifest' | 'catalog' | 'selectors' | 'watcher' | 'sidePanel' | 'other';

export interface SpanOptions {
  /** Which kind of work it is ({@link SpanGroup}). Default `other`. */
  group?: SpanGroup;
  /** The level the span's closing line is logged at. Default `debug`. */
  level?: SpanLevel;
  /** A span that took at least this long is logged at `info` whatever its level. Default 1000 ms. */
  slowMs?: number;
  /** What started the work (`watcher`, `focus`, `user`, …), shown in the line. */
  trigger?: string;
  /**
   * A span that took less than this is forgotten when it ends: no line, and
   * not remembered for the host-lag monitor (as {@link timedSync} below
   * {@link TIMED_QUIET_MS}). For spans around frequent work (each canvas
   * message), so short ones cannot push the work that held the host out of
   * what the monitor remembers. Default 0: every span is remembered.
   */
  quietMs?: number;
  now?: () => number;
}

export interface Span {
  readonly name: string;
  /** Start a step, ending the one before. */
  step(name: string): void;
  /** Add to a named count shown in the closing line (`files read`, `bytes`, …). */
  count(name: string, n?: number): void;
  /** End the span and log it. Safe to call twice (the second call does nothing). Returns the total ms. */
  end(outcome?: string): number;
}

interface LiveSpan {
  name: string;
  group: SpanGroup;
  startedAt: number;
  endedAt?: number;
  step?: string;
}

/**
 * The file system's share: how many times the library asked the disk about a
 * file or folder (a `stat`, a listing) and how long the disk took to answer,
 * since the process started. A span's line and the host-lag line say the
 * difference over their own time, so a log shows a slow disk (a synced or
 * network folder, a file-scanning security product) for what it is: the same
 * count as on a fast machine, and a hundred times the milliseconds.
 */
const fsTotals = { checks: 0, ms: 0 };

/** Run one question to the disk (`statSync`, `readdirSync`) and count it. Two clock reads. */
export function fsCheck<T>(ask: () => T): T {
  const startedAt = clock();
  try {
    return ask();
  } finally {
    fsTotals.checks++;
    fsTotals.ms += clock() - startedAt;
  }
}

/** `2210 file checks so far, 0.05 ms each`: how quick this disk answers, for the log. */
export function diskSpeedLine(): string {
  return `${fsTotals.checks} file check(s) so far took ${formatMs(fsTotals.ms)}, ${(fsTotals.ms / Math.max(1, fsTotals.checks)).toFixed(2)} ms each` +
    ' (well under 0.2 ms each on a local disk; much more points at a synced or network folder, or a security product scanning each file)';
}

/** The totals so far (a copy). */
export function fsChecksSoFar(): { checks: number; ms: number } {
  return { ...fsTotals };
}

/** ` 40112 file checks took 31.2 s` for the checks since `before`, or '' when they took under 50 ms. */
export function fsChecksSince(before: { checks: number; ms: number }): string {
  const checks = fsTotals.checks - before.checks;
  const ms = fsTotals.ms - before.ms;
  if (ms < 50) return '';
  return `${checks} file check(s) took ${formatMs(ms)} (${(ms / Math.max(1, checks)).toFixed(2)} ms each)`;
}

/** How many ended spans are remembered for the lag monitor. */
const ENDED_CAPACITY = 64;
const open = new Set<LiveSpan>();
const ended: LiveSpan[] = [];

const clock = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** `812 ms` below ten seconds, `12.3 s` above. */
export function formatMs(ms: number): string {
  return ms < 10_000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** `2.1 KB`, `3.0 MB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function startSpan(logger: Logger, name: string, options: SpanOptions = {}): Span {
  const now = options.now ?? clock;
  const level = options.level ?? 'debug';
  const slowMs = options.slowMs ?? 1000;
  const live: LiveSpan = { name, group: options.group ?? 'other', startedAt: now() };
  const fsBefore = fsChecksSoFar();
  open.add(live);
  const steps: { name: string; ms: number }[] = [];
  const counts = new Map<string, number>();
  let stepStartedAt = live.startedAt;
  let done = false;
  const closeStep = (at: number): void => {
    if (live.step !== undefined) steps.push({ name: live.step, ms: at - stepStartedAt });
    live.step = undefined;
  };
  return {
    name,
    step(stepName: string): void {
      if (done) return;
      const at = now();
      closeStep(at);
      live.step = stepName;
      stepStartedAt = at;
    },
    count(countName: string, n = 1): void {
      counts.set(countName, (counts.get(countName) ?? 0) + n);
    },
    end(outcome?: string): number {
      const at = now();
      const total = at - live.startedAt;
      if (done) return total;
      done = true;
      closeStep(at);
      live.endedAt = at;
      open.delete(live);
      if (total < (options.quietMs ?? 0)) return total;
      ended.push(live);
      while (ended.length > ENDED_CAPACITY) ended.shift();
      const logAt: SpanLevel = total >= slowMs ? 'info' : level;
      if (!logLevelEnabled(logAt)) return total;
      const parts: string[] = [];
      if (steps.length > 0) parts.push(steps.map((s) => `${s.name} ${formatMs(s.ms)}`).join(', '));
      if (counts.size > 0) parts.push([...counts].map(([k, v]) => `${v} ${k}`).join(', '));
      const disk = fsChecksSince(fsBefore);
      if (disk) parts.push(disk);
      const trigger = options.trigger ? ` (${options.trigger})` : '';
      const detail = parts.length > 0 ? `: ${parts.join('; ')}` : '';
      logger[logAt](`${name}${trigger}${outcome ? ` ${outcome}` : ''} in ${formatMs(total)}${detail}`);
      return total;
    },
  };
}

/** Run `fn` inside a span; the span ends when `fn` settles (logged `failed` when it throws). */
export async function inSpan<T>(
  logger: Logger,
  name: string,
  fn: (span: Span) => T | Promise<T>,
  options: SpanOptions = {},
): Promise<T> {
  const span = startSpan(logger, name, options);
  try {
    const result = await fn(span);
    span.end();
    return result;
  } catch (err) {
    span.end('failed');
    throw err;
  }
}

/** The synchronous twin of {@link inSpan}. */
export function inSpanSync<T>(logger: Logger, name: string, fn: (span: Span) => T, options: SpanOptions = {}): T {
  const span = startSpan(logger, name, options);
  try {
    const result = fn(span);
    span.end();
    return result;
  } catch (err) {
    span.end('failed');
    throw err;
  }
}

/** Below this, {@link timedSync} says nothing and remembers nothing. */
export const TIMED_QUIET_MS = 100;

/**
 * Run synchronous work that is usually instant and sometimes is not (a
 * memoised whole-library read, a cache miss on a large file), and say so
 * only when it took {@link TIMED_QUIET_MS} or more: logged at `debug`, at
 * `info` from a second, and remembered for the host-lag monitor, which runs
 * after the work that blocked it has ended. Costs two clock reads otherwise,
 * so it may wrap a function called once per table. `group` says which kind of
 * work it is ({@link SpanGroup}). `detail` is built only for a line that is
 * written.
 */
export function timedSync<T>(logger: Logger, group: SpanGroup, name: string, fn: () => T, detail?: (result: T) => string): T {
  const startedAt = clock();
  const fsBefore = fsTotals.checks === 0 ? { checks: 0, ms: 0 } : { checks: fsTotals.checks, ms: fsTotals.ms };
  let result: T | undefined;
  let failed = true;
  try {
    result = fn();
    failed = false;
    return result;
  } finally {
    const endedAt = clock();
    const ms = endedAt - startedAt;
    if (ms >= TIMED_QUIET_MS) {
      ended.push({ name, group, startedAt, endedAt });
      while (ended.length > ENDED_CAPACITY) ended.shift();
      const level: SpanLevel = ms >= 1000 ? 'info' : 'debug';
      if (logLevelEnabled(level)) {
        let extra = '';
        try {
          extra = !failed && detail ? `: ${detail(result as T)}` : '';
        } catch {
          // A detail that cannot be built is left out.
        }
        const disk = fsChecksSince(fsBefore);
        logger[level](`${name}${failed ? ' failed' : ''} in ${formatMs(ms)} in the extension host${extra}${disk ? `; ${disk}` : ''}`);
      }
    }
  }
}

/**
 * Say how long work that started at `startedAt` (a `Date.now()` value) took:
 * `<text> in N ms`, at `debug`, or at `info` from a second; from
 * {@link TIMED_QUIET_MS} it is remembered for the host-lag monitor. `text` is
 * built only for a line that is written; `after` follows the time. For work
 * that already times itself.
 */
export function took(logger: Logger, group: SpanGroup, startedAt: number, text: () => string, after = ''): void {
  const ms = Date.now() - startedAt;
  const level: SpanLevel = ms >= 1000 ? 'info' : 'debug';
  if (ms < TIMED_QUIET_MS && !logLevelEnabled(level)) return;
  let said: string;
  try {
    said = text();
  } catch {
    return;
  }
  if (ms >= TIMED_QUIET_MS) {
    const endedAt = clock();
    ended.push({ name: said, group, startedAt: endedAt - ms, endedAt });
    while (ended.length > ENDED_CAPACITY) ended.shift();
  }
  if (logLevelEnabled(level)) logger[level](`${said} in ${formatMs(ms)}${after}`);
}

export interface SpanSighting {
  name: string;
  /** The step the span was in, when it is still open. */
  step?: string;
  /** How long the span has run (or ran), in ms. */
  ms: number;
  open: boolean;
}

/**
 * The spans that overlapped `[from, to]` (values of the span clock,
 * `performance.now()`): the open ones, then the ended ones, longest first.
 */
export function spansDuring(from: number, to: number, now: number = clock()): SpanSighting[] {
  const seen: SpanSighting[] = [];
  for (const span of open) {
    if (span.startedAt <= to) seen.push({ name: span.name, step: span.step, ms: now - span.startedAt, open: true });
  }
  for (const span of ended) {
    if (span.startedAt <= to && (span.endedAt ?? now) >= from) {
      seen.push({ name: span.name, ms: (span.endedAt ?? now) - span.startedAt, open: false });
    }
  }
  return seen.sort((a, b) => Number(b.open) - Number(a.open) || b.ms - a.ms);
}

/**
 * Which kind of work held the host for `[from, to]`, a stretch `heldMs` of
 * which it did not answer (#450). Undefined when no span overlapped it;
 * `unclear` when the ones that did cover under half of `heldMs`: a span that
 * only touched the hold, so most of it was another extension's work or work
 * not remembered (`timedSync` forgets what took under {@link TIMED_QUIET_MS}).
 *
 * Else the group covering the least while still covering half, since work is
 * nested (a file change's handler holds the read it started: the read is the
 * answer), or, when only several groups together cover half, the largest. An
 * asynchronous span counts while it waits, so `open` and `edit` can cover a
 * hold that was someone else's.
 */
export function heldBy(from: number, to: number, heldMs: number): SpanGroup | 'unclear' | undefined {
  const byGroup = new Map<SpanGroup, Array<[number, number]>>();
  const all: Array<[number, number]> = [];
  for (const span of [...open, ...ended]) {
    const end = span.endedAt ?? to;
    if (span.startedAt > to || end < from) continue;
    const part: [number, number] = [Math.max(span.startedAt, from), Math.min(end, to)];
    all.push(part);
    byGroup.set(span.group, [...(byGroup.get(span.group) ?? []), part]);
  }
  if (all.length === 0) return undefined;
  const half = heldMs / 2;
  if (coveredMs(all) < half) return 'unclear';
  const groups = [...byGroup].map(([group, parts]) => ({ group, ms: coveredMs(parts) })).sort((a, b) => a.ms - b.ms);
  return (groups.find((g) => g.ms >= half) ?? groups[groups.length - 1]).group;
}

/** The time the stretches cover together, overlaps counted once. */
function coveredMs(parts: Array<[number, number]>): number {
  let total = 0;
  let reached = -Infinity;
  for (const [start, end] of [...parts].sort((a, b) => a[0] - b[0])) {
    if (end <= reached) continue;
    total += end - Math.max(start, reached);
    reached = end;
  }
  return total;
}

/** Forget every span (tests). */
export function resetSpans(): void {
  open.clear();
  ended.length = 0;
}
