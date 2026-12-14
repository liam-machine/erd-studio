/**
 * Reading one library file of a DBML project: a table file
 * (`parseTableDbml`) or a relationships file (`readRelationshipsDbml`),
 * exactly as `TableLibraryService` reads it, with the file's signature
 * (`mtime:size`) taken before the text is read. The one implementation the
 * service's own reads and the parse worker (`src/workers/dbmlParseWorker.ts`)
 * share, so a reading made in a worker is the reading the service would make.
 *
 * No `vscode`, no state: the worker bundles it, and so may the CLI.
 *
 * Sample rows (D37): a table's reading carries its sample rows as a sidecar
 * (`sampleData: true`, as the service has always asked). Nothing here logs,
 * and an error's text is the parser's or the file system's message, as the
 * service has always kept it on the reading (`{ ok: false, error }`); a
 * value never reaches a log line from here.
 */

import * as fs from 'fs';
import { isCanonicalDbml, parseTableDbml, readRelationshipsDbml } from '@erd-studio/core/dbml';
import type { DbmlRelationshipsReading, DbmlTableReading } from '@erd-studio/core';
import { fsCheck } from './trace';

/** A file's signature as the library's caches key it: `mtime:size`, or null when it is gone. */
export function librarySignature(filePath: string): string | null {
  try {
    const stat = fsCheck(() => fs.statSync(filePath));
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

/** A table file's text, read as the service reads it: its schema folder is the schema of an unqualified Table (§1.2). */
export function readTableDbmlText(text: string, stem: string, schemaFolder: string | undefined): DbmlTableReading {
  return parseTableDbml(text, stem, {
    ...(schemaFolder !== undefined ? { schemaFolder } : {}),
    // The sidecar every service read carries (D37); see the service's readDbmlTableFile.
    sampleData: true,
  });
}

/** A table file's reading when the file cannot be read or parsed at all. */
export function unreadableTable(err: unknown): DbmlTableReading {
  return { ok: false, error: { kind: 'read', message: err instanceof Error ? err.message : String(err) } };
}

/** A relationships file's text, read as the service reads it; never throws. */
export function readRelationshipsText(text: string): DbmlRelationshipsReading {
  try {
    return readRelationshipsDbml(text);
  } catch (err) {
    return unreadableRelationships(err);
  }
}

/** A relationships file's reading when the file cannot be read at all. */
export function unreadableRelationships(err: unknown): DbmlRelationshipsReading {
  return { readable: false, refs: [], problems: [{ severity: 'error', message: err instanceof Error ? err.message : String(err) }] };
}

/**
 * One file to read. `stem` and `schemaFolder` are the table's, worked out
 * from its path by the host. `generation`: the library's invalidation clock
 * when the job was planned (`TableLibraryService.tableParseJob` /
 * `relationshipsParseJob`), handed back on the result so the library can
 * refuse a reading of a file it was told changed after that
 * (`acceptReading`); the worker only carries it.
 */
export type DbmlParseJob =
  | { readonly kind: 'table'; readonly filePath: string; readonly stem: string; readonly schemaFolder?: string; readonly generation?: number }
  | { readonly kind: 'relationships'; readonly filePath: string; readonly generation?: number }
  | DbmlLayoutJob;

/**
 * Whether a relationships file is in the canonical layout (`isCanonicalDbml`),
 * not a reading: a relationship edit of a file it knows is canonical lays
 * out only the lines it touched (`dbmlWriters.ts`), and on a 30,000-Ref file
 * finding that out costs a whole-file format the first edit after an open
 * would otherwise make in the host (#397).
 */
export interface DbmlLayoutJob { readonly kind: 'layout'; readonly filePath: string; readonly generation?: number }

/**
 * What a job read: the signature taken before the read (null: the file is
 * gone, and nothing was read), and the reading. A relationships reading
 * travels between threads as JSON text (`readingJson`), which the host
 * parses in a fraction of the time a structured clone of tens of thousands
 * of Refs takes to arrive; a table reading as itself.
 */
export type DbmlParseResult =
  | { readonly kind: 'table'; readonly filePath: string; readonly signature: string | null; readonly generation?: number; readonly reading?: DbmlTableReading; readonly timing?: DbmlParseTiming }
  | { readonly kind: 'relationships'; readonly filePath: string; readonly signature: string | null; readonly generation?: number; readonly readingJson?: string; readonly timing?: DbmlParseTiming }
  /** `canonicalText`: the file's text when it is in the canonical layout (whether a text is canonical depends on the text alone); absent otherwise. */
  | { readonly kind: 'layout'; readonly filePath: string; readonly signature: string | null; readonly generation?: number; readonly canonicalText?: string; readonly timing?: DbmlParseTiming };

/** How long a job took where it ran, for the log (numbers only). */
export interface DbmlParseTiming {
  /** Reading the file's text, in ms. */
  readonly readMs: number;
  /** Parsing it (and, for a relationships file, writing the reading as JSON), in ms. */
  readonly parseMs: number;
  /** The text's length in characters. */
  readonly chars: number;
}

/** Run one job (in a worker, or in-process when there is none). Never throws. */
export function runDbmlParseJob(job: DbmlParseJob): DbmlParseResult {
  const signature = librarySignature(job.filePath);
  const generation = job.generation !== undefined ? { generation: job.generation } : {};
  if (signature === null) return { kind: job.kind, filePath: job.filePath, signature: null, ...generation };
  const startedAt = performance.now();
  let readAt = startedAt;
  let chars = 0;
  const timing = (): DbmlParseTiming => ({ readMs: readAt - startedAt, parseMs: performance.now() - readAt, chars });
  const readText = (): string => {
    const text = fs.readFileSync(job.filePath, 'utf-8');
    readAt = performance.now();
    chars = text.length;
    return text;
  };
  if (job.kind === 'layout') {
    let canonicalText: string | undefined;
    try {
      const text = readText();
      if (isCanonicalDbml(text)) canonicalText = text;
    } catch {
      // Not known canonical: an edit checks it as before.
    }
    return { kind: 'layout', filePath: job.filePath, signature, ...generation, ...(canonicalText !== undefined ? { canonicalText } : {}), timing: timing() };
  }
  if (job.kind === 'table') {
    let reading: DbmlTableReading;
    try {
      reading = readTableDbmlText(readText(), job.stem, job.schemaFolder);
    } catch (err) {
      reading = unreadableTable(err);
    }
    return { kind: 'table', filePath: job.filePath, signature, ...generation, reading, timing: timing() };
  }
  let reading: DbmlRelationshipsReading;
  try {
    reading = readRelationshipsText(readText());
  } catch (err) {
    reading = unreadableRelationships(err);
  }
  const readingJson = JSON.stringify(reading);
  return { kind: 'relationships', filePath: job.filePath, signature, ...generation, readingJson, timing: timing() };
}
