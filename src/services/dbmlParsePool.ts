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
 * Two priorities: a diagram open's jobs (`'open'`) start before any
 * background job (`'background'`: the Relationships view, the survey, the
 * canvas context) still queued, and a background job an open asks for too
 * moves up with it. A job already running is never stopped for another.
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

/** What the pool needs of a worker thread (a test passes its own). */
export interface ParseWorkerLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  terminate(): Promise<number> | unknown;
  unref?(): void;
}

/** Who waits for a job: a diagram open (started first) or background work. */
export type ParsePriority = 'open' | 'background';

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
  priority: ParsePriority;
}

interface Slot {
  readonly worker: ParseWorkerLike;
  running?: { id: number; job: Job; timer: ReturnType<typeof setTimeout> };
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

  constructor(private readonly options: DbmlParsePoolOptions) {
    this.size = Math.max(1, options.size ?? defaultParsePoolSize());
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.idleMs = options.idleMs ?? 30_000;
    this.maxFailures = options.maxFailures ?? 3;
  }

  /** Whether jobs can run: the worker file is there, the pool is not disposed and has not given up. */
  available(): boolean {
    if (this.disposed || this.failures >= this.maxFailures) return false;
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
        key, job, waiters: new Set(), done, started: false, priority,
        settle: (result) => {
          if (this.jobs.get(key) === created) this.jobs.delete(key);
          settle(result);
        },
      };
      entry = created;
      this.jobs.set(key, entry);
      this.enqueue(entry);
    } else if (priority === 'open' && entry.priority === 'background' && !entry.started) {
      // An open waits for a job background work queued: it moves up with the open's own.
      const at = this.queue.indexOf(entry);
      if (at >= 0) this.queue.splice(at, 1);
      entry.priority = 'open';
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

  /** Queue `job`: an open's after the opens' already queued and before every background job; a background job last. */
  private enqueue(job: Job): void {
    if (job.priority === 'background') {
      this.queue.push(job);
      return;
    }
    const firstBackground = this.queue.findIndex((queued) => queued.priority === 'background');
    if (firstBackground < 0) this.queue.push(job);
    else this.queue.splice(firstBackground, 0, job);
  }

  /** Resolved when no open's job is queued or running (at once when none is): background work waits for it. */
  whenOpensDone(): Promise<void> {
    if (!this.opensActive()) return Promise.resolve();
    return new Promise((resolve) => { this.openWaiters.push(resolve); });
  }

  private readonly openWaiters: Array<() => void> = [];

  private opensActive(): boolean {
    return !this.disposed && (this.queue.some((job) => job.priority === 'open') || this.slots.some((slot) => slot.running?.job.priority === 'open'));
  }

  private wakeOpenWaiters(): void {
    if (this.openWaiters.length > 0 && !this.opensActive()) for (const wake of this.openWaiters.splice(0)) wake();
  }

  /** How many jobs wait for a worker, and how many of them are an open's (tests, the report). */
  queued(): { total: number; open: number } {
    return { total: this.queue.length, open: this.queue.filter((job) => job.priority === 'open').length };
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
      return undefined;
    }
    this.started++;
    worker.unref?.();
    const slot: Slot = { worker, ended: false };
    worker.on('message', (message) => this.finished(slot, message));
    // A worker's error is never logged with its text: the job is read in the host thread instead.
    worker.on('error', () => this.failed(slot));
    worker.on('exit', () => this.failed(slot));
    this.slots.push(slot);
    return slot;
  }

  private run(slot: Slot, job: Job): void {
    const id = this.nextId++;
    job.started = true;
    const timer = setTimeout(() => this.failed(slot), this.timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    slot.running = { id, job, timer };
    try {
      slot.worker.postMessage({ id, job: job.job });
    } catch {
      this.failed(slot);
    }
  }

  private finished(slot: Slot, message: unknown): void {
    const running = slot.running;
    const reply = message as { id?: number; result?: DbmlParseResult } | null;
    if (!running || !reply || reply.id !== running.id) return;
    clearTimeout(running.timer);
    slot.running = undefined;
    running.job.settle(reply.result);
    this.pump();
  }

  /** A worker died, exited or timed out: its job is given up (read in the host thread), and it is ended. */
  private failed(slot: Slot): void {
    if (slot.ended) return;
    const running = slot.running;
    slot.running = undefined;
    if (running) {
      clearTimeout(running.timer);
      running.job.settle(undefined);
    }
    if (!this.disposed) this.failures++;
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
