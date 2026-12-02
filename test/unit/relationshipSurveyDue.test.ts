/**
 * The relationship survey (usage telemetry, scheduled after a canvas's first
 * logical load) decides whether it can record anything before it reads
 * anything, and never holds the host in one stretch:
 *
 * - not run when every state it flags is flagged today already;
 * - run once a day per state of the library in a session: another open of
 *   an unchanged library is not surveyed again, a changed one is;
 * - the library is read a slice at a time with a yield between slices
 *   (`listTablesWithFilesSliced`), giving exactly what `listTablesWithFiles`
 *   gives, or nothing when the library changes meanwhile;
 * - with the parse pool, a large DBML library's files (its relationships
 *   file above all) are parsed in worker threads first, never in the host
 *   thread, and the survey counts the same.
 *
 * Counts only; no time is asserted.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as DbmlParse from '@dbml/parse';
import * as os from 'os';
import * as path from 'path';

import { _resetMockWorkspace } from '../__mocks__/vscode';
import { telemetry } from '../../src/services/telemetryService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { DbmlParsePool } from '../../src/services/dbmlParsePool';
import { buildLargeLibraryProvider, openCanvas, writeLargeLibrary } from './largeLibraryOpenFixture';
import { FakeParseWorker, inFakeWorker } from './parseWorkerFakes';

const NATIVE = path.resolve(__dirname, '../fixtures/dbml-native');

let root: string;

beforeEach(() => {
  _resetMockWorkspace();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-survey-due-'));
  fs.cpSync(path.join(NATIVE, '.erd-studio'), path.join(root, '.erd-studio'), { recursive: true });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(telemetry, 'enabled').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const diagram = (rel: string): string => path.join(root, '.erd-studio', ...rel.split('/'));
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

function surveyed() {
  const { provider, library } = buildLargeLibraryProvider(root);
  provider.relationshipSurveyDelayMs = 0;
  const reads = vi.spyOn(library, 'listTablesWithFilesSliced');
  const state = vi.spyOn(telemetry, 'relationshipState').mockImplementation(() => undefined);
  return { provider, library, reads, state };
}

describe('whether the relationship survey runs', () => {
  it('not when every state it flags is flagged today already: nothing is read', async () => {
    vi.spyOn(telemetry, 'recordedToday').mockReturnValue(true);
    const { provider, reads, state } = surveyed();
    await openCanvas(provider, diagram('gold/diagrams/sales.dbml'));
    await settle();
    expect(reads).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
  });

  it('once per state of the library a day: another open of the same library is not surveyed, a changed one is', async () => {
    const { provider, library, reads, state } = surveyed();
    await openCanvas(provider, diagram('gold/diagrams/sales.dbml'));
    await vi.waitFor(() => expect(state).toHaveBeenCalledTimes(1));
    expect(reads).toHaveBeenCalledTimes(1);

    await openCanvas(provider, diagram('silver/diagrams/staging.dbml'));
    await settle();
    expect(reads).toHaveBeenCalledTimes(1);

    // A table file changes (the watcher tells the library): the next open surveys again.
    const table = diagram('gold/tables/gold/dim_region.dbml');
    fs.appendFileSync(table, '\n');
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(table, later, later);
    library.invalidatePaths([table]);
    await openCanvas(provider, diagram('gold/diagrams/sales.dbml'));
    await vi.waitFor(() => expect(state).toHaveBeenCalledTimes(2));
  });
});

describe('listTablesWithFilesSliced', () => {
  it('gives what listTablesWithFiles gives, a slice at a time, yielding between slices', async () => {
    const lib = writeLargeLibrary(120, 3);
    try {
      const sliced = new TableLibraryService(lib.root, '.erd-studio');
      let pauses = 0;
      // A zero-length slice: one table per slice, so every table read is followed by a yield.
      const result = await sliced.listTablesWithFilesSliced(async () => { pauses++; }, 0);
      const whole = new TableLibraryService(lib.root, '.erd-studio').listTablesWithFiles();
      expect(result?.map(({ model, entry }) => [entry.filePath, model])).toEqual(whole.map(({ model, entry }) => [entry.filePath, model]));
      // Two relationships files, then the 124 tables one by one.
      expect(pauses).toBe(2 + 124);
    } finally {
      fs.rmSync(lib.root, { recursive: true, force: true });
    }
  });

  it('gives nothing when the library changes meanwhile (it does not attach over a library still changing)', async () => {
    const library = new TableLibraryService(root, '.erd-studio');
    let first = true;
    const result = await library.listTablesWithFilesSliced(async () => {
      if (first) library.invalidatePaths([diagram('gold/tables/gold/dim_region.dbml')]);
      first = false;
    });
    expect(result).toBeNull();
  });
});

describe('the survey with the parse pool', () => {
  it('parses a large library\'s relationships and table files in worker threads, never in the host thread, and counts the same', async () => {
    const lib = writeLargeLibrary(600, 5);
    try {
      const survey = async (withPool: boolean) => {
        _resetMockWorkspace();
        const { provider } = buildLargeLibraryProvider(lib.root);
        // Only the survey run below: the open's own scheduled one finds nothing due.
        vi.spyOn(telemetry, 'recordedToday').mockReturnValue(true);
        const parses = withPool ? new DbmlParsePool({ workerPath: 'fake', size: 2, createWorker: () => new FakeParseWorker() }) : null;
        provider.useParsePool(parses);
        // The small diagram: its open reads (and prefetches) almost nothing, so the survey reads the library.
        await openCanvas(provider, lib.smallDiagram);
        const state = vi.spyOn(telemetry, 'relationshipState').mockImplementation(() => undefined);
        // Host-thread parses from here on (the fake worker's are marked).
        const proto = (DbmlParse as unknown as { MemoryProjectLayout: { prototype: { setSource(fp: unknown, text: string): unknown } } }).MemoryProjectLayout.prototype;
        const original = proto.setSource;
        const texts: string[] = [];
        proto.setSource = function setSource(this: unknown, fp: unknown, text: string) {
          if (!inFakeWorker.active) texts.push(text);
          return original.call(this, fp, text);
        };
        try {
          await (provider as unknown as { recordRelationshipState(d: unknown): Promise<void> }).recordRelationshipState(
            { uri: { fsPath: lib.smallDiagram, toString: () => lib.smallDiagram }, getText: () => fs.readFileSync(lib.smallDiagram, 'utf-8') },
          );
        } finally {
          proto.setSource = original;
          parses?.dispose();
        }
        expect(state).toHaveBeenCalledTimes(1);
        return { counts: state.mock.calls[0], texts };
      };
      const inline = await survey(false);
      FakeParseWorker.jobs = [];
      const pooled = await survey(true);
      expect(pooled.counts).toEqual(inline.counts);
      // In the host thread without the pool: the big relationships file and the tables.
      expect(inline.texts.some((t) => t.startsWith('// ERD Studio relationships'))).toBe(true);
      // With it: neither.
      expect(pooled.texts.filter((t) => t.startsWith('// ERD Studio relationships'))).toEqual([]);
      expect(pooled.texts.filter((t) => /^\s*Table\s/m.test(t))).toEqual([]);
      // The largest file first: the relationships file.
      expect(FakeParseWorker.jobs[0]).toMatchObject({ kind: 'relationships', filePath: lib.bigRelationshipsFile });
    } finally {
      fs.rmSync(lib.root, { recursive: true, force: true });
    }
  }, 120_000);
});

