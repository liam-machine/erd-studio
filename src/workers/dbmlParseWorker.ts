/**
 * Worker thread for `DbmlParsePool` (`src/services/dbmlParsePool.ts`): reads
 * DBML library files (a table file, a relationships file) off the extension
 * host's thread with `runDbmlParseJob`, the very read the Table Library makes
 * in the host, and posts each reading back with the signature taken before
 * the read. One job at a time; it lives until the pool ends it.
 *
 * Sample rows (D37): a table's reading carries its rows as a sidecar, as the
 * host's read does. This file logs nothing and posts no message text of its
 * own; a job that throws is answered with `failed`, never its error's text.
 */

import { parentPort } from 'worker_threads';
import { runDbmlParseJob, type DbmlParseJob } from '../services/dbmlParseJob';

parentPort!.on('message', (message: { id: number; job: DbmlParseJob }) => {
  try {
    parentPort!.postMessage({ id: message.id, result: runDbmlParseJob(message.job) });
  } catch {
    parentPort!.postMessage({ id: message.id, failed: true });
  }
});
