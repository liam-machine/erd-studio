/**
 * #397: adding a relationship on a small DBML diagram in a large library
 * (thousands of table files, one relationships file holding every Ref) held
 * the extension host for seconds. The time went on work the edit did not
 * need, not on the write:
 *
 * - the first relationship edit after opening a small diagram compiled every
 *   table file the open had not read, in one go (`libraryTables()`);
 * - the writer parsed the relationships file's old text twice (its reading,
 *   then its tree), and formatted the whole old file again to learn it was in
 *   the canonical layout, though ERD Studio had written that text itself.
 *
 * These count work, not time, so they hold on any machine: the library is
 * read a slice at a time between event-loop turns, the writer parses the old
 * text once, and an edit of the text the last edit wrote is not checked for
 * its layout again. The written file is the same as before (the relationship
 * state-space and writer goldens pin the bytes).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as dbmlParse from '@dbml/parse';

import { _appliedEdits, _resetMockWorkspace, createMockTextDocument, createMockWebviewPanel } from '../__mocks__/vscode';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SelectorsService } from '../../src/services/selectorsService';
import { OwnWriteTracker } from '../../src/services/ownWriteTracker';
import type { ManifestService } from '../../src/services/manifestService';
import type { YmlParserService } from '../../src/services/ymlParserService';
import type { TemplateService } from '../../src/services/templateService';
import { writeLargeLibrary, type LargeLibrary } from './helpers/largeLibraryFixture';
import { DbmlParsePool } from '../../src/services/dbmlParsePool';
import { _forgetCanonicalForTest, _layoutSlicingForTest } from '../../src/services/dbmlWriters';
import { FakeParseWorker, inFakeWorker } from './parseWorkerFakes';

const TABLES = 600;

// ── counting parses ─────────────────────────────────────────────────────────

const parseLayout = (dbmlParse as unknown as { MemoryProjectLayout: { prototype: { setSource(fp: unknown, text: string): unknown } } }).MemoryProjectLayout.prototype;
const realSetSource = parseLayout.setSource;
/** Each parse of the relationships file (any version of it), by the functions on the stack; table files compiled. */
const counted = { relationships: [] as string[], tableCompiles: 0, inWorker: 0 };
let counting = false;
const stackLimit = Error.stackTraceLimit;

function startCounting(): void {
  counted.relationships = [];
  counted.tableCompiles = 0;
  counted.inWorker = 0;
  counting = true;
  Error.stackTraceLimit = 60;
  parseLayout.setSource = function (fp: unknown, text: string) {
    if (counting) {
      // The one large relationships file (its old text, a spliced or formatted version of it); no table or diagram is this large.
      if (text.length > 100_000 && text.includes('\nRef: crm.')) {
        // The parse pool's (a fake worker in this thread, here) is not the host's.
        if (inFakeWorker.active) counted.inWorker++;
        else counted.relationships.push(new Error().stack ?? '');
      }
      else if (/^\s*Table\s/.test(text)) counted.tableCompiles++;
    }
    return realSetSource.call(this, fp, text);
  };
}

function stopCounting(): void {
  counting = false;
  Error.stackTraceLimit = stackLimit;
  parseLayout.setSource = realSetSource;
}

/** Runs `work`; the most table files compiled between two turns of the event loop while it ran. */
async function mostTableCompilesInOneTurn(work: () => Promise<unknown>): Promise<number> {
  let most = 0;
  let atLastTurn = counted.tableCompiles;
  const tick = setInterval(() => {
    most = Math.max(most, counted.tableCompiles - atLastTurn);
    atLastTurn = counted.tableCompiles;
  }, 1);
  try {
    await work();
    return Math.max(most, counted.tableCompiles - atLastTurn);
  } finally {
    clearInterval(tick);
  }
}

// ── harness (as largeLibraryScaling.test.ts) ───────────────────────────────

function buildProvider(root: string, pool?: DbmlParsePool): SemanticEditorProvider {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const tableLibraryService = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(tableLibraryService);
  const context = {
    extensionUri: vscode.Uri.file(path.join(root, 'no-extension')),
    globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
    extension: { packageJSON: { version: '0.0.0-test' } },
    globalState: { get: () => true, update: async () => {} },
    workspaceState: { get: () => true, update: async () => {} },
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
  const empty = { models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map(), disabledModels: new Set() };
  const provider = new SemanticEditorProvider(
    context, subjectAreaService,
    { loadManifest: async () => empty, getManifestPath: () => path.join(root, 'target', 'manifest.json') } as unknown as ManifestService,
    { loadYmlData: async () => ({ models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map() }) } as unknown as YmlParserService,
    { loadTemplates: () => [] } as unknown as TemplateService,
    layerService, root, new SelectorsService(subjectAreaService, root, '.erd-studio'), tableLibraryService, new OwnWriteTracker(),
  );
  provider.setLogicalOnly(true);
  if (pool) provider.useParsePool(pool);
  return provider;
}

/** A diagram open on a fresh provider, ready. */
async function openDiagram(provider: SemanticEditorProvider, file: string) {
  const doc = createMockTextDocument(file, fs.readFileSync(file, 'utf-8'), { persist: true });
  (vscode.workspace.textDocuments as unknown[]).push(doc);
  const panel = createMockWebviewPanel();
  await provider.resolveCustomTextEditor(doc as never, panel as never, {} as never);
  await panel._simulateMessage({ type: 'ready' });
  return panel;
}

const MEMBERS = [1, 2, 3, 4, 5, 6, 7, 8];

/** A small diagram in the big layer, as the editor writes one: its members by `use`, the relationships file by `use *`. */
function writeDiagram(lib: LargeLibrary): string {
  const file = path.join(lib.root, '.erd-studio', 'crm', 'diagrams', 'sales.dbml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const layout = MEMBERS.map((i, k) => `    ${lib.entityName(i)} ${60 + (k % 4) * 420} ${60 + Math.floor(k / 4) * 520}`).sort().join('\n');
  const uses = MEMBERS.map((i) => `use { table crm.${lib.entityName(i)} } from '../tables/crm/${lib.entityName(i)}.dbml'`);
  fs.writeFileSync(file, `Project sales {\n  erd_schema_version: '7'\n  erd_show_fk_edges: 'true'\n  erd_layout: '''\n${layout}\n  '''\n}\n\n${uses.join('\n')}\nuse * from '../relationships/crm.dbml'\n`);
  return file;
}

/** Dates every directory a minute back, so the library index trusts its listings (see largeLibraryScaling.test.ts). */
function ageDirectories(dir: string): void {
  const then = new Date(Date.now() - 60_000);
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) ageDirectories(path.join(dir, e.name));
  fs.utimesSync(dir, then, then);
}

const parsesFrom = (fn: string): number => counted.relationships.filter((stack) => new RegExp(`\\b${fn}\\b`).test(stack)).length;

describe(`#397: a relationship edit on a small diagram in a ${TABLES}-table library with one large relationships file`, () => {
  let lib: LargeLibrary;
  let diagram: string;

  beforeAll(() => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erd-397-')));
    lib = writeLargeLibrary(root, { tables: TABLES });
    diagram = writeDiagram(lib);
    ageDirectories(root);
  }, 60_000);

  afterAll(() => {
    fs.rmSync(lib.root, { recursive: true, force: true });
  });

  beforeEach(() => {
    _resetMockWorkspace();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    stopCounting();
    vi.restoreAllMocks();
  });

  it('reads the rest of the library a slice at a time, parses the old text once, and does not re-check the layout of the text it just wrote', { timeout: 120_000 }, async () => {
    const provider = buildProvider(lib.root);
    const doc = createMockTextDocument(diagram, fs.readFileSync(diagram, 'utf-8'), { persist: true });
    (vscode.workspace.textDocuments as unknown[]).push(doc);
    const panel = createMockWebviewPanel();
    await provider.resolveCustomTextEditor(doc as never, panel as never, {} as never);
    await panel._simulateMessage({ type: 'ready' });
    const posted = panel._postedMessages as Array<{ type: string; payload?: { message?: string } }>;

    const add = (from: number, column: string, to: number) => panel._simulateMessage({
      type: 'addRelationship',
      payload: { fromModel: lib.entityName(from), fromColumn: column, toModel: lib.entityName(to), toColumn: 'id', cardinality: 'many-to-one' },
    });

    // The first edit after the open: the open read only the diagram's tables (and their Refs' other ends).
    _appliedEdits.length = 0;
    posted.length = 0;
    startCounting();
    const most = await mostTableCompilesInOneTurn(() => add(1, 'col_0', 2));
    stopCounting();
    expect(posted.filter((m) => m.type === 'error')).toEqual([]);
    expect(_appliedEdits).toHaveLength(1);
    // Every table is still read (the plan reads them all), but never most of the library in one turn.
    expect(counted.tableCompiles).toBeGreaterThan(TABLES / 2);
    expect.soft(most, 'table files compiled between two event-loop turns').toBeLessThan(TABLES / 4);
    // The writer reads the old text with one parse (its reading and its tree).
    expect.soft(parsesFrom('editRelationships') - parsesFrom('separateRefGroups'), 'parses of the old text by the writer').toBe(1);

    // The second edit: the old text is the one the first edit wrote, in the canonical layout.
    _appliedEdits.length = 0;
    posted.length = 0;
    startCounting();
    await add(3, 'col_1', 4);
    stopCounting();
    expect(posted.filter((m) => m.type === 'error')).toEqual([]);
    expect(_appliedEdits).toHaveLength(1);
    expect.soft(counted.tableCompiles, 'no table file is read again').toBeLessThanOrEqual(2);
    expect.soft(parsesFrom('isCanonical'), 'the layout of the text the last edit wrote is not checked again').toBe(0);
    expect.soft(parsesFrom('editRelationships') - parsesFrom('separateRefGroups'), 'parses of the old text by the writer').toBe(1);
    expect.soft(parsesFrom('formatDbml'), 'whole-file layouts in the second add (only the touched paragraphs are laid out)').toBe(0)
    // Before #397: six parses of the whole file in one add (reading, tree, Ref grouping, two layouts, the prime).
    expect.soft(counted.relationships.length, 'parses of the relationships file in one add').toBeLessThanOrEqual(3);

    const text = fs.readFileSync(lib.relationshipsFile, 'utf-8');
    for (const [from, column, to] of [[1, 'col_0', 2], [3, 'col_1', 4]] as const) {
      expect(text.split('\n').filter((l) => l.includes(`crm.${lib.entityName(from)}.${column} `))).toEqual([`Ref: crm.${lib.entityName(from)}.${column} >? crm.${lib.entityName(to)}.id`]);
    }
  });
  it('a toolbar Undo pressed while the edit reads the library rewinds that edit, not the one before it', { timeout: 120_000 }, async () => {
    // A fresh window: the first relationship edit reads the rest of the library first, yielding as it goes.
    const provider = buildProvider(lib.root);
    const doc = createMockTextDocument(diagram, fs.readFileSync(diagram, 'utf-8'), { persist: true });
    (vscode.workspace.textDocuments as unknown[]).push(doc);
    const panel = createMockWebviewPanel();
    await provider.resolveCustomTextEditor(doc as never, panel as never, {} as never);
    await panel._simulateMessage({ type: 'ready' });
    const order: string[] = [];
    const ws = vscode.workspace as unknown as { applyEdit: (...a: unknown[]) => Promise<boolean> };
    const applyEdit = ws.applyEdit;
    vi.spyOn(ws, 'applyEdit').mockImplementation(async (...a: unknown[]) => { order.push('applyEdit'); return applyEdit.apply(ws, a); });
    const executeCommand = vscode.commands.executeCommand;
    vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(async (command: string, ...rest: unknown[]) => {
      if (command === 'undo') order.push('undo');
      return executeCommand(command, ...rest);
    });
    const add = panel._simulateMessage({
      type: 'addRelationship',
      payload: { fromModel: lib.entityName(5), fromColumn: 'col_2', toModel: lib.entityName(6), toColumn: 'id', cardinality: 'many-to-one' },
    });
    const undo = panel._simulateMessage({ type: 'undo' });
    await Promise.all([add, undo]);
    expect(order).toEqual(['applyEdit', 'undo']);
  });
  it('with the parse pool, the file an edit saved is read in the pool, not in the host; a failing pool reads it in the host as before', { timeout: 120_000 }, async () => {
    for (const mode of ['ok', 'crash'] as const) {
      const pool = new DbmlParsePool({ workerPath: 'fake', size: 2, createWorker: () => new FakeParseWorker(mode) });
      const provider = buildProvider(lib.root, pool);
      const panel = await openDiagram(provider, diagram);
      const library = (provider as unknown as { tableLibraryService: TableLibraryService }).tableLibraryService;
      const from = mode === 'ok' ? 3 : 5;
      startCounting();
      await panel._simulateMessage({
        type: 'addRelationship',
        payload: { fromModel: lib.entityName(from), fromColumn: 'col_3', toModel: lib.entityName(from + 1), toColumn: 'id', cardinality: 'many-to-one' },
      });
      stopCounting();
      expect((panel._postedMessages as Array<{ type: string }>).filter((m) => m.type === 'error')).toEqual([]);
      if (mode === 'ok') {
        expect.soft(parsesFrom('primeRelationshipsFiles'), 'parses of the saved file in the host').toBe(0);
        expect.soft(counted.inWorker, 'parses of the saved file in the pool').toBeGreaterThanOrEqual(1);
      } else {
        expect.soft(parsesFrom('primeRelationshipsFiles'), 'parses of the saved file in the host, the pool failing').toBe(1);
      }
      // Either way the library holds the reading of the file as saved.
      const reading = library.cachedRelationshipsReading(lib.relationshipsFile);
      expect(reading?.refs.some((r) => r.relationships.some((x) => x.fromModel.endsWith(lib.entityName(from)) && x.fromColumn === 'col_3'))).toBe(true);
      pool.dispose();
    }
  });

  it('after a diagram opens, the edit warm-up makes the first add like the second: no table file read, no whole-file layout in the host', { timeout: 120_000 }, async () => {
    for (const warm of [false, true]) {
      // A new window: no text known canonical, nothing read.
      _forgetCanonicalForTest();
      const pool = new DbmlParsePool({ workerPath: 'fake', size: 2, createWorker: () => new FakeParseWorker('ok') });
      const provider = buildProvider(lib.root, pool);
      provider.editWarmUpDelayMs = warm ? 0 : 3_600_000;
      const panel = await openDiagram(provider, diagram);
      const p = provider as unknown as { editWarmUpDone?: string; editWarmUpRunning?: Promise<void> };
      if (warm) await vi.waitFor(() => expect(p.editWarmUpDone !== undefined && p.editWarmUpRunning === undefined).toBe(true), { timeout: 60_000, interval: 20 });
      const from = warm ? 9 : 11;
      startCounting();
      await panel._simulateMessage({
        type: 'addRelationship',
        payload: { fromModel: lib.entityName(from), fromColumn: 'col_4', toModel: lib.entityName(from + 1), toColumn: 'id', cardinality: 'many-to-one' },
      });
      stopCounting();
      expect((panel._postedMessages as Array<{ type: string }>).filter((m) => m.type === 'error')).toEqual([]);
      if (warm) {
        expect.soft(counted.tableCompiles, 'table files read by the first add').toBeLessThanOrEqual(2);
        expect.soft(parsesFrom('isCanonical'), 'whole-file layout checks of the old text in the host').toBe(0);
        expect.soft(parsesFrom('formatDbml'), 'whole-file layouts in the host (only the touched paragraphs are laid out)').toBe(0);
      } else {
        // Without it (the canvas closed first, say), the first add still does both itself, as before.
        expect(counted.tableCompiles).toBeGreaterThan(TABLES / 2);
        expect(parsesFrom('isCanonical')).toBeGreaterThanOrEqual(1);
      }
      pool.dispose();
      provider.dispose?.();
    }
  });

  it('laying out only the touched paragraphs writes the same files as laying out the whole file, edit after edit', { timeout: 120_000 }, async () => {
    const results: Record<'never' | 'force', string[]> = { never: [], force: [] };
    for (const mode of ['never', 'force'] as const) {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `erd-397-${mode}-`)));
      try {
        const copy = writeLargeLibrary(root, { tables: 200 });
        const file = writeDiagram(copy);
        ageDirectories(root);
        _layoutSlicingForTest(mode);
        const sliced = _layoutSlicingForTest();
        const panel = await openDiagram(buildProvider(root), file);
        const ends = (from: number, column: string, to: number) => ({ fromModel: copy.entityName(from), fromColumn: column, toModel: copy.entityName(to), toColumn: 'id' });
        const steps = [
          { type: 'addRelationship', payload: { ...ends(1, 'col_0', 2), cardinality: 'many-to-one' } },
          { type: 'addRelationship', payload: { ...ends(3, 'col_1', 4), cardinality: 'many-to-one' } },
          { type: 'addRelationship', payload: { ...ends(5, 'col_2', 6), cardinality: 'many-to-one' } },
          { type: 'updateRelationship', payload: { ...ends(1, 'col_0', 2), cardinality: 'one-to-one' } },
          { type: 'removeRelationship', payload: ends(3, 'col_1', 4) },
          { type: 'renameModel', payload: { oldName: copy.entityName(7), newName: 'entity_renamed_7' } },
        ];
        for (const step of steps) {
          await panel._simulateMessage(step);
          expect((panel._postedMessages as Array<{ type: string; payload?: unknown }>).filter((m) => m.type === 'error')).toEqual([]);
          results[mode].push(fs.readFileSync(copy.relationshipsFile, 'utf-8'));
        }
        if (mode === 'force') expect(_layoutSlicingForTest() - sliced, 'edits laid out by paragraph').toBeGreaterThanOrEqual(3);
      } finally {
        _layoutSlicingForTest('auto');
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
    expect(results.force).toHaveLength(6);
    results.force.forEach((text, i) => expect({ step: i, text }).toEqual({ step: i, text: results.never[i] }));
  });
});
