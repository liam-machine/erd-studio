/**
 * The host-lag monitor: says in the log when the extension host stopped
 * answering, for how long, and what ERD Studio was doing then.
 *
 * VS Code runs every extension on one thread. While that thread is held,
 * nothing ERD Studio does shows: a diagram tab stays blank before its first
 * log line, a save waits, and VS Code's own "Running 'File Delete'
 * participants…" hangs. A timer that should fire every
 * {@link HOST_LAG_INTERVAL_MS} measures how late it fired; a gap of
 * {@link HOST_LAG_WARN_MS} or more is logged at `warn`, the default level,
 * with the spans (`trace.ts`) open during it and how much CPU the process
 * used meanwhile:
 *
 * - CPU close to the gap, a span named: that ERD Studio work held the host.
 * - CPU close to the gap, no span: another extension did (or ERD Studio work
 *   with no span yet: add one).
 * - Little CPU: the host was not running at all. The machine was asleep, or
 *   too busy elsewhere to give the host a turn.
 *
 * No `vscode` import. Telemetry is told of a gap in numbers and one fixed word
 * (`HostBlock`), never a span's name.
 */
import * as os from 'os';
import type { Logger } from './logger';
import { formatMs, fsChecksSince, fsChecksSoFar, heldBy, spansDuring, type SpanGroup, type SpanSighting } from './trace';

export const HOST_LAG_INTERVAL_MS = 250;
export const HOST_LAG_WARN_MS = 1000;
/** At most one line in this long; blocks in between are counted into the next line. */
export const HOST_LAG_QUIET_MS = 5000;

export interface HostLagOptions {
  logger: Logger;
  intervalMs?: number;
  warnMs?: number;
  quietMs?: number;
  /** A monotonic clock in ms, the one spans use. */
  now?: () => number;
  /** CPU the process has used so far, in ms (user + system, every thread). */
  cpuMs?: () => number;
  /** The memory in use, as text for the line (default: this process's and the computer's free memory). */
  memory?: () => string;
  /**
   * Told of every gap that reached the warn bar, logged or not, in numbers
   * and a fixed word (usage telemetry counts them; it never sees a span's name).
   */
  onBlock?: (block: HostBlock) => void;
  setInterval?: (fn: () => void, ms: number) => { unref?: () => void };
  clearInterval?: (handle: unknown) => void;
}

/** One gap, in numbers and one fixed word. */
export interface HostBlock {
  /** How late the timer fired, in ms. */
  gapMs: number;
  /** CPU the process used during the gap, in ms. */
  cpuMs: number;
  /** Whether the host was running (`busy`) or never got a turn (`idle`: sleep, a starved machine). */
  kind: 'busy' | 'idle';
  /** Whether any ERD Studio span overlapped the gap. */
  erdStudioWorking: boolean;
  /**
   * Which kind of ERD Studio work held it (`heldBy`), `unclear` when what
   * overlapped the gap covers under half of it; absent when nothing did.
   */
  heldBy?: SpanGroup | 'unclear';
}

/** Below this share of the gap in CPU, the host was not running at all. */
const IDLE_CPU_SHARE = 0.25;

export interface HostLagMonitor {
  dispose(): void;
  /** The longest gap seen since the last call, in ms (0 when none reached the warn bar). */
  takeLongestBlock(): number;
}

function describeSpans(spans: readonly SpanSighting[]): string {
  if (spans.length === 0) return 'no ERD Studio work was running (another extension, or work ERD Studio does not time yet)';
  const shown = spans.slice(0, 4).map((s) =>
    `${s.name}${s.step ? ` [${s.step}]` : ''} (${formatMs(s.ms)}${s.open ? ', still running' : ''})`);
  const more = spans.length > shown.length ? `, and ${spans.length - shown.length} more` : '';
  return `ERD Studio was doing: ${shown.join('; ')}${more}`;
}

/** The line for one gap. Exported for the tests. */
export function hostLagLine(gapMs: number, cpuUsedMs: number, spans: readonly SpanSighting[], skipped: number, memory = ''): string {
  const idle = cpuUsedMs < gapMs * IDLE_CPU_SHARE;
  const what = idle
    ? `The extension host did not run for ${formatMs(gapMs)} and used ${formatMs(cpuUsedMs)} of CPU in that time: ` +
      'the computer was asleep or too busy elsewhere to give it a turn'
    : `The extension host was blocked for ${formatMs(gapMs)} (${formatMs(cpuUsedMs)} of CPU)`;
  const also = skipped > 0 ? ` ${skipped} shorter block${skipped === 1 ? '' : 's'} since the last line.` : '';
  return `${what}. ${describeSpans(spans)}.${also}${memory ? ` Memory: ${memory}.` : ''}`;
}

export function startHostLagMonitor(options: HostLagOptions): HostLagMonitor {
  const intervalMs = options.intervalMs ?? HOST_LAG_INTERVAL_MS;
  const warnMs = options.warnMs ?? HOST_LAG_WARN_MS;
  const quietMs = options.quietMs ?? HOST_LAG_QUIET_MS;
  const now = options.now ?? (() => performance.now());
  const cpuMs = options.cpuMs ?? (() => {
    const used = process.cpuUsage();
    return (used.user + used.system) / 1000;
  });
  const gb = (bytes: number): string => `${(bytes / 2 ** 30).toFixed(1)} GB`;
  // A host short of memory pages and collects garbage instead of working: the line says how much is in use.
  const memory = options.memory ?? (() => {
    const used = process.memoryUsage();
    return `extension host ${gb(used.rss)} (JavaScript heap ${gb(used.heapUsed)}), ${gb(os.freemem())} of ${gb(os.totalmem())} free on the computer`;
  });
  let lastFs = fsChecksSoFar();
  let lastTick = now();
  let lastCpu = cpuMs();
  let lastLine = -Infinity;
  let skipped = 0;
  let longest = 0;
  const tick = (): void => {
    const at = now();
    const cpu = cpuMs();
    const gap = at - lastTick - intervalMs;
    const from = lastTick;
    const disk = fsChecksSince(lastFs);
    lastFs = fsChecksSoFar();
    const cpuUsed = cpu - lastCpu;
    lastTick = at;
    lastCpu = cpu;
    if (gap < warnMs) return;
    longest = Math.max(longest, gap);
    const spans = spansDuring(from, at, at);
    try {
      const by = heldBy(from, at, gap);
      options.onBlock?.({
        gapMs: gap,
        cpuMs: cpuUsed,
        kind: cpuUsed < gap * IDLE_CPU_SHARE ? 'idle' : 'busy',
        erdStudioWorking: spans.length > 0,
        ...(by !== undefined ? { heldBy: by } : {}),
      });
    } catch {
      // Counting a block must never break the host.
    }
    if (at - lastLine < quietMs) {
      skipped += 1;
      return;
    }
    try {
      options.logger.warn(hostLagLine(gap, cpuUsed, spans, skipped, memory()) + (disk ? ` In that time ${disk}.` : ''));
    } catch {
      // Saying the host was slow must never break it.
    }
    lastLine = at;
    skipped = 0;
  };
  const handle = (options.setInterval ?? setInterval)(tick, intervalMs);
  // Never keep a process (the CLI, a test run) alive for the monitor.
  (handle as { unref?: () => void }).unref?.();
  return {
    dispose(): void {
      (options.clearInterval ?? (clearInterval as (h: unknown) => void))(handle);
    },
    takeLongestBlock(): number {
      const value = longest;
      longest = 0;
      return value;
    },
  };
}
