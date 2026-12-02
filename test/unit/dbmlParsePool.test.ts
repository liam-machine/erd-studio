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
      for (const f of relationships) expect(viaJob.acceptReading(acrossThreads(runDbmlParseJob({ kind: 'relationships', filePath: f }))), f).toBe(true);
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
        const jobs = [...tables.map((f) => viaWorker.tableParseJob(f)), ...relationships.map((f) => ({ kind: 'relationships' as const, filePath: f }))];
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

  it('is unavailable without its worker file: every job resolves to nothing at once', async () => {
    const pool = new DbmlParsePool({ workerPath: path.join(root, 'missing.js') });
    expect(pool.available()).toBe(false);
    expect(await pool.parse(job())).toBeUndefined();
    expect(pool.started).toBe(0);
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
    const result = await pool.parse(job());
    fs.writeFileSync(file, '// ERD Studio relationships: Refs only.\nRef: gold.a.b_id >? gold.b.id\nRef: gold.a.c_id >? gold.c.id\n');
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(file, later, later);
    const library = new TableLibraryService(root, '.erd-studio');
    expect(library.acceptReading(result!)).toBe(false);
    expect(library.readRelationshipsFile(file)?.refs).toHaveLength(2);
    pool.dispose();
  });
});
