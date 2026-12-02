/**
 * Stand-ins for the DBML parse worker in tests (not a test file): a worker
 * that runs the very job the real one runs (`runDbmlParseJob`), in-process
 * and on a later turn of the event loop, and marks the time it spends so a
 * test can tell a parse "in the worker" from one in the host thread; one that
 * dies; one that never answers; one held until released.
 *
 * Both messages cross the boundary a real worker's do: `postMessage`
 * structured-clones what it is given (`acrossThreads`), so the host never
 * holds the worker's own objects, a table reading arrives as a clone and a
 * relationships reading as the JSON text the job wrote. A reading that did
 * not survive the trip would differ from the host thread's in every test
 * that compares them.
 */

import { EventEmitter } from 'events';
import { runDbmlParseJob, type DbmlParseJob } from '../../src/services/dbmlParseJob';
import type { ParseWorkerLike } from '../../src/services/dbmlParsePool';

/** True while a fake worker runs a job: parses then are the worker's, not the host thread's. */
export const inFakeWorker = { active: false };

type Mode = 'ok' | 'crash' | 'silent' | 'held';

/** What a message is on the other side of `postMessage` between threads: a structured clone (the HTML algorithm Node's workers use). */
export function acrossThreads<T>(message: T): T {
  return structuredClone(message);
}

export class FakeParseWorker extends EventEmitter implements ParseWorkerLike {
  static started = 0;
  static jobs: DbmlParseJob[] = [];
  private held: Array<() => void> = [];
  terminated = false;

  constructor(private readonly mode: Mode = 'ok') {
    super();
    FakeParseWorker.started++;
  }

  postMessage(message: unknown): void {
    const { id, job } = acrossThreads(message) as { id: number; job: DbmlParseJob };
    FakeParseWorker.jobs.push(job);
    const answer = (): void => {
      if (this.terminated) return;
      if (this.mode === 'crash') {
        this.emit('error', new Error('worker died'));
        return;
      }
      if (this.mode === 'silent') return;
      inFakeWorker.active = true;
      let result;
      try {
        result = runDbmlParseJob(job);
      } finally {
        inFakeWorker.active = false;
      }
      this.emit('message', acrossThreads({ id, result }));
    };
    if (this.mode === 'held') this.held.push(answer);
    else setTimeout(answer, 0);
  }

  /** Answer every held job (mode `held`). */
  release(): void {
    for (const answer of this.held.splice(0)) setTimeout(answer, 0);
  }

  terminate(): Promise<number> {
    this.terminated = true;
    setTimeout(() => this.emit('exit', 1), 0);
    return Promise.resolve(1);
  }

  unref(): void {}
}
