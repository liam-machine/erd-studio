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

const TABLES = 600;

// ── counting parses ─────────────────────────────────────────────────────────

const parseLayout = (dbmlParse as unknown as { MemoryProjectLayout: { prototype: { setSource(fp: unknown, text: string): unknown } } }).MemoryProjectLayout.prototype;
const realSetSource = parseLayout.setSource;
/** Each parse of the relationships file (any version of it), by the functions on the stack; table files compiled. */
const counted = { relationships: [] as string[], tableCompiles: 0 };
let counting = false;
const stackLimit = Error.stackTraceLimit;

function startCounting(): void {
  counted.relationships = [];
  counted.tableCompiles = 0;
  counting = true;
  Error.stackTraceLimit = 60;
  parseLayout.setSource = function (fp: unknown, text: string) {
    if (counting) {
      // The one large relationships file (its old text, a spliced or formatted version of it); no table or diagram is this large.
      if (text.length > 100_000 && text.includes('\nRef: crm.')) counted.relationships.push(new Error().stack ?? '');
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

function buildProvider(root: string): SemanticEditorProvider {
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
  return provider;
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
    // Before #397: six parses of the whole file in one add (reading, tree, Ref grouping, two layouts, the prime).
    expect.soft(counted.relationships.length, 'parses of the relationships file in one add').toBeLessThanOrEqual(4);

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
});
