/**
 * Reading the table library in the background, a few milliseconds at a time.
 *
 * Opening a diagram reads each of its tables; on a large library, the first
 * open after VS Code starts read hundreds of files while the extension host
 * could do nothing else. After activation this reads every table file the
 * caches do not hold yet, in slices of {@link WARM_UP_SLICE_MS}, giving the
 * event loop back between slices, so the first open finds its tables read
 * and the host never blocks for long. Then it reads the relationships files
 * (one per slice) and works out the library's relationships once, so the
 * first table edit finds them worked out too, but only while every
 * relationships file is at most {@link WARM_UP_RELATIONSHIPS_MAX_BYTES}: a
 * file's read is one parse that cannot be cut into slices, and a large one
 * (an imported CRM's 3 MB, tens of thousands of Refs) would stall the host
 * for a second or more at a moment nobody chose. Such a file, and the attach
 * that would read it, are left to the first diagram or view that needs them.
 *
 * It steps aside for the user: any foreground work (a canvas message, a
 * diagram opening) pushes the next slice back until the host has been quiet
 * for {@link WARM_UP_QUIET_MS}. Reads go through the library's caches, which
 * check every file's mtime + size, so a file changed meanwhile is simply
 * read again by whoever needs it.
 *
 * No `vscode`.
 */

import * as fs from 'fs';

import { createLogger } from './logger';
import { diskSpeedLine } from './trace';

const warmUpLog = createLogger('Table Library');

/** How long one background slice may read before giving the event loop back. */
export const WARM_UP_SLICE_MS = 12;
/** How long the host must be free of foreground work before the next slice runs. */
export const WARM_UP_QUIET_MS = 300;
/**
 * The largest relationships file the background read parses: about 2,500
 * Refs, some 150 ms of parsing at most (a 3 MB file took 1.9 s). A larger
 * one, and the attach over it, wait for the first read that needs them.
 */
export const WARM_UP_RELATIONSHIPS_MAX_BYTES = 256 * 1024;

/**
 * The timer a yield waits on, taken when this module loads: a yield must
 * reach the real event loop (that is where a posted message leaves the
 * host), even under a test's fake timers installed later.
 */
const realSetTimeout = globalThis.setTimeout;

/** Resolve on the next turn of the event loop (after timers and I/O already queued, posted messages included). */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => { realSetTimeout(resolve, 0); });
}

/** What the warm-up reads through (`TableLibraryService`). */
export interface WarmUpLibrary<E> {
  /** Table files not read in their current version. */
  unreadTableFiles(): E[];
  /** Read one into the cache; never throws. */
  warmTableFile(entry: E): void;
  /** The relationships files, each read in a slice of its own before the attach. */
  listRelationshipsFiles?(): string[];
  /** Read one relationships file into the cache. */
  readRelationshipsFile?(filePath: string): unknown;
  /** A relationships file's size in bytes (default: its size on disk; 0 when it cannot be stat'ed). */
  relationshipsFileSize?(filePath: string): number;
  /** Work out the library's relationships once; never throws. */
  warmLibraryAttachment(): void;
}

export interface WarmUpOptions {
  sliceMs?: number;
  quietMs?: number;
  /** The largest relationships file read in the background ({@link WARM_UP_RELATIONSHIPS_MAX_BYTES}). */
  relationshipsMaxBytes?: number;
  /** The clock (tests). */
  now?: () => number;
}

export type WarmUpOutcome = 'done' | 'cancelled';

export class LibraryWarmUp<E> {
  private readonly sliceMs: number;
  private readonly quietMs: number;
  private readonly relationshipsMaxBytes: number;
  private readonly now: () => number;
  private lastForeground = Number.NEGATIVE_INFINITY;
  private disposed = false;
  private started: Promise<WarmUpOutcome> | undefined;
  /** Files read by the last {@link start} (tests and benchmarks). */
  filesRead = 0;
  /** Slices run by the last {@link start} (tests and benchmarks). */
  slices = 0;
  /** Relationships files left to the first read that needs them (too large to parse in the background). */
  relationshipsFilesLeft: string[] = [];

  constructor(private readonly library: WarmUpLibrary<E>, options: WarmUpOptions = {}) {
    this.sliceMs = options.sliceMs ?? WARM_UP_SLICE_MS;
    this.quietMs = options.quietMs ?? WARM_UP_QUIET_MS;
    this.relationshipsMaxBytes = options.relationshipsMaxBytes ?? WARM_UP_RELATIONSHIPS_MAX_BYTES;
    this.now = options.now ?? Date.now;
  }

  /** Start the pass after `delayMs` (once; later calls return the same pass). Resolves when it finished or was disposed. */
  start(delayMs = 0): Promise<WarmUpOutcome> {
    this.started ??= this.run(delayMs);
    return this.started;
  }

  /** Foreground work started: the next slice waits until the host has been quiet for the quiet period. */
  noteForegroundWork(): void {
    this.lastForeground = this.now();
  }

  /** Stop at the next slice boundary. */
  dispose(): void {
    this.disposed = true;
  }

  private relationshipsFiles(): string[] {
    try {
      return this.library.listRelationshipsFiles?.() ?? [];
    } catch {
      return [];
    }
  }

  private sizeOf(filePath: string): number {
    try {
      return this.library.relationshipsFileSize ? this.library.relationshipsFileSize(filePath) : fs.statSync(filePath).size;
    } catch {
      return 0;
    }
  }

  /**
   * The relationships files to read in the background: every one, unless one
   * is larger than the bound; then none, and no attach (it would parse that
   * file in one go). Those are left to the first read that needs them.
   */
  private relationshipsToRead(): { files: string[]; attach: boolean } {
    const files = this.relationshipsFiles();
    const large = files.filter((f) => this.sizeOf(f) > this.relationshipsMaxBytes);
    if (large.length === 0) return { files, attach: true };
    this.relationshipsFilesLeft = large;
    warmUpLog.info(`Background read of the Table Library leaves ${large.length === 1 ? 'a relationships file' : `${large.length} relationships files`} over ${Math.round(this.relationshipsMaxBytes / 1024)} KB, and the relationships, to the first diagram or view that needs them`);
    return { files: files.filter((f) => !large.includes(f)), attach: false };
  }

  private async run(delayMs: number): Promise<WarmUpOutcome> {
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    const begun = this.now();
    let queue: E[] | undefined;
    let relationships: { files: string[]; attach: boolean } | undefined;
    let attached = false;
    while (!this.disposed) {
      const wait = this.lastForeground + this.quietMs - this.now();
      if (wait > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, wait));
        continue;
      }
      // Listed after the first quiet stretch, so files an open just read are not queued.
      queue ??= this.library.unreadTableFiles();
      const started = this.now();
      if (queue.length > 0) {
        this.slices++;
        do {
          this.library.warmTableFile(queue.shift() as E);
          this.filesRead++;
        } while (queue.length > 0 && this.now() - started < this.sliceMs);
      } else if ((relationships ??= this.relationshipsToRead()).files.length > 0) {
        // A relationships file is one parse: one per slice (a large one is not read here at all).
        this.slices++;
        const file = relationships.files.shift() as string;
        try {
          this.library.readRelationshipsFile?.(file);
        } catch {
          // Reported where it is used.
        }
      } else if (!attached && relationships.attach) {
        attached = true;
        this.library.warmLibraryAttachment();
      } else {
        warmUpLog.info(`Background read of the Table Library finished: ${this.filesRead} file(s) in ${this.slices} slice(s), ${Math.round(this.now() - begun)} ms after it started. Disk: ${diskSpeedLine()}`);
        return 'done';
      }
      await yieldToEventLoop();
    }
    warmUpLog.debug(`Background read of the Table Library stopped after ${this.filesRead} file(s)`);
    return 'cancelled';
  }
}
