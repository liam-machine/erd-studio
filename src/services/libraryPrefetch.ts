/**
 * Warming the Table Library's caches in worker threads before a read that
 * would otherwise parse in the host thread: opening a diagram (and, for
 * other host code, any list of library files). The synchronous reads that
 * follow are unchanged and stay the one source of truth: each reading the
 * pool makes is handed to `TableLibraryService.acceptReading`, which takes
 * it only for the file as it still is, so a prefetch can only spare them a
 * parse. When the pool is unavailable, a job fails or is cancelled, nothing
 * happens and the read parses in the host thread as it always did.
 *
 * No `vscode`.
 */

import type { DbmlParseJob, DbmlParseResult } from './dbmlParseJob';
import type { DbmlParsePool, ParseCancellation } from './dbmlParsePool';

/** What the prefetch needs of the library (`TableLibraryService`). */
export interface PrefetchLibrary {
  openReadPlan(members: ReadonlyArray<{ readonly name: string; readonly filePath?: string }>): { tables: Array<{ job: DbmlParseJob; size: number }>; relationships: Array<{ job: DbmlParseJob; size: number }> };
  farEndReadPlan(memberNames: readonly string[]): Array<{ job: DbmlParseJob; size: number }>;
  acceptReading(result: DbmlParseResult): boolean;
}

/**
 * Below this many bytes still to parse, an open reads in the host thread:
 * a worker's start-up (about 15–60 ms here, more on a slow machine) and its
 * first parse in a cold isolate cost more than parsing a few small files
 * where the host's parser is already warm. Above it, the longest stretch the
 * host is held drops from the whole parse to the hand-over of each reading.
 * Measured: see `docs/dev/dbml.md` → Parsing off the host thread.
 */
export const PREFETCH_MIN_BYTES = 256 * 1024;

/** What one step of a prefetch has done, for the canvas's `loading` message. */
export interface PrefetchProgress {
  readonly step: 'relationships' | 'tables';
  readonly done: number;
  readonly total: number;
}

/**
 * Read `jobs` in the pool, all at once (the pool runs as many in parallel as
 * it has workers), handing each reading to the library as it arrives.
 * Resolves when every job has finished, failed or been cancelled, with how
 * many readings the library took. `onDone` is told after each.
 *
 * The API other host code uses ("parse these files, fill the caches, then
 * read as usual"): the background warm-up or the sidebar may pass any table
 * or relationships files (`TableLibraryService.tableParseJob(path)`,
 * `relationshipsParseJob(path)`: a job the library did not plan is refused).
 */
export async function prefetchReadings(
  library: Pick<PrefetchLibrary, 'acceptReading'>,
  pool: DbmlParsePool,
  jobs: readonly DbmlParseJob[],
  options: { cancellation?: ParseCancellation; onDone?: (done: number, total: number) => void } = {},
): Promise<number> {
  let done = 0;
  let accepted = 0;
  await Promise.all(jobs.map(async (job) => {
    const result = await pool.parse(job, options.cancellation);
    if (result && !options.cancellation?.cancelled && library.acceptReading(result)) accepted++;
    done++;
    options.onDone?.(done, jobs.length);
  }));
  return accepted;
}

/**
 * Read the files of `plan` in the pool, largest first (the longest parse
 * starts first), when it is at least `minBytes` (default
 * {@link PREFETCH_MIN_BYTES}) and the pool is available; below that the
 * caller's own reads parse in the host thread, which is quicker for a little.
 * Returns whether it used the pool. For work that reads the whole library
 * (the relationship survey: `TableLibraryService.libraryReadPlan`).
 */
export async function prefetchPlan(
  library: Pick<PrefetchLibrary, 'acceptReading'>,
  pool: DbmlParsePool,
  plan: ReadonlyArray<{ readonly job: DbmlParseJob; readonly size: number }>,
  options: { cancellation?: ParseCancellation; minBytes?: number } = {},
): Promise<boolean> {
  if (!pool.available()) return false;
  const bytes = plan.reduce((sum, item) => sum + item.size, 0);
  if (bytes < (options.minBytes ?? PREFETCH_MIN_BYTES)) return false;
  const jobs = [...plan].sort((a, b) => b.size - a.size).map((item) => item.job);
  await prefetchReadings(library, pool, jobs, options.cancellation ? { cancellation: options.cancellation } : {});
  return true;
}

/**
 * Prefetch what opening a diagram of `members` reads (`openReadPlan`): the
 * relationships files that may name a member and the members' table files
 * at once; then, from the relationships readings, the tables at the other
 * end of the Refs the members may own (`farEndReadPlan`). Nothing when the
 * pool is unavailable or fewer than `minBytes` are still to parse (the
 * open is fast in the host thread). Returns whether it used the pool.
 * `onProgress` is told each step's start and progress, in order: never a
 * smaller `done` within a step.
 */
export async function prefetchForOpen(
  library: PrefetchLibrary,
  pool: DbmlParsePool,
  members: ReadonlyArray<{ readonly name: string; readonly filePath?: string }>,
  options: { cancellation?: ParseCancellation; minBytes?: number; onProgress?: (progress: PrefetchProgress) => void } = {},
): Promise<boolean> {
  if (!pool.available() || members.length === 0) return false;
  const plan = library.openReadPlan(members);
  const bytes = [...plan.tables, ...plan.relationships].reduce((sum, item) => sum + item.size, 0);
  if (bytes < (options.minBytes ?? PREFETCH_MIN_BYTES)) return false;
  const cancellation = options.cancellation;

  // The relationships files first (the longest parses, and the far ends wait for them), then the members'
  // tables beside them; the tables are counted in the tables step.
  options.onProgress?.({ step: 'relationships', done: 0, total: plan.relationships.length });
  const relationships = prefetchReadings(library, pool, plan.relationships.map((item) => item.job), {
    cancellation,
    onDone: (done, total) => options.onProgress?.({ step: 'relationships', done, total }),
  });
  let tablesDone = 0;
  const tableJobs = new Map<string, DbmlParseJob>();
  for (const { job } of plan.tables) tableJobs.set(job.filePath, job);
  let tablesTotal = tableJobs.size;
  let tablesStep = false;
  const tableDone = (): void => {
    tablesDone++;
    if (tablesStep) options.onProgress?.({ step: 'tables', done: tablesDone, total: tablesTotal });
  };
  const memberTables = prefetchReadings(library, pool, [...tableJobs.values()], { cancellation, onDone: tableDone });

  await relationships;
  if (cancellation?.cancelled) return true;

  const farEnds = library.farEndReadPlan(members.map((m) => m.name)).map((item) => item.job).filter((job) => !tableJobs.has(job.filePath));
  for (const job of farEnds) tableJobs.set(job.filePath, job);
  tablesTotal = tableJobs.size;
  tablesStep = true;
  options.onProgress?.({ step: 'tables', done: tablesDone, total: tablesTotal });
  await Promise.all([memberTables, prefetchReadings(library, pool, farEnds, { cancellation, onDone: tableDone })]);
  return true;
}
