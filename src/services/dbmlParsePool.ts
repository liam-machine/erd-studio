/**
 * A small pool of worker threads that read DBML library files
 * (`dist/dbmlParseWorker.js`, running `runDbmlParseJob`) off the extension
 * host's thread, several at once. A cache warmer only: what it reads is
 * handed to `TableLibraryService.acceptReading`, and every caller reads
 * synchronously afterwards exactly as without it, so a job that fails, times
 * out, is cancelled or never runs (no worker file, a worker that died) just
 * leaves that file to be read in the host thread.
 *
 * Started lazily, on the first job; its workers are `unref`ed (they never
 * keep the host alive) and end after `idleMs` without work, or on
 * {@link DbmlParsePool.dispose}. One job per worker at a time. Two callers
 * asking for the same file in the same version share one job; a job whose
 * every caller has cancelled before it started is dropped. A job runs once:
 * nothing is retried or queued again, and a job that runs past `timeoutMs`
 * has its worker terminated (a new one starts for the next job).
 *
 * One queue, three priorities, first come first served within each: an
 * edit's read-back of the file it just saved (`'urgent'`, #397) starts
 * first, then a diagram open's jobs (`'open'`), then background work
 * (`'background'`: the Relationships view, the survey, the canvas context).
 * A job queued at a lower priority that someone asks for at a higher one
 * moves up to it. Background work that reads the whole library also waits
 * (`whenOpensDone`) until no urgent or open job is left, so it never shares
 * a slow machine's few cores with them. A job already running is never
 * stopped for another.
 *
 * Nothing crosses the thread boundary but a job (paths) and its reading; a
 * worker's own error is never logged with its text (a parser message may
 * quote a sample row's value, D37): the job just resolves to nothing.
 *
 * No `vscode`; never bundled by the CLI (only the editor provider imports it).
 */

import * as fs from 'fs';
import * as os from 'os';
import { Worker } from 'worker_threads';
import type { DbmlParseJob, DbmlParseResult } from './dbmlParseJob';
import { librarySignature } from './dbmlParseJob';
import { createLogger, logLevelEnabled } from './logger';
import { formatMs } from './trace';

const poolLog = createLogger('Parse Pool');

/**
 * What the pool has done since it was made, in numbers (the log's summaries
 * read the difference between two of these). Times are in ms.
 */
export interface ParsePoolStats {
  workersStarted: number;
  /** Jobs handed to a worker. */
  jobsRun: number;
  /** Jobs a worker answered. */
  jobsDone: number;
  /** Jobs given up because their worker did not answer in time. */
  jobsTimedOut: number;
  /** Jobs given up because their worker died, or that never ran (no worker): read in the host thread. */
  jobsGivenUp: number;
  /** Time jobs spent queued before a worker took them, summed. */
  queuedMs: number;
  /** The longest any job waited in the queue. */
  longestQueuedMs: number;
  /** Time between handing a job to a worker and its answer, summed. */
  ranMs: number;
  /** The longest of those. */
  longestRanMs: number;
  /** Characters of DBML the workers parsed. */
  chars: number;
}

const emptyStats = (): ParsePoolStats => ({
  workersStarted: 0, jobsRun: 0, jobsDone: 0, jobsTimedOut: 0, jobsGivenUp: 0,
  queuedMs: 0, longestQueuedMs: 0, ranMs: 0, longestRanMs: 0, chars: 0,
});

/** What the pool needs of a worker thread (a test passes its own). */
export interface ParseWorkerLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number> | unknown;
  unref?(): void;
}

/** Who waits for a job, most pressing first: an edit's read-back, a diagram open, background work. */
export type ParsePriority = 'urgent' | 'open' | 'background';

const RANK: Record<ParsePriority, number> = { urgent: 0, open: 1, background: 2 };

/** Lets a caller say it no longer waits for what it asked (a canvas closed mid-open). */
export class ParseCancellation {
  private listeners: Array<() => void> = [];
  cancelled = false;
  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const listener of this.listeners.splice(0)) listener();
  }
  onCancel(listener: () => void): void {
    if (this.cancelled) listener();
    else this.listeners.push(listener);
  }
}

export interface DbmlParsePoolOptions {
  /** The built worker (`dist/dbmlParseWorker.js`); the pool is unavailable when it is missing. */
  workerPath: string;
  /** Most workers at once (default: the cores less one, at most 4, at least 1). */
  size?: number;
  /** How long one job may run before its worker is ended and the job given up (default 60 s). */
  timeoutMs?: number;
  /** How long the pool keeps idle workers (default 30 s). */
  idleMs?: number;
  /** After this many workers failed (died, timed out), the pool stops starting any (default 3). */
  maxFailures?: number;
  /** Start a worker (tests pass a fake). */
  createWorker?: (workerPath: string) => ParseWorkerLike;
}

interface Job {
  readonly key: string;
  readonly job: DbmlParseJob;
  readonly waiters: Set<ParseCancellation | null>;
  readonly done: Promise<DbmlParseResult | undefined>;
  settle(result: DbmlParseResult | undefined): void;
  started: boolean;
  readonly queuedAt: number;
  priority: ParsePriority;
}

interface Slot {
  readonly worker: ParseWorkerLike;
  readonly number: number;
  readonly startedAt: number;
  /** Whether the worker has answered anything yet (its first answer includes its start-up). */
  answered: boolean;
  running?: { id: number; job: Job; timer: ReturnType<typeof setTimeout>; at: number };
  ended: boolean;
}

/** The default pool size: the machine's cores less one (the host's), at most 4. */
export function defaultParsePoolSize(): number {
  const cores = typeof (os as { availableParallelism?: () => number }).availableParallelism === 'function'
    ? (os as { availableParallelism: () => number }).availableParallelism()
    : os.cpus().length;
  return Math.max(1, Math.min(4, cores - 1));
}

export class DbmlParsePool {
  private readonly size: number;
  private readonly timeoutMs: number;
  private readonly idleMs: number;
  private readonly maxFailures: number;
  private readonly slots: Slot[] = [];
  private readonly queue: Job[] = [];
  private readonly jobs = new Map<string, Job>();
  private nextId = 1;
  private failures = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private workerExists: boolean | undefined;
  /** How many workers were started, ever (tests, the report). */
  started = 0;
  private readonly counts = emptyStats();
  private saidGivenUp = false;

  /** A copy of the pool's counts so far, plus what is waiting now. */
  stats(): ParsePoolStats & { queued: number; running: number; workers: number; size: number } {
    return {
      ...this.counts,
      queued: this.queue.length,
      running: this.slots.filter((s) => s.running).length,
      workers: this.slots.length,
      size: this.size,
    };
  }

  constructor(private readonly options: DbmlParsePoolOptions) {
    this.size = Math.max(1, options.size ?? defaultParsePoolSize());
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.idleMs = options.idleMs ?? 30_000;
    this.maxFailures = options.maxFailures ?? 3;
  }

  /** Whether jobs can run: the worker file is there, the pool is not disposed and has not given up. */
  available(): boolean {
    if (this.disposed) return false;
    if (this.failures >= this.maxFailures) {
      if (!this.saidGivenUp) {
        this.saidGivenUp = true;
        poolLog.warn(
          `${this.failures} parse workers failed or did not answer: no more are started in this window, ` +
          'and DBML files are read in the extension host from here on (slower opens in a large project). Reload the window to try workers again.',
        );
      }
      return false;
    }
    if (this.options.createWorker) return true;
    this.workerExists ??= fs.existsSync(this.options.workerPath);
    return this.workerExists;
  }

  /**
   * Read `job`'s file in a worker. Resolves to the reading, or to undefined
   * when it did not run or failed (the caller then reads in its own thread).
   * `cancellation`: the caller stops waiting when it is cancelled (resolves
   * undefined), and the job is dropped if no one else waits and it has not
   * started. `priority` (default `'open'`): see the class.
   */
  parse(job: DbmlParseJob, cancellation?: ParseCancellation, priority: ParsePriority = 'open'): Promise<DbmlParseResult | undefined> {
    if (!this.available()) return Promise.resolve(undefined);
    // One job per file version and planning moment: a job planned after the library was told the file
    // changed (same signature: a same-size rewrite inside one mtime tick) reads it again.
    const key = `${job.kind}\u0000${job.filePath}\u0000${librarySignature(job.filePath) ?? '-'}\u0000${job.generation ?? '-'}`;
    let entry = this.jobs.get(key);
    if (!entry) {
      let settle!: (result: DbmlParseResult | undefined) => void;
      const done = new Promise<DbmlParseResult | undefined>((resolve) => { settle = resolve; });
      const created: Job = {
        key, job, waiters: new Set(), done, started: false, queuedAt: performance.now(), priority,
        settle: (result) => {
          if (this.jobs.get(key) === created) this.jobs.delete(key);
          settle(result);
        },
      };
      entry = created;
      this.jobs.set(key, entry);
      this.enqueue(entry);
    } else if (RANK[priority] < RANK[entry.priority] && !entry.started) {
      // Someone more pressing waits for a job queued at a lower priority: it moves up to theirs.
      const at = this.queue.indexOf(entry);
      if (at >= 0) this.queue.splice(at, 1);
      entry.priority = priority;
      this.enqueue(entry);
    }
    const waiter = cancellation ?? null;
    entry.waiters.add(waiter);
    const mine = entry;
    if (!cancellation) {
      this.pump();
      return mine.done;
    }
    return new Promise((resolve) => {
      let finished = false;
      cancellation.onCancel(() => {
        if (finished) return;
        finished = true;
        mine.waiters.delete(waiter);
        this.dropUnwanted();
        resolve(undefined);
      });
      void mine.done.then((result) => {
        if (finished) return;
        finished = true;
        resolve(result);
      });
      this.pump();
    });
  }

  /**
   * Start one worker now, if none is running, so its start-up (a thread and
   * a cold load of the bundle: about 30 ms here, 150–400 ms on a slow
   * machine) overlaps whatever comes before the first job, such as a
   * webview loading. It ends after `idleMs` like any idle worker.
   */
  warm(): void {
    if (this.disposed || this.slots.length > 0 || !this.available()) return;
    this.start();
    this.scheduleIdle();
  }

  /** End every worker now; jobs not finished resolve to nothing. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    for (const job of this.queue.splice(0)) job.settle(undefined);
    for (const slot of this.slots.splice(0)) this.end(slot);
    for (const job of [...this.jobs.values()]) job.settle(undefined);
    this.wakeOpenWaiters();
  }

  /** Queue `job` after every queued job of its priority or a more pressing one, and before every less pressing one. */
  private enqueue(job: Job): void {
    const rank = RANK[job.priority];
    const firstBehind = this.queue.findIndex((queued) => RANK[queued.priority] > rank);
    if (firstBehind < 0) this.queue.push(job);
    else this.queue.splice(firstBehind, 0, job);
  }

  /** Resolved when no urgent or open job is queued or running (at once when none is): background work waits for it. */
  whenOpensDone(): Promise<void> {
    if (!this.opensActive()) return Promise.resolve();
    return new Promise((resolve) => { this.openWaiters.push(resolve); });
  }

  private readonly openWaiters: Array<() => void> = [];

  private opensActive(): boolean {
    return !this.disposed && (this.queue.some((job) => job.priority !== 'background') || this.slots.some((slot) => slot.running !== undefined && slot.running.job.priority !== 'background'));
  }

  private wakeOpenWaiters(): void {
    if (this.openWaiters.length > 0 && !this.opensActive()) for (const wake of this.openWaiters.splice(0)) wake();
  }

  /** How many jobs wait for a worker, and how many of them are urgent or an open's (tests, the report). */
  queued(): { total: number; open: number } {
    return { total: this.queue.length, open: this.queue.filter((job) => job.priority !== 'background').length };
  }

  /** Drop queued jobs no one waits for any more. */
  private dropUnwanted(): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const job = this.queue[i];
      if (job.waiters.size === 0) {
        this.queue.splice(i, 1);
        job.settle(undefined);
      }
    }
  }

  private pump(): void {
    if (this.disposed) return;
    this.dropUnwanted();
    if (this.idleTimer !== undefined && this.queue.length > 0) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    while (this.queue.length > 0) {
      let slot = this.slots.find((s) => !s.running && !s.ended);
      if (!slot) {
        if (this.slots.length >= this.size || !this.available()) break;
        slot = this.start();
        if (!slot) break;
      }
      const job = this.queue.shift()!;
      this.run(slot, job);
    }
    // Nothing could start (no worker): what is queued is read in the host thread.
    if (this.queue.length > 0 && this.slots.length === 0) {
      this.counts.jobsGivenUp += this.queue.length;
      poolLog.debug(`No parse worker could take ${this.queue.length} queued file(s): read in the extension host instead`);
      for (const job of this.queue.splice(0)) job.settle(undefined);
    }
    this.scheduleIdle();
    this.wakeOpenWaiters();
  }

  private start(): Slot | undefined {
    let worker: ParseWorkerLike;
    try {
      worker = this.options.createWorker ? this.options.createWorker(this.options.workerPath) : new Worker(this.options.workerPath) as unknown as ParseWorkerLike;
    } catch {
      this.failures++;
      poolLog.warn(`A parse worker could not be started (failure ${this.failures} of ${this.maxFailures}); reading in the extension host instead`);
      return undefined;
    }
    this.started++;
    this.counts.workersStarted++;
    worker.unref?.();
    const slot: Slot = { worker, number: this.started, startedAt: performance.now(), answered: false, ended: false };
    poolLog.debug(`Worker ${slot.number} started (${this.slots.length + 1} of at most ${this.size} running)`);
    worker.on('message', (message) => this.finished(slot, message));
    // A worker's error is never logged with its text: the job is read in the host thread instead.
    worker.on('error', () => this.failed(slot, 'reported an error'));
    worker.on('exit', (code) => this.failed(slot, `exited with code ${Number(code)}`));
    this.slots.push(slot);
    return slot;
  }

  private run(slot: Slot, job: Job): void {
    const id = this.nextId++;
    job.started = true;
    const at = performance.now();
    const queued = at - job.queuedAt;
    this.counts.jobsRun++;
    this.counts.queuedMs += queued;
    this.counts.longestQueuedMs = Math.max(this.counts.longestQueuedMs, queued);
    const timer = setTimeout(() => this.failed(slot, 'timeout'), this.timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    slot.running = { id, job, timer, at };
    try {
      slot.worker.postMessage({ id, job: job.job });
    } catch {
      this.failed(slot, 'could not be sent a job');
    }
  }

  private finished(slot: Slot, message: unknown): void {
    const running = slot.running;
    const reply = message as { id?: number; result?: DbmlParseResult } | null;
    if (!running || !reply || reply.id !== running.id) return;
    clearTimeout(running.timer);
    slot.running = undefined;
    const now = performance.now();
    const ran = now - running.at;
    this.counts.jobsDone++;
    this.counts.ranMs += ran;
    this.counts.longestRanMs = Math.max(this.counts.longestRanMs, ran);
    this.counts.chars += reply.result?.timing?.chars ?? 0;
    const first = !slot.answered;
    slot.answered = true;
    // One line per large or slow job (and each worker's first, which includes its start-up); every job at trace.
    const job = running.job.job;
    const level = job.kind === 'relationships' || ran >= 1000 || first ? 'debug' : 'trace';
    if (logLevelEnabled(level)) {
      const timing = reply.result?.timing;
      poolLog[level](
        `Worker ${slot.number} read ${job.filePath}: queued ${formatMs(running.at - running.job.queuedAt)}, answered in ${formatMs(ran)}` +
        (timing ? ` (read ${formatMs(timing.readMs)}, parse ${formatMs(timing.parseMs)}, ${timing.chars} characters)` : ' (no reading)') +
        (first ? `; its first job, ${formatMs(now - slot.startedAt)} after the worker was started` : ''),
      );
    }
    running.job.settle(reply.result);
    this.pump();
  }

  /** A worker died, exited or timed out: its job is given up (read in the host thread), and it is ended. */
  private failed(slot: Slot, why: string): void {
    if (slot.ended) return;
    const running = slot.running;
    slot.running = undefined;
    if (!this.disposed) this.failures++;
    if (running) {
      clearTimeout(running.timer);
      if (why === 'timeout') this.counts.jobsTimedOut++;
      else this.counts.jobsGivenUp++;
      if (!this.disposed) {
        const waited = formatMs(performance.now() - running.at);
        poolLog.warn(
          (why === 'timeout'
            ? `Worker ${slot.number} did not answer in ${waited} for ${running.job.job.filePath}`
            : `Worker ${slot.number} ${why} after ${waited} on ${running.job.job.filePath}`) +
          `; that file is read in the extension host instead (failure ${this.failures} of ${this.maxFailures}; ` +
          `${this.queue.length} more queued, ${this.slots.filter((s) => s.running).length} running)`,
        );
      }
      running.job.settle(undefined);
    } else if (!this.disposed) {
      poolLog.warn(`Idle worker ${slot.number} ${why} (failure ${this.failures} of ${this.maxFailures})`);
    }
    this.end(slot);
    const at = this.slots.indexOf(slot);
    if (at >= 0) this.slots.splice(at, 1);
    this.pump();
  }

  private end(slot: Slot): void {
    if (slot.ended) return;
    slot.ended = true;
    if (slot.running) {
      clearTimeout(slot.running.timer);
      slot.running.job.settle(undefined);
      slot.running = undefined;
    }
    try {
      void slot.worker.terminate();
    } catch {
      // Already gone.
    }
  }

  /** End the workers once nothing has run for `idleMs`. */
  private scheduleIdle(): void {
    if (this.disposed || this.queue.length > 0 || this.slots.some((s) => s.running)) return;
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.queue.length > 0 || this.slots.some((s) => s.running)) return;
      for (const slot of this.slots.splice(0)) this.end(slot);
    }, this.idleMs);
    (this.idleTimer as { unref?: () => void }).unref?.();
  }
}
