// @vitest-environment jsdom
/**
 * Issue #467: a table name may begin with a digit (`10_mytable`), as DBML
 * allows when it is quoted and as column names already may. Rename (the
 * canvas and the host), New Table (the dialog, the host and the Table
 * Library command) take one, and the DBML, SQL and catalog imports keep one
 * as the source has it, with no `t_` in front.
 */
import { cleanup, fireEvent, render } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import {
  _appliedEdits,
  _resetMockWorkspace,
  createMockTextDocument,
  createMockWebviewPanel,
} from '../__mocks__/vscode';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SelectorsService } from '../../src/services/selectorsService';
import { OwnWriteTracker } from '../../src/services/ownWriteTracker';
import type { ManifestService } from '../../src/services/manifestService';
import type { YmlParserService } from '../../src/services/ymlParserService';
import type { TemplateService } from '../../src/services/templateService';
import type { SemanticTable } from '../../src/types/semantic';
import { projectDiagnostics } from '../../packages/core/test/dbmlWriterSupport';

import { CanvasEnvironmentProvider } from '../../packages/renderer/src/host/canvasEnvironment';
import { CanvasStoreProvider, createCanvasStore } from '../../packages/renderer/src/store/editorStore';
import { DetailPanel } from '../../packages/renderer/src/components/DetailPanel/DetailPanel';
import { validateNewTableName } from '../../src/commands/newTable';
import { catalogCsvToDbml } from '../../src/services/catalogCsvImport';
import { planDbmlImport } from '../../src/services/dbmlImport';
import { TABLE_NAME_PATTERN } from '../../src/types/naming';
import { extractSqlJoins } from '../../src/services/relationshipSuggestionSources';
import { toSnakeCaseName } from '../../src/services/semanticModelImport';
import { readDbml } from '../../src/services/dbmlImportParse';
import { convertSqlDdl } from '../../src/services/sqlDdlImport';
import { dbmlCoreSqlEngine, readsAsDbml } from '../../src/services/sqlImportEngine';
import { NewTableDialog } from '../../webview/components/NewModelDialog/NewModelDialog';
import { useEditorStore } from '../../webview/store/editorStore';

const mockPostMessage = vi.hoisted(() => vi.fn());
vi.mock('../../webview/hooks/useVsCodeApi', () => ({
  useVsCodeApi: () => ({ postMessage: mockPostMessage, getState: vi.fn(), setState: vi.fn() }),
  getVsCodeApi: () => ({ postMessage: mockPostMessage, getState: vi.fn(), setState: vi.fn() }),
}));

/** A `use { table … } from '…'` line, however far the formatter pads its `from` (consecutive use lines align). */
function useLine(table: string, from: string): RegExp {
  const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^use \\{ table ${esc(table)} \\} +from '${esc(from)}'$`, 'm');
}

const REPO_ROOT = path.resolve(__dirname, '../..');
const NATIVE = path.join(REPO_ROOT, 'test', 'fixtures', 'dbml-native');

let root: string;
const at = (rel: string): string => path.join(root, '.erd-studio', rel);
const relOf = (abs: string): string => path.relative(path.join(root, '.erd-studio'), abs).split(path.sep).join('/');

function buildProvider(tracker: OwnWriteTracker, options: { offers?: boolean } = {}): { provider: SemanticEditorProvider; tables: TableLibraryService } {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const tables = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(tables);
  const context = {
    extensionUri: vscode.Uri.file(path.join(root, 'no-extension')),
    globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
    extension: { packageJSON: { version: '0.0.0-test' } },
    globalState: { get: () => true, update: async () => {} },
    // `true` answers every "Don't Ask Again" key, so no offer is made unless a test asks for them.
    workspaceState: { get: () => !options.offers, update: async () => {} },
    subscriptions: [],
  } as unknown as import('vscode').ExtensionContext;
  const empty = { models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map(), disabledModels: new Set() };
  const selectors = new SelectorsService(subjectAreaService, root, '.erd-studio');
  vi.spyOn(selectors, 'scheduleRegenerate').mockImplementation(() => undefined);
  const provider = new SemanticEditorProvider(
    context,
    subjectAreaService,
    { loadManifest: async () => empty, getRelationshipTests: () => [] } as unknown as ManifestService,
    { loadYmlData: async () => ({ models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map() }) } as unknown as YmlParserService,
    { loadTemplates: () => [] } as unknown as TemplateService,
    layerService,
    root,
    selectors,
    tables,
    tracker,
  );
  return { provider, tables };
}

/** Every file under the semantic dir, relative path → text. */
function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else out[relOf(abs)] = fs.readFileSync(abs, 'utf-8');
    }
  };
  walk(path.join(root, '.erd-studio'));
  return out;
}

/** The `.dbml` files of a snapshot, and their diagnostics in every parser as one project. */
function diagnosticsOf(files: Record<string, string>): string[] {
  const dbml = Object.fromEntries(Object.entries(files).filter(([p]) => p.endsWith('.dbml')));
  return projectDiagnostics(dbml).map((d) => `${d.parser} ${d.file} ${d.type} ${d.text}`).sort();
}

interface Run {
  errors: string[];
  written: string[];
  before: Record<string, string>;
  after: Record<string, string>;
  provider: SemanticEditorProvider;
  tracker: OwnWriteTracker;
  recorded: string[];
}

/** Open `diagram` on the canvas, send `message`, and report what happened. */
async function run(message: unknown, diagram = 'gold/diagrams/sales.dbml', prepare?: () => void, logicalOnly = false): Promise<Run> {
  const tracker = new OwnWriteTracker();
  const recorded: string[] = [];
  vi.spyOn(tracker, 'recordWrite').mockImplementation((p: string) => { recorded.push(relOf(p)); });
  vi.spyOn(tracker, 'recordDelete').mockImplementation((p: string) => { recorded.push(relOf(p)); });
  const { provider } = buildProvider(tracker);
  if (logicalOnly) provider.setLogicalOnly(true);
  const document = createMockTextDocument(at(diagram), fs.readFileSync(at(diagram), 'utf-8'), { persist: true });
  (vscode.workspace.textDocuments as unknown[]).push(document);
  const panel = createMockWebviewPanel();
  await provider.resolveCustomTextEditor(
    document as unknown as vscode.TextDocument,
    panel as unknown as vscode.WebviewPanel,
    {} as vscode.CancellationToken,
  );
  prepare?.();
  _appliedEdits.length = 0;
  panel._postedMessages.length = 0;
  recorded.length = 0;
  const before = snapshot();
  await panel._simulateMessage(message);
  const errors = panel._postedMessages
    .filter((m): m is { type: 'error'; payload: { message: string } } => (m as { type: string }).type === 'error')
    .map((m) => m.payload.message);
  const written = [...new Set(_appliedEdits.flatMap((e) => (e as unknown as { _ops: Array<{ uri: { fsPath: string } }> })._ops.map((op) => relOf(op.uri.fsPath))))].sort();
  return { errors, written, before, after: snapshot(), provider, tracker, recorded };
}

/** A fresh read of the library (no cache shared with the provider). */
const library = (): TableLibraryService => new TableLibraryService(root, '.erd-studio');
const table = (name: string): SemanticTable => library().getTable(name)!;

/** The common checks of a row that writes; `primary` is the diagram the edit was made on. */
function expectWrote(r: Run, paths: string[], primary = 'gold/diagrams/sales.dbml'): void {
  expect(r.errors).toEqual([]);
  expect(_appliedEdits).toHaveLength(1);
  expect(r.written).toEqual([...paths].sort());
  // Every file still compiles everywhere, with nothing new to report.
  const before = new Set(diagnosticsOf(r.before));
  expect(diagnosticsOf(r.after).filter((d) => !before.has(d))).toEqual([]);
  // Undo flushes, and the watchers skip, every path this edit wrote: other
  // diagrams it settled included (the edited diagram is the undo anchor).
  const edited = [...((r.provider as unknown as { editedTablePaths: Map<string, Set<string>> }).editedTablePaths.values())]
    .flatMap((set) => [...set]).map(relOf);
  for (const p of paths) {
    const deleted = !(p in r.after);
    expect(r.recorded, `own write for ${p}`).toContain(p);
    if (!deleted && p !== primary) expect(edited, `editedTablePaths has ${p}`).toContain(p);
  }
  // Nothing outside the written paths changed.
  for (const file of new Set([...Object.keys(r.before), ...Object.keys(r.after)])) {
    if (!paths.includes(file)) expect(r.after[file], `${file} is unchanged`).toBe(r.before[file]);
  }
}

beforeEach(() => {
  _resetMockWorkspace();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-dbml-edit-'));
  fs.cpSync(NATIVE, root, { recursive: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const column = { name: 'id', dataType: 'INT', description: '', isPrimaryKey: true };

/** The plan Import DBML makes of `dbml` over a library holding `tables`. */
function planOver(dbml: string, tables: SemanticTable[]): ReturnType<typeof planDbmlImport> {
  const read = readDbml(dbml);
  if (!read.ok) throw new Error(JSON.stringify(read.diagnostics));
  const find = (n: string): SemanticTable | undefined => tables.find((t) => t.name.toLowerCase() === n.toLowerCase());
  return planDbmlImport({
    model: read.model, layer: 'gold', subjectAreaName: 'x', libraryRelationships: false,
    library: { findTableName: (n) => find(n)?.name ?? null, getTable: (n) => find(n) },
  });
}

/** The table names Import DBML plans from `dbml` into an empty library. */
function imported(dbml: string): string[] {
  const read = readDbml(dbml);
  if (!read.ok) throw new Error(JSON.stringify(read.diagnostics));
  return planDbmlImport({
    model: read.model, layer: 'gold', subjectAreaName: 'x', libraryRelationships: false,
    library: { findTableName: () => null, getTable: () => null },
  }).newTables.map((t) => t.name);
}

describe('a table name that begins with a digit (#467)', () => {
  it('the canvas renames a table to it: no error, and the rename is sent', () => {
    const posted: unknown[] = [];
    const store = createCanvasStore({
      domain: {
        schemaVersion: 7, domain: 'sales', layer: 'gold', stage: 'logical', description: '', viewConfig: {}, readOnly: false, positionDraggable: true,
        models: [{ name: '10_mytable', schema: 'dbo', description: '', columns: [] }], relationships: [],
      } as never,
      selectedNode: '10_mytable', detailPanelOpen: true,
    });
    const { container } = render(
      <CanvasStoreProvider store={store}>
        <CanvasEnvironmentProvider host={{ postMessage: (m: unknown) => { posted.push(m); } } as never} viewer={false}>
          <ReactFlowProvider><DetailPanel /></ReactFlowProvider>
        </CanvasEnvironmentProvider>
      </CanvasStoreProvider>,
    );
    fireEvent.doubleClick(container.querySelector('.detail-panel__title')!);
    const input = container.querySelector('.detail-panel__title-input')!;
    fireEvent.change(input, { target: { value: '10_mytable2' } });
    expect(container.querySelector('.detail-panel__title-error')?.textContent ?? '').toBe('');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(posted).toContainEqual({ type: 'renameModel', payload: { oldName: '10_mytable', newName: '10_mytable2' } });
  });

  it('the host renames a table to it: file, Refs, use lines and position follow', async () => {
    const r = await run({ type: 'renameModel', payload: { oldName: 'dim_region', newName: '10_region' } });
    expectWrote(r, ['gold/diagrams/sales.dbml', 'gold/relationships/customers.dbml', 'gold/relationships/gold.dbml', 'gold/tables/gold/10_region.dbml', 'gold/tables/gold/dim_region.dbml']);
    expect(r.after['gold/tables/gold/10_region.dbml']).toMatch(/^Table gold\."10_region" /m);
    expect(r.after['gold/diagrams/sales.dbml']).toMatch(useLine('gold."10_region"', '../tables/gold/10_region.dbml'));
    expect(r.after['gold/diagrams/sales.dbml']).toContain('\n    10_region 760 40\n');
    expect(r.after['gold/relationships/customers.dbml']).toContain('gold."10_region".region_code');
    expect(table('10_region').name).toBe('10_region');
  });

  it('New Table on the canvas (host) creates it', async () => {
    const r = await run({ type: 'addModel', payload: { name: '10_store', description: '', columns: [column] } });
    expectWrote(r, ['gold/diagrams/sales.dbml', 'gold/tables/gold/10_store.dbml']);
    expect(table('10_store').columns[0].name).toBe('id');
  });

  it('the New Table dialog takes it', () => {
    useEditorStore.setState({
      domain: { domain: 'd', layer: 'gold', stage: 'logical', readOnly: false, viewConfig: { positions: {} }, models: [], relationships: [] } as never,
      templates: [{ id: 'blank', label: 'Blank', prefix: '', description: '', columns: [] }] as never,
      newModelDialogOpen: true,
    });
    const { container } = render(<NewTableDialog />);
    const input = document.getElementById('modelName') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '10_store' } });
    fireEvent.blur(input);
    expect(container.textContent).not.toMatch(/Start with a letter/);
  });

  it('New Table… from the Table Library takes it', () => {
    expect(validateNewTableName({ workspaceRoot: root, tableLibraryService: library() }, '10_store', 'gold')).toBeNull();
  });

  it('Import DBML keeps it', () => {
    expect(imported('Table dbo."10_mytable" {\n  id int [pk]\n}\n')).toEqual(['10_mytable']);
  });

  it('Import SQL DDL keeps it', () => {
    const r = convertSqlDdl({ dialect: 'sqlserver', files: [{ name: 'a.sql', text: 'CREATE TABLE [dbo].[10_mytable] ([id] INT NOT NULL PRIMARY KEY);' }] }, dbmlCoreSqlEngine);
    if (!r.ok) throw new Error('refused');
    expect(imported(r.dbml)).toEqual(['10_mytable']);
  });

  it('a catalog CSV keeps it', () => {
    const text = 'table_schema,table_name,column_name,ordinal_position,data_type\ndbo,10_mytable,id,1,int\n';
    const r = catalogCsvToDbml([{ name: 'catalog.csv', text }], readsAsDbml);
    if (!r.ok) throw new Error('refused');
    expect(imported(r.dbml)).toEqual(['10_mytable']);
  });

  it('Import from Power BI keeps it', () => {
    expect(toSnakeCaseName('10 My Table', 'table')).toBe('10_my_table');
  });

  describe('a table an earlier version imported as t_10_mytable', () => {
    const old = (columns: string[]): SemanticTable => ({
      name: 't_10_mytable', schema: 'dbo', description: '', columns: columns.map((name) => ({ name, dataType: 'int', description: '' })),
    });
    const SQL = 'CREATE TABLE dbo.[10_mytable] (id INT NOT NULL PRIMARY KEY); CREATE TABLE dbo.orders (order_id INT PRIMARY KEY, my_id INT REFERENCES dbo.[10_mytable](id));';
    const again = (columns: string[], sql = SQL): ReturnType<typeof planDbmlImport> => {
      const r = convertSqlDdl({ dialect: 'sqlserver', files: [{ name: 'a.sql', text: sql }] }, dbmlCoreSqlEngine);
      if (!r.ok) throw new Error('refused');
      return planOver(r.dbml, [old(columns)]);
    };

    it('is used again, with its relationship, and the report says it can be renamed', () => {
      const plan = again(['id']);
      expect(plan.newTables.map((t) => t.name)).toEqual(['orders']);
      expect(JSON.stringify(plan.relationships)).toContain('t_10_mytable');
      expect(plan.report.notes.join('\n')).toContain('You can now rename it to 10_mytable');
    });

    it('with other columns is left alone: the table comes in under its own name, and a note says so', () => {
      const plan = again(['something_else']);
      expect(plan.newTables.map((t) => t.name)).toEqual(['10_mytable', 'orders']);
      expect(plan.report.notes.join('\n')).toContain('also has t_10_mytable, with other columns');
    });

    it('is not taken for 10_mytable when the file has a t_10_mytable of its own', () => {
      const plan = again(['id'], `${SQL} CREATE TABLE dbo.t_10_mytable (id INT);`);
      expect(plan.newTables.map((t) => t.name)).toEqual(['10_mytable', 'orders']);
    });
  });

  it('the canvas and the host keep one rule', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'packages/renderer/src/components/DetailPanel/DetailPanel.tsx'), 'utf-8');
    expect(source).toContain(`/${TABLE_NAME_PATTERN.source}/`);
    for (const guide of ['building-the-model.md', 'without-dbt.md']) {
      expect(fs.readFileSync(path.join(REPO_ROOT, 'src/harness/claude/erd-studio-setup/references', guide), 'utf-8')).toContain(`\`${TABLE_NAME_PATTERN.source}\``);
    }
  });

  it('a join to a dbt model of such a name is seen', () => {
    expect(extractSqlJoins("select 1 from {{ ref('fct_order') }} o join {{ ref('10_mytable') }} t on o.my_id = t.id")).toEqual([
      { left: { relation: 'fct_order', column: 'my_id' }, right: { relation: '10_mytable', column: 'id' } },
    ]);
  });

  it('selectors.yml quotes a name YAML 1.1 (dbt) reads as a number', () => {
    fs.writeFileSync(path.join(root, 'dbt_project.yml'), 'name: p\n');
    const names = ['10_000', '2024_01', '2024', '10_mytable'];
    const areas = {
      listSubjectAreas: () => [{ domain: 'd', layer: 'gold', filePath: 'd' }],
      getSubjectArea: () => ({ logical: { models: names.map((name) => ({ name, columns: [] })), relationships: [] } }),
    } as unknown as SubjectAreaService;
    new SelectorsService(areas, root, '.erd-studio').regenerate();
    const text = fs.readFileSync(path.join(root, 'selectors.yml'), 'utf-8');
    expect([...text.matchAll(/value: (.*)$/gm)].map((m) => m[1])).toEqual(['"10_000"', '"2024_01"', '"2024"', '10_mytable']);
  });

  it.each(['_hidden', '10 mytable', '10-mytable'])('%s stays refused', async (newName) => {
    const r = await run({ type: 'renameModel', payload: { oldName: 'dim_region', newName } });
    expect(r.errors).toHaveLength(1);
    expect(r.after).toEqual(r.before);
  });
});
