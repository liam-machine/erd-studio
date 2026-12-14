/**
 * A prefetch can only make an open faster: nothing an open does waits on the
 * DBML parse pool without a bound, and background work never sits ahead of
 * an open in the pool.
 *
 * - the pool runs an open's jobs before background jobs still queued, moves a
 *   queued background job up when an open asks for the same file, and tells
 *   background work when no open's job is left (`whenOpensDone`);
 * - a job that runs past its time ends its worker; the next job runs on a new
 *   one, and no job is ever posted twice;
 * - a prefetch whose workers give nothing for the stall window stops waiting
 *   (`prefetchReadings`, `prefetchForOpen`, `waitForOpens`), on a clock the
 *   test drives: a worker that never answers, under a pool that would wait
 *   ten minutes for it;
 * - a canvas open over such a pool draws what an open without the pool draws,
 *   and its loading screen leaves the file step it was on.
 *
 * Counts and a clock the test drives: nothing depends on how fast the machine is.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { _resetMockWorkspace } from '../__mocks__/vscode';
import { DbmlParsePool, ParseCancellation } from '../../src/services/dbmlParsePool';
import { prefetchForOpen, prefetchReadings, waitForOpens, type StallTimers } from '../../src/services/libraryPrefetch';
import type { DbmlParseJob } from '../../src/services/dbmlParseJob';
import { FakeParseWorker } from './parseWorkerFakes';
import { buildLargeLibraryProvider, openCanvas, writeLargeLibrary, type LargeLibrary } from './largeLibraryOpenFixture';

/** Timers that fire only when the test says so. */
class ManualTimers implements StallTimers {
  private next = 0;
  readonly pending = new Map<number, { fn: () => void; ms: number }>();
  setTimeout(fn: () => void, ms: number): unknown {
    const handle = ++this.next;
    this.pending.set(handle, { fn, ms });
    return handle;
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }
  /** Fire every timer now set (as if their time had come). */
  fire(): number {
    const due = [...this.pending];
    this.pending.clear();
    for (const [, { fn }] of due) fn();
    return due.length;
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

let root: string;
let files: string[];
beforeEach(() => {
  FakeParseWorker.started = 0;
  FakeParseWorker.jobs = [];
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-pool-stuck-'));
  files = Array.from({ length: 6 }, (_, i) => {
    const file = path.join(root, `r${i}.dbml`);
    fs.writeFileSync(file, `// ERD Studio relationships: Refs only.\nRef: gold.a${i}.b_id >? gold.b.id\n`);
    return file;
  });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const job = (i: number): DbmlParseJob => ({ kind: 'relationships', filePath: files[i] });
const posted = () => FakeParseWorker.jobs.map((j) => path.basename(j.filePath));

describe('the pool puts an open first', () => {
  it("runs an open's job before the background jobs queued ahead of it", async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    const background = [0, 1, 2, 3].map((i) => pool.parse(job(i), undefined, 'background'));
    const open = pool.parse(job(5), undefined, 'open');
    expect(pool.queued()).toEqual({ total: 4, open: 1 });
    // r0 was running already; the open's file is next, then the rest of the background work.
    for (let i = 0; i < 5; i++) {
      workers[0].release();
      await vi.waitFor(() => expect(FakeParseWorker.jobs.length).toBe(Math.min(i + 2, 5)));
    }
    expect(posted()).toEqual(['r0.dbml', 'r5.dbml', 'r1.dbml', 'r2.dbml', 'r3.dbml']);
    workers[0].release();
    expect((await open)?.filePath).toBe(files[5]);
    await Promise.all(background);
    pool.dispose();
  });

  it('moves a queued background job up when an open asks for the same file', async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    const background = [0, 1, 2, 3].map((i) => pool.parse(job(i), undefined, 'background'));
    const open = pool.parse(job(3), undefined, 'open');
    workers[0].release();
    await vi.waitFor(() => expect(FakeParseWorker.jobs.length).toBe(2));
    expect(posted()).toEqual(['r0.dbml', 'r3.dbml']);
    workers[0].release();
    // One job for the two callers.
    expect(await open).toBe(await background[3]);
    for (let n = 3; n <= 4; n++) {
      await vi.waitFor(() => expect(FakeParseWorker.jobs.length).toBe(n));
      workers[0].release();
    }
    await Promise.all(background);
    expect(posted().filter((f) => f === 'r3.dbml')).toHaveLength(1);
    pool.dispose();
  });

  it("tells background work when no open's job is queued or running", async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 2, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    await pool.whenOpensDone(); // none: at once
    const open = pool.parse(job(0), undefined, 'open');
    void pool.parse(job(1), undefined, 'background');
    let done = false;
    void pool.whenOpensDone().then(() => { done = true; });
    await flush();
    expect(done).toBe(false);
    for (const w of workers) w.release();
    await open;
    await vi.waitFor(() => expect(done).toBe(true));
    pool.dispose();
  });
});

describe('one queue for an edit\'s read-back, an open and background work (#397, #398)', () => {
  it('runs urgent jobs first, then opens, then background, first come first served within each', async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    const all = [
      pool.parse(job(0), undefined, 'background'), // starts at once
      pool.parse(job(1), undefined, 'background'),
      pool.parse(job(2), undefined, 'open'),
      pool.parse(job(3), undefined, 'urgent'),
      pool.parse(job(4), undefined, 'open'),
      pool.parse(job(5), undefined, 'urgent'),
    ];
    expect(pool.queued()).toEqual({ total: 5, open: 4 });
    for (let n = 2; n <= 6; n++) {
      workers[0].release();
      await vi.waitFor(() => expect(FakeParseWorker.jobs.length).toBe(n));
    }
    workers[0].release();
    await Promise.all(all);
    expect(posted()).toEqual(['r0.dbml', 'r3.dbml', 'r5.dbml', 'r2.dbml', 'r4.dbml', 'r1.dbml']);
    pool.dispose();
  });

  it('moves a queued job up to the most pressing priority asked for it, never down', async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    const all = [
      pool.parse(job(0), undefined, 'open'), // starts at once
      pool.parse(job(1), undefined, 'open'),
      pool.parse(job(2), undefined, 'background'),
      pool.parse(job(2), undefined, 'urgent'), // background → urgent: ahead of the open queued before it
      pool.parse(job(1), undefined, 'background'), // asked for less pressingly: stays an open's
    ];
    for (let n = 2; n <= 3; n++) {
      workers[0].release();
      await vi.waitFor(() => expect(FakeParseWorker.jobs.length).toBe(n));
    }
    workers[0].release();
    await Promise.all(all);
    expect(posted()).toEqual(['r0.dbml', 'r2.dbml', 'r1.dbml']);
    pool.dispose();
  });

  it('background work waits for an urgent job as it does for an open', async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    const urgent = pool.parse(job(0), undefined, 'urgent');
    let done = false;
    void pool.whenOpensDone().then(() => { done = true; });
    await flush();
    expect(done).toBe(false);
    workers[0].release();
    await urgent;
    await vi.waitFor(() => expect(done).toBe(true));
    pool.dispose();
  });
});

describe('a job that runs past its time', () => {
  it('ends its worker; the next job runs on a new one, and no job is posted twice', async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({
      workerPath: 'fake', size: 1, timeoutMs: 20,
      createWorker: () => { const w = new FakeParseWorker(workers.length === 0 ? 'silent' : 'ok'); workers.push(w); return w; },
    });
    const [stuck, next] = await Promise.all([pool.parse(job(0)), pool.parse(job(1))]);
    expect(stuck).toBeUndefined();
    expect(next?.filePath).toBe(files[1]);
    expect(workers[0].terminated).toBe(true);
    expect(workers).toHaveLength(2);
    expect(posted()).toEqual(['r0.dbml', 'r1.dbml']);
    pool.dispose();
  });
});

describe('a prefetch stops waiting when the workers give nothing for the stall window', () => {
  const library = { acceptReading: () => true };
  /** A pool whose worker never answers, and which would wait ten minutes before ending it. */
  const stuckPool = () => new DbmlParsePool({ workerPath: 'fake', size: 2, timeoutMs: 600_000, createWorker: () => new FakeParseWorker('silent') });

  it('prefetchReadings: resolves once the stall window passes with no job done, says so once, and drops what was still queued', async () => {
    const pool = stuckPool();
    const timers = new ManualTimers();
    let stalls = 0;
    let settled = false;
    const run = prefetchReadings(library, pool, [0, 1, 2, 3, 4].map(job), { timers, stallMs: 30_000, onStall: () => { stalls++; } }).then((n) => { settled = true; return n; });
    await flush();
    expect(settled).toBe(false);
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([30_000]);
    timers.fire();
    expect(await run).toBe(0);
    expect(stalls).toBe(1);
    // Two ran (the two workers); the three queued were dropped, never posted.
    expect(FakeParseWorker.jobs).toHaveLength(2);
    expect(pool.queued().total).toBe(0);
    pool.dispose();
  });

  it('prefetchReadings: a job finishing starts the window again', async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    const timers = new ManualTimers();
    const run = prefetchReadings(library, pool, [0, 1].map(job), { timers, stallMs: 30_000 });
    const first = [...timers.pending.keys()][0];
    workers[0].release();
    await vi.waitFor(() => expect(FakeParseWorker.jobs.length).toBe(2));
    // The first window was cleared and a new one set when r0 came back.
    expect(timers.pending.has(first)).toBe(false);
    expect(timers.pending.size).toBe(1);
    workers[0].release();
    expect(await run).toBe(2);
    expect(timers.pending.size).toBe(0);
    pool.dispose();
  });

  it('waitForOpens: background work waits for an open no longer than the window', async () => {
    const pool = stuckPool();
    void pool.parse(job(0), undefined, 'open');
    const timers = new ManualTimers();
    let over = false;
    const wait = waitForOpens(pool, { timers, stallMs: 30_000 }).then(() => { over = true; });
    await flush();
    expect(over).toBe(false);
    timers.fire();
    await wait;
    expect(over).toBe(true);
    pool.dispose();
  });

  it("prefetchForOpen: returns false (the open reads in its own thread) once the relationships step gives nothing", async () => {
    const pool = stuckPool();
    const timers = new ManualTimers();
    const plan = { tables: [{ job: job(1), size: 400_000 }], relationships: [{ job: job(0), size: 400_000 }] };
    let farEndsAsked = false;
    const lib = { acceptReading: () => true, openReadPlan: () => plan, farEndReadPlan: () => { farEndsAsked = true; return []; } };
    let stalls = 0;
    const progress: string[] = [];
    const run = prefetchForOpen(lib, pool, [{ name: 'a' }], { timers, onStall: () => { stalls++; }, onProgress: (p) => progress.push(`${p.step} ${p.done}/${p.total}`) });
    await flush();
    expect(timers.fire()).toBeGreaterThan(0);
    expect(await run).toBe(false);
    expect(stalls).toBe(1);
    expect(farEndsAsked).toBe(false);
    expect(progress).toEqual(['relationships 0/1']);
    pool.dispose();
  });

  it('prefetchForOpen: a canvas closed meanwhile still ends every wait at once', async () => {
    const pool = stuckPool();
    const timers = new ManualTimers();
    const plan = { tables: [{ job: job(1), size: 400_000 }], relationships: [{ job: job(0), size: 400_000 }] };
    const lib = { acceptReading: () => true, openReadPlan: () => plan, farEndReadPlan: () => [] };
    const closed = new ParseCancellation();
    const run = prefetchForOpen(lib, pool, [{ name: 'a' }], { timers, cancellation: closed });
    await flush();
    closed.cancel();
    expect(await run).toBe(true);
    pool.dispose();
  });
});

describe('opening a diagram over workers that never answer', () => {
  let lib: LargeLibrary;
  beforeAll(() => { lib = writeLargeLibrary(); }, 120_000);
  afterAll(() => fs.rmSync(lib.root, { recursive: true, force: true }));
  beforeEach(() => _resetMockWorkspace());

  type Loading = { type: string; payload?: { step?: string; tables?: number } };

  it('draws what an open without the pool draws, after the stall window, and the loading screen leaves its file step', async () => {
    const inline = buildLargeLibraryProvider(lib.root);
    const without = await openCanvas(inline.provider, lib.bigDiagram);

    const { provider } = buildLargeLibraryProvider(lib.root);
    // Ten minutes before the pool would end a worker: without the stall window the open would wait that long.
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 2, timeoutMs: 600_000, createWorker: () => new FakeParseWorker('silent') });
    provider.useParsePool(pool);
    provider.prefetchStallMs = 50;
    const canvas = await openCanvas(provider, lib.bigDiagram);
    const drawn = (messages: Loading[]) => {
      const loaded = messages.find((m) => m.type === 'domainLoaded')!.payload as unknown as { models: unknown[]; relationships: unknown[] };
      return { models: loaded.models, relationships: loaded.relationships };
    };
    expect(drawn(canvas.posted as Loading[])).toEqual(drawn(without.posted as Loading[]));
    const loadings = (canvas.posted as Loading[]).filter((m) => m.type === 'loading').map((m) => m.payload ?? {});
    // It was on the relationships step; the last word before the diagram has no step (the count alone).
    expect(loadings.some((p) => p.step === 'relationships')).toBe(true);
    expect(loadings.at(-1)).toEqual({ tables: 4 });
    expect(FakeParseWorker.jobs.length).toBeGreaterThan(0);
    pool.dispose();
  }, 60_000);
});
