/**
 * The DBML parse pool (`src/services/dbmlParsePool.ts`) and the readings it
 * makes (`src/services/dbmlParseJob.ts`, run by `dist/dbmlParseWorker.js`):
 *
 * - a reading made by the job is the reading the Table Library makes in the
 *   host thread, exactly, for every DBML file of the fixtures and the example
 *   projects (the job run in-process; and through the real built worker when
 *   `dist/dbmlParseWorker.js` exists);
 * - the pool shares one job between two callers, drops a queued job nobody
 *   waits for, and gives a job up (the caller reads in its own thread) when
 *   the worker file is missing, a worker dies or does not answer in time;
 * - `acceptReading` refuses a reading of a file that changed after it was read.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { TableLibraryService } from '../../src/services/logicalModelService';
import { runDbmlParseJob } from '../../src/services/dbmlParseJob';
import { DbmlParsePool, ParseCancellation } from '../../src/services/dbmlParsePool';
import { prefetchReadings } from '../../src/services/libraryPrefetch';
import { FakeParseWorker, acrossThreads } from './parseWorkerFakes';

const REPO = path.resolve(__dirname, '../..');
const BUILT_WORKER = path.join(REPO, 'dist', 'dbmlParseWorker.js');

/** Every project folder (one holding `.erd-studio`) in the fixtures and the example projects. */
function projects(): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.name === '.erd-studio') out.push(dir);
      else if (!e.name.startsWith('.')) walk(p, depth + 1);
    }
  };
  walk(path.join(REPO, 'docs', 'examples'), 0);
  walk(path.join(REPO, 'test', 'fixtures'), 0);
  return [...new Set(out)].sort();
}

/** Each project's DBML table and relationships files, as the library lists them. */
function libraryFiles(root: string): { library: () => TableLibraryService; tables: string[]; relationships: string[] } {
  const library = (): TableLibraryService => new TableLibraryService(root, '.erd-studio');
  const lib = library();
  return {
    library,
    tables: lib.listTableFiles().filter((e) => e.storage === 'dbml').map((e) => e.filePath),
    relationships: lib.listRelationshipsFiles(),
  };
}

/** The readings the service holds after reading `files` (its private caches). */
function cachedReadings(lib: TableLibraryService, files: readonly string[]): Record<string, unknown> {
  const internals = lib as unknown as { dbmlCache: Map<string, { reading: unknown }>; relationshipsCache: Map<string, { reading: unknown }> };
  return Object.fromEntries(files.map((f) => [f, internals.dbmlCache.get(f)?.reading ?? internals.relationshipsCache.get(f)?.reading ?? null]));
}

beforeEach(() => {
  FakeParseWorker.started = 0;
  FakeParseWorker.jobs = [];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a reading made by the parse job is the reading the library makes in the host thread', () => {
  const all = projects();

  it('finds the fixture and example projects', () => {
    expect(all.length).toBeGreaterThan(8);
  });

  it('for every DBML table and relationships file of every fixture and example project (the job in-process, across the thread boundary)', () => {
    let files = 0;
    for (const root of all) {
      const { library, tables, relationships } = libraryFiles(root);
      if (tables.length + relationships.length === 0) continue;
      const own = library();
      for (const f of tables) (own as unknown as { readDbmlTableFile(p: string): unknown }).readDbmlTableFile(f);
      for (const f of relationships) own.readRelationshipsFile(f);
      const viaJob = library();
      for (const f of tables) expect(viaJob.acceptReading(acrossThreads(runDbmlParseJob(viaJob.tableParseJob(f)))), f).toBe(true);
      for (const f of relationships) expect(viaJob.acceptReading(acrossThreads(runDbmlParseJob(viaJob.relationshipsParseJob(f)))), f).toBe(true);
      // Strictly equal: no key missing or added (a relationships reading crosses threads as JSON text).
      expect(cachedReadings(viaJob, [...tables, ...relationships]), root).toStrictEqual(cachedReadings(own, [...tables, ...relationships]));
      // And the library reads nothing again: the reading is current.
      for (const f of [...tables, ...relationships]) expect(viaJob.hasCurrentReading(f)).toBe(true);
      files += tables.length + relationships.length;
    }
    expect(files).toBeGreaterThan(100);
  });

  it('through the real built worker (dist/dbmlParseWorker.js), for every project', async () => {
    // Built by test/globalSetup.ts: never skipped, so CI's test job (which runs no `npm run build`) loads it too.
    expect(fs.existsSync(BUILT_WORKER)).toBe(true);
    const pool = new DbmlParsePool({ workerPath: BUILT_WORKER, size: 2 });
    try {
      for (const root of all) {
        const { library, tables, relationships } = libraryFiles(root);
        if (tables.length + relationships.length === 0) continue;
        const own = library();
        for (const f of tables) (own as unknown as { readDbmlTableFile(p: string): unknown }).readDbmlTableFile(f);
        for (const f of relationships) own.readRelationshipsFile(f);
        const viaWorker = library();
        const jobs = [...tables.map((f) => viaWorker.tableParseJob(f)), ...relationships.map((f) => viaWorker.relationshipsParseJob(f))];
        expect(await prefetchReadings(viaWorker, pool, jobs)).toBe(jobs.length);
        expect(cachedReadings(viaWorker, [...tables, ...relationships]), root).toStrictEqual(cachedReadings(own, [...tables, ...relationships]));
      }
      expect(pool.started).toBeGreaterThan(0);
    } finally {
      pool.dispose();
    }
  }, 120_000);
});

describe('the pool', () => {
  let root: string;
  let file: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-parse-pool-'));
    file = path.join(root, '.erd-studio', 'gold', 'relationships', 'gold.dbml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '// ERD Studio relationships: Refs only.\nRef: gold.a.b_id >? gold.b.id\n');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const job = () => ({ kind: 'relationships' as const, filePath: file });

  it('an urgent job (an edit waiting on it, #397) starts ahead of the jobs queued before it', async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    const files = ['a', 'b', 'c', 'd'].map((n) => {
      const f = path.join(root, '.erd-studio', 'gold', 'relationships', `${n}.dbml`);
      fs.writeFileSync(f, '// ERD Studio relationships: Refs only.\nRef: gold.a.b_id >? gold.b.id\n');
      return f;
    });
    const jobOf = (f: string) => ({ kind: 'relationships' as const, filePath: f });
    FakeParseWorker.jobs = [];
    const done = [
      pool.parse(jobOf(files[0])),
      pool.parse(jobOf(files[1])),
      pool.parse(jobOf(files[2])),
      // Already queued, then asked for urgently: it moves to the front.
      pool.parse(jobOf(files[2]), undefined, { urgent: true }),
      pool.parse(jobOf(files[3]), undefined, { urgent: true }),
    ];
    let settled = false;
    const all = Promise.all(done).then(() => { settled = true; });
    for (let i = 0; i < 100 && !settled; i++) {
      for (const w of workers) w.release();
      await new Promise((r) => setTimeout(r, 5));
    }
    await all;
    // The first had started; then the urgent ones, the latest first; then the rest in order.
    expect(FakeParseWorker.jobs.map((j) => path.basename(j.filePath))).toEqual(['a.dbml', 'd.dbml', 'c.dbml', 'b.dbml']);
    pool.dispose();
  });

  it('is unavailable without its worker file: every job resolves to nothing at once', async () => {
    const pool = new DbmlParsePool({ workerPath: path.join(root, 'missing.js') });
    expect(pool.available()).toBe(false);
    expect(await pool.parse(job())).toBeUndefined();
    expect(pool.started).toBe(0);
  });

  it('warm starts one worker ahead of the first job, which then runs on it; nothing when one runs or the pool cannot', async () => {
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 2, createWorker: () => new FakeParseWorker() });
    pool.warm();
    expect(pool.started).toBe(1);
    pool.warm();
    expect(pool.started).toBe(1);
    expect((await pool.parse(job()))?.filePath).toBe(file);
    expect(pool.started).toBe(1);
    pool.dispose();
    pool.warm();
    expect(pool.started).toBe(1);
    const missing = new DbmlParsePool({ workerPath: path.join(root, 'missing.js') });
    missing.warm();
    expect(missing.started).toBe(0);
  });

  it('a warmed worker nobody uses ends after the idle time', async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', idleMs: 20, createWorker: () => { const w = new FakeParseWorker(); workers.push(w); return w; } });
    pool.warm();
    await vi.waitFor(() => expect(workers[0].terminated).toBe(true));
    pool.dispose();
  });

  it('two callers of one file share one job', async () => {
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 2, createWorker: () => new FakeParseWorker() });
    const [a, b] = await Promise.all([pool.parse(job()), pool.parse(job())]);
    expect(a).toBe(b);
    expect(FakeParseWorker.jobs).toHaveLength(1);
    pool.dispose();
  });

  it('a job nobody waits for any more is not run; one another caller waits for still is', async () => {
    const workers: FakeParseWorker[] = [];
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    const other = path.join(path.dirname(file), 'other.dbml');
    fs.writeFileSync(other, '// ERD Studio relationships: Refs only.\n');
    const closed = new ParseCancellation();
    const first = pool.parse(job(), closed);           // runs at once (the one worker)
    const queued = pool.parse({ kind: 'relationships', filePath: other }, closed); // waits for the worker
    const shared = pool.parse(job());                  // another canvas waits for the first file too
    closed.cancel();
    expect(await first).toBeUndefined();
    expect(await queued).toBeUndefined();
    workers[0].release();
    expect((await shared)?.filePath).toBe(file);
    // The queued job of the closed canvas never ran.
    expect(FakeParseWorker.jobs.map((j) => path.basename(j.filePath))).toEqual(['gold.dbml']);
    pool.dispose();
  });

  it('a worker that dies gives its job up (read in the host thread), and after three the pool stops', async () => {
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => new FakeParseWorker('crash') });
    for (let i = 0; i < 3; i++) {
      fs.appendFileSync(file, '\n'); // a new version: a new job each time
      expect(await pool.parse(job())).toBeUndefined();
    }
    expect(pool.available()).toBe(false);
    pool.dispose();
  });

  it('a worker that does not answer in time is ended and its job given up', async () => {
    const pool = new DbmlParsePool({ workerPath: 'fake', size: 1, timeoutMs: 20, createWorker: () => new FakeParseWorker('silent') });
    expect(await pool.parse(job())).toBeUndefined();
    pool.dispose();
  });

  it('a reading of a file that changed after it was read is refused; the library reads the file as it is now', async () => {
    const pool = new DbmlParsePool({ workerPath: 'fake', createWorker: () => new FakeParseWorker() });
    const library = new TableLibraryService(root, '.erd-studio');
    const result = await pool.parse(library.relationshipsParseJob(file));
    fs.writeFileSync(file, '// ERD Studio relationships: Refs only.\nRef: gold.a.b_id >? gold.b.id\nRef: gold.a.c_id >? gold.c.id\n');
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(file, later, later);
    expect(library.acceptReading(result!)).toBe(false);
    expect(library.readRelationshipsFile(file)?.refs).toHaveLength(2);
    pool.dispose();
  });

  describe('a file rewritten to the same size inside one mtime tick, after its job was planned', () => {
    // The tick: every write below leaves the file's mtime at this moment, as a coarse clock (HFS+, FAT) would.
    const tick = new Date('2026-01-01T00:00:00Z');
    const one = '// ERD Studio relationships: Refs only.\nRef: gold.a.b_id >? gold.b.id\n';
    const two = '// ERD Studio relationships: Refs only.\nRef: gold.a.c_id >? gold.c.id\n';
    const write = (text: string): void => {
      fs.writeFileSync(file, text);
      fs.utimesSync(file, tick, tick);
    };
    const toTable = (library: TableLibraryService) => library.readRelationshipsFile(file)?.refs.map((r) => r.relationships[0].fromColumn);

    beforeEach(() => {
      expect(one.length).toBe(two.length);
      write(one);
    });

    it('told by the watcher (invalidatePaths): the old reading is refused, and the library reads the new text', async () => {
      const pool = new DbmlParsePool({ workerPath: 'fake', createWorker: () => new FakeParseWorker() });
      const library = new TableLibraryService(root, '.erd-studio');
      const result = await pool.parse(library.relationshipsParseJob(file));
      write(two);
      // The same signature: nothing but the invalidation can tell the reading is old.
      expect(result!.signature).toBe(`${fs.statSync(file).mtimeMs}:${fs.statSync(file).size}`);
      library.invalidatePaths([file]);
      expect(library.acceptReading(result!)).toBe(false);
      expect(toTable(library)).toEqual(['c_id']);
      pool.dispose();
    });

    it('told by invalidateRelationships (one file, or every one) and invalidateCache: refused', async () => {
      for (const invalidate of [
        (l: TableLibraryService) => l.invalidateRelationships(file),
        (l: TableLibraryService) => l.invalidateRelationships(),
        (l: TableLibraryService) => l.invalidateCache(),
      ]) {
        write(one);
        const library = new TableLibraryService(root, '.erd-studio');
        const result = runDbmlParseJob(library.relationshipsParseJob(file));
        write(two);
        invalidate(library);
        expect(library.acceptReading(result)).toBe(false);
        expect(toTable(library)).toEqual(['c_id']);
      }
    });

    it('an own write primed a newer reading meanwhile, then dropped from the cache: the old reading is still refused', () => {
      const library = new TableLibraryService(root, '.erd-studio');
      const result = runDbmlParseJob(library.relationshipsParseJob(file));
      write(two);
      library.primeRelationshipsFiles([file]);
      // The primed reading drops out (a canvas evicts it, say) with no invalidation after it.
      (library as unknown as { relationshipsCache: Map<string, unknown> }).relationshipsCache.delete(file);
      expect(library.acceptReading(result)).toBe(false);
      expect(toTable(library)).toEqual(['c_id']);
    });

    it('a job planned after the change reads the new text and is taken (not shared with the older job)', async () => {
      const workers: FakeParseWorker[] = [];
      const pool = new DbmlParsePool({ workerPath: 'fake', size: 2, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
      const library = new TableLibraryService(root, '.erd-studio');
      const before = pool.parse(library.relationshipsParseJob(file));
      // The first job read the old text (released after the rewrite below, it would have read the new; run it now).
      const old = runDbmlParseJob(library.relationshipsParseJob(file));
      write(two);
      library.invalidatePaths([file]);
      const after = pool.parse(library.relationshipsParseJob(file));
      expect(FakeParseWorker.jobs).toHaveLength(2);
      for (const w of workers) w.release();
      await before;
      expect(library.acceptReading(old)).toBe(false);
      expect(library.acceptReading((await after)!)).toBe(true);
      expect(library.cachedRelationshipsReading(file)?.refs.map((r) => r.relationships[0].fromColumn)).toEqual(['c_id']);
      pool.dispose();
    });

    it('nothing changed since the job was planned: taken', () => {
      const library = new TableLibraryService(root, '.erd-studio');
      library.invalidatePaths([file]);
      const result = runDbmlParseJob(library.relationshipsParseJob(file));
      expect(library.acceptReading(result)).toBe(true);
      expect(library.hasCurrentReading(file)).toBe(true);
    });

    it('a result of a job the library did not plan (no generation) is refused', () => {
      const library = new TableLibraryService(root, '.erd-studio');
      expect(library.acceptReading(runDbmlParseJob({ kind: 'relationships', filePath: file }))).toBe(false);
    });
  });
});
