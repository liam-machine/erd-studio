/**
 * Canvas–core parity for DBML diagrams (ERD Studio 2.0, §2.3): what the
 * editor draws for a DBML diagram (SubjectAreaService and the canvas
 * payload) equals what `@erd-studio/core`'s `loadDisplaySubjectArea` draws
 * for the same files — the tables, their columns, the edges and the
 * positions — for every DBML diagram of `test/fixtures/dbml-native`, of
 * the core twins (`packages/core/test/fixtures/dbml/*`) and of the example
 * projects (`docs/examples/*`, one per modelling pattern).
 *
 * Two cases where the host's library lookups by name would differ from the
 * diagram's own files are pinned too:
 *
 * - **drift**: a relationships file holding a Ref between two of the
 *   diagram's tables that the diagram does not import. Core never reads it,
 *   so neither side draws the Ref; the canvas warns, once per file. The Ref
 *   stays in its file: the filter is display-only, so the library the edit
 *   planner reads still holds it.
 * - **a name in two layers**: a member resolves by its `use` path first, so
 *   the canvas shows the copy the diagram imports, as core does, not the
 *   copy the library would pick by name.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { loadDisplaySubjectArea } from '@erd-studio/core';
import { dbmlStorageReader } from '@erd-studio/core/dbml';
import { _resetMockWorkspace, createMockTextDocument, createMockWebviewPanel } from '../__mocks__/vscode';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SelectorsService } from '../../src/services/selectorsService';
import { OwnWriteTracker } from '../../src/services/ownWriteTracker';
import type { ManifestService } from '../../src/services/manifestService';
import type { YmlParserService } from '../../src/services/ymlParserService';
import type { TemplateService } from '../../src/services/templateService';

const REPO_ROOT = path.resolve(__dirname, '../..');
const NATIVE = path.join(REPO_ROOT, 'test', 'fixtures', 'dbml-native');
/** The dbt fixture after Convert: a dbt project on DBML storage. */
const DBT_DBML = path.join(REPO_ROOT, 'test', 'fixtures', 'dbt-project-dbml');
const TWINS = path.join(REPO_ROOT, 'packages', 'core', 'test', 'fixtures', 'dbml');
const EXAMPLES = path.join(REPO_ROOT, 'docs', 'examples');
const SEMANTIC_DIR = '.erd-studio';

/** Every DBML diagram of a project, semantic-relative. */
function diagramsOf(project: string): string[] {
  const semantic = path.join(project, SEMANTIC_DIR);
  return fs.readdirSync(semantic, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(semantic, d.name, 'diagrams')))
    .flatMap((d) => fs.readdirSync(path.join(semantic, d.name, 'diagrams')).filter((f) => f.endsWith('.dbml')).map((f) => `${d.name}/diagrams/${f}`))
    .sort();
}

const CASES: Array<[string, string, string]> = [
  ...diagramsOf(NATIVE).map((d): [string, string, string] => ['dbml-native', NATIVE, d]),
  ...diagramsOf(DBT_DBML).map((d): [string, string, string] => ['dbt-project-dbml', DBT_DBML, d]),
  ...fs.readdirSync(TWINS).sort().flatMap((twin) => diagramsOf(path.join(TWINS, twin)).map((d): [string, string, string] => [`twin ${twin}`, path.join(TWINS, twin), d])),
  // The example projects: real modelling patterns, the shapes customers' repos take.
  ...fs.readdirSync(EXAMPLES, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(EXAMPLES, e.name, SEMANTIC_DIR)))
    .map((e) => e.name)
    .sort()
    .flatMap((example) => diagramsOf(path.join(EXAMPLES, example)).map((d): [string, string, string] => [`example ${example}`, path.join(EXAMPLES, example), d])),
];

let root: string;
let warnings: string[];
/** The last canvas {@link canvasOf} opened. */
let lastPanel: ReturnType<typeof createMockWebviewPanel>;
const at = (rel: string): string => path.join(root, SEMANTIC_DIR, rel);

beforeEach(() => {
  _resetMockWorkspace();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-dbml-parity-'));
  warnings = [];
  vi.spyOn(vscode.window, 'showWarningMessage').mockImplementation((async (message: string) => {
    warnings.push(message);
    return undefined;
  }) as never);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function buildProvider(): { provider: SemanticEditorProvider; subjectAreaService: SubjectAreaService; tables: TableLibraryService } {
  const layerService = new LayerService(root, SEMANTIC_DIR);
  const subjectAreaService = new SubjectAreaService(layerService);
  const tables = new TableLibraryService(root, SEMANTIC_DIR, new OwnWriteTracker());
  subjectAreaService.setTableLibraryService(tables);
  const context = {
    extensionUri: vscode.Uri.file(path.join(root, 'no-extension')),
    globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
    extension: { packageJSON: { version: '0.0.0-test' } },
    globalState: { get: () => true, update: async () => {} },
    workspaceState: { get: () => true, update: async () => {} },
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
  const empty = { models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map(), disabledModels: new Set() };
  const selectors = new SelectorsService(subjectAreaService, root, SEMANTIC_DIR);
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
    new OwnWriteTracker(),
  );
  provider.setLogicalOnly(true);
  return { provider, subjectAreaService, tables };
}

/** What a display holds that both sides must agree on: tables and columns, edges, positions. */
function drawn(display: Record<string, unknown>): Record<string, unknown> {
  const d = JSON.parse(JSON.stringify(display)) as Record<string, unknown>;
  const view = (d.viewConfig ?? {}) as Record<string, unknown>;
  return { models: d.models, relationships: d.relationships, positions: view.positions ?? {} };
}

/** The canvas: the diagram opened in the real editor, its posted logical payload. */
async function canvasOf(diagram: string): Promise<Record<string, unknown>> {
  const { provider } = buildProvider();
  const document = createMockTextDocument(at(diagram), fs.readFileSync(at(diagram), 'utf-8'), { persist: true });
  (vscode.workspace.textDocuments as unknown[]).push(document);
  const panel = createMockWebviewPanel();
  await provider.resolveCustomTextEditor(document as unknown as vscode.TextDocument, panel as unknown as vscode.WebviewPanel, {} as vscode.CancellationToken);
  await panel._simulateMessage({ type: 'ready' });
  lastPanel = panel;
  const loaded = panel._postedMessages.find((m) => (m as { type: string }).type === 'domainLoaded') as { payload: Record<string, unknown> } | undefined;
  expect(loaded, `${diagram} loads on the canvas`).toBeDefined();
  return loaded!.payload;
}

/**
 * Core: the same diagram read by `loadDisplaySubjectArea` over the project's files, with the tables'
 * sample rows (D37), as the extension reads them for its Detail panel.
 */
async function coreOf(diagram: string): Promise<Record<string, unknown>> {
  const display = await loadDisplaySubjectArea({
    domainPath: `${SEMANTIC_DIR}/${diagram}`,
    readFile: async (p) => {
      try {
        return fs.readFileSync(path.join(root, p), 'utf-8');
      } catch {
        return null;
      }
    },
    readOnly: false,
    warn: () => {},
    dbml: dbmlStorageReader,
    readSampleData: true,
  });
  return display as unknown as Record<string, unknown>;
}

describe('the canvas draws what core draws, for every DBML diagram', () => {
  it.each(CASES)('%s: %s', async (_project, source, diagram) => {
    fs.cpSync(source, root, { recursive: true });
    const core = drawn(await coreOf(diagram));
    // The ready load saves auto-placed positions into erd_layout (core places them the same way, in memory).
    const canvas = drawn(await canvasOf(diagram));
    expect(canvas).toEqual(core);
  });
});

describe('a member table file with no Table yet (#416): the canvas and core say so alike', () => {
  it.each([['empty', ''], ['only a comment', '// bridge_empty: to be written\n']])('%s', async (_label, text) => {
    fs.cpSync(NATIVE, root, { recursive: true });
    fs.writeFileSync(path.join(root, SEMANTIC_DIR, 'gold', 'tables', 'gold', 'bridge_empty.dbml'), text);
    const diagram = 'gold/diagrams/sales.dbml';
    const core = drawn(await coreOf(diagram));
    const canvas = drawn(await canvasOf(diagram));
    const loadErrorOf = (area: Record<string, unknown>) =>
      (area.models as Array<{ name: string; loadError?: unknown }>).find((m) => m.name === 'bridge_empty')?.loadError;
    expect(loadErrorOf(core)).toEqual({ kind: 'dbmlStructure', code: 'structure:notOneTable', noTable: true });
    expect(loadErrorOf(canvas)).toEqual(loadErrorOf(core));
  });
});

describe('sample rows as 2.0.10 left them (twin sample-rows-2.0): the canvas draws core\'s golden', () => {
  // The golden is core's (loadDisplayDomain.sampleRows20.test.ts). 2.0.10 drew its stale records list
  // as a placeholder; the reader now loads such a table with its columns and without its rows (D37).
  // The golden is core's read without rows (what every older core draws); the canvas reads them, so the
  // valid table carries its three rows on top of exactly that, and the stale one none.
  it('the valid table with its columns and its rows, the stale one with its columns and no rows', async () => {
    fs.cpSync(path.join(TWINS, 'sample-rows-2.0'), root, { recursive: true });
    const golden = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages', 'core', 'test', 'fixtures', 'golden', 'sample-rows-2.0.catalog.display.json'), 'utf-8')) as Record<string, unknown>;
    const models = golden.models as Array<{ name: string; columns: Array<{ name: string }>; loadError?: unknown; sampleData?: unknown }>;
    const store = models.find((m) => m.name === 'dim_store')!;
    expect(store.loadError).toBeUndefined();
    expect(store.columns.map((c) => c.name)).toEqual(['store_key', 'store_name', 'opened_on']);
    expect(models.some((m) => 'sampleData' in m)).toBe(false);
    const canvas = drawn(await canvasOf('gold/diagrams/catalog.dbml'));
    const canvasModels = canvas.models as Array<{ name: string; sampleData?: { columns: string[]; totalRows: number } }>;
    expect(canvasModels.find((m) => m.name === 'dim_product')?.sampleData).toMatchObject({ columns: ['product_name', 'list_price', 'is_active'], totalRows: 3 });
    expect('sampleData' in canvasModels.find((m) => m.name === 'dim_store')!).toBe(false);
    for (const m of canvasModels) delete m.sampleData;
    expect(canvas).toEqual(drawn(golden));
  });
});

/** sales.dbml without its import of customers.dbml (which holds three Refs between its tables). */
function withDrift(): void {
  fs.cpSync(NATIVE, root, { recursive: true });
  const file = at('gold/diagrams/sales.dbml');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace("use * from '../relationships/customers.dbml'\n", ''));
}

describe('drift: a Ref between two of the diagram\'s tables in a file it does not import', () => {
  it('is drawn by neither side, and the canvas says so in a note on every load (never a toast)', async () => {
    withDrift();
    const core = drawn(await coreOf('gold/diagrams/sales.dbml'));
    const canvas = drawn(await canvasOf('gold/diagrams/sales.dbml'));
    expect(canvas).toEqual(core);
    const edges = (canvas.relationships as Array<{ fromModel: string; toModel: string }>).map((r) => `${r.fromModel}>${r.toModel}`);
    expect(edges).not.toContain('customer_profile>dim_region');
    expect(edges).not.toContain('dim_customer>dim_customer');
    expect(edges).toContain('fct_order>dim_customer');
    // The "not shown" note, worked out after the diagram has gone out.
    const noted = async (): Promise<Array<{ code: string; file?: string; action?: string }>> => {
      for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      const all = lastPanel._postedMessages.filter((m) => (m as { type: string }).type === 'filesNotShown') as Array<{ payload: { items: Array<{ code: string; file?: string; action?: string }> } }>;
      return all[all.length - 1]?.payload.items ?? [];
    };
    const note = { code: 'relationshipsNotImported', file: '.erd-studio/gold/relationships/customers.dbml', action: 'addRelationshipsImports' };
    expect(await noted()).toEqual([expect.objectContaining(note)]);
    expect(warnings.filter((w) => w.includes('customers.dbml'))).toEqual([]);
    // On every load, for as long as it is true: not once per session.
    await lastPanel._simulateMessage({ type: 'ready' });
    expect(lastPanel._postedMessages.filter((m) => (m as { type: string }).type === 'domainLoaded')).toHaveLength(2);
    expect(await noted()).toEqual([expect.objectContaining(note)]);
    expect(warnings.filter((w) => w.includes('customers.dbml'))).toEqual([]);
  });

  it('the filter is display-only: the library (what an edit plans against) still holds the hidden Refs', async () => {
    withDrift();
    const { subjectAreaService, tables } = buildProvider();
    const unified = subjectAreaService.getSubjectArea(at('gold/diagrams/sales.dbml'));
    const profile = unified.logical.models.find((m) => m.name === 'customer_profile');
    expect(profile?.relationships?.some((r) => r.toModel === 'dim_region') ?? false).toBe(false);
    expect(tables.getTable('customer_profile')?.relationships?.some((r) => r.toModel === 'dim_region')).toBe(true);
    expect(subjectAreaService.relationshipsImportDrift(at('gold/diagrams/sales.dbml'))).toEqual(['gold/relationships/customers.dbml']);
  });
});

describe('a table name in two layers', () => {
  it('a member resolves by the diagram\'s use path first, as core does, not by the library\'s choice by name', async () => {
    fs.cpSync(NATIVE, root, { recursive: true });
    // A second dim_region, in silver, with its own columns; gold's copy comes first in the library.
    fs.mkdirSync(at('silver/tables/silver'), { recursive: true });
    fs.writeFileSync(at('silver/tables/silver/dim_region.dbml'), 'Table silver.dim_region {\n  region_id INT [pk]\n  name VARCHAR\n}\n');
    fs.writeFileSync(at('silver/diagrams/regions.dbml'), [
      'Project regions {',
      "  erd_schema_version: '7'",
      "  erd_layout: '''",
      '    dim_date 40 40',
      '    dim_region 400 40',
      "  '''",
      '}',
      '',
      "use { table calendar.dim_date } from '../tables/calendar/dim_date.dbml'",
      "use { table silver.dim_region } from '../tables/silver/dim_region.dbml'",
      '',
    ].join('\n'));
    const { tables } = buildProvider();
    expect(tables.findTableFile('dim_region')).toBe(at('gold/tables/gold/dim_region.dbml'));
    const core = drawn(await coreOf('silver/diagrams/regions.dbml'));
    const canvas = drawn(await canvasOf('silver/diagrams/regions.dbml'));
    expect(canvas).toEqual(core);
    const region = (canvas.models as Array<{ name: string; columns: Array<{ name: string }> }>).find((m) => m.name === 'dim_region');
    expect(region?.columns.map((c) => c.name)).toEqual(['region_id', 'name']);
  });
});

describe('a relationship stored twice, once in a file the diagram imports and once in one it does not', () => {
  it('is drawn on both sides, whichever copy the library keeps, and raises no drift warning', async () => {
    fs.cpSync(NATIVE, root, { recursive: true });
    // a_dup.dbml sorts before customers.dbml, so the library keeps its copy of the link.
    fs.writeFileSync(at('gold/relationships/a_dup.dbml'), [
      "use { table gold.dim_customer } from '../tables/gold/dim_customer.dbml'",
      '',
      'Ref parent: gold.dim_customer.parent_customer_key >? gold.dim_customer.customer_key',
      '',
    ].join('\n'));
    const core = drawn(await coreOf('gold/diagrams/sales.dbml'));
    const canvas = drawn(await canvasOf('gold/diagrams/sales.dbml'));
    expect(canvas).toEqual(core);
    const edges = (canvas.relationships as Array<{ fromModel: string; toModel: string }>).map((r) => `${r.fromModel}>${r.toModel}`);
    expect(edges).toContain('dim_customer>dim_customer');
    expect(warnings.filter((w) => w.includes('does not import'))).toEqual([]);
  });
});

describe('a pending line between two of the diagram\'s tables in a file it does not import', () => {
  it('is drawn by neither side, and raises the drift warning: the next edit imports its file (§2.4, pending lines count)', async () => {
    fs.cpSync(NATIVE, root, { recursive: true });
    fs.writeFileSync(at('gold/relationships/extra.dbml'), [
      '// erd-studio pending: Ref: gold.fct_order.region_code >? gold.dim_customer.customer_key',
      '',
    ].join('\n'));
    const core = drawn(await coreOf('gold/diagrams/sales.dbml'));
    const canvas = drawn(await canvasOf('gold/diagrams/sales.dbml'));
    expect(canvas).toEqual(core);
    const edges = (canvas.relationships as Array<{ fromModel: string; fromColumn: string; toModel: string }>).map((r) => `${r.fromModel}.${r.fromColumn}>${r.toModel}`);
    expect(edges).not.toContain('fct_order.region_code>dim_customer');
    const { subjectAreaService } = buildProvider();
    subjectAreaService.getSubjectArea(at('gold/diagrams/sales.dbml'));
    expect(subjectAreaService.relationshipsImportDrift(at('gold/diagrams/sales.dbml'))).toEqual(['gold/relationships/extra.dbml']);
  });

  it('once the diagram imports the file, both sides draw it and nothing drifts', async () => {
    fs.cpSync(NATIVE, root, { recursive: true });
    fs.writeFileSync(at('gold/relationships/extra.dbml'), [
      '// erd-studio pending: Ref: gold.fct_order.region_code >? gold.dim_customer.customer_key',
      '',
    ].join('\n'));
    const diagram = at('gold/diagrams/sales.dbml');
    const text = fs.readFileSync(diagram, 'utf-8');
    const anchor = "use * from '../relationships/";
    expect(text).toContain(anchor);
    fs.writeFileSync(diagram, text.replace(anchor, `use * from '../relationships/extra.dbml'\n${anchor}`));
    const core = drawn(await coreOf('gold/diagrams/sales.dbml'));
    const canvas = drawn(await canvasOf('gold/diagrams/sales.dbml'));
    expect(canvas).toEqual(core);
    const edges = (canvas.relationships as Array<{ fromModel: string; fromColumn: string; toModel: string }>).map((r) => `${r.fromModel}.${r.fromColumn}>${r.toModel}`);
    expect(edges).toContain('fct_order.region_code>dim_customer');
    const { subjectAreaService } = buildProvider();
    subjectAreaService.getSubjectArea(diagram);
    expect(subjectAreaService.relationshipsImportDrift(diagram)).toEqual([]);
  });
});

describe('an unlinked member whose table has a .dbml file now', () => {
  it('counts as a member for its live Refs: a file holding one it does not import drifts, as the next edit imports it (D26, §2.4)', () => {
    fs.cpSync(NATIVE, root, { recursive: true });
    const regionRef = 'Ref region: gold.fct_order.(region_code, country_code) >? gold.dim_region.(region_code, country_code)\n';
    const gold = fs.readFileSync(at('gold/relationships/gold.dbml'), 'utf-8');
    expect(gold).toContain(regionRef);
    fs.writeFileSync(at('gold/relationships/gold.dbml'), gold.replace(regionRef, ''));
    fs.writeFileSync(at('gold/relationships/region.dbml'), [
      "use { table gold.dim_region } from '../tables/gold/dim_region.dbml'",
      "use { table gold.fct_order } from '../tables/gold/fct_order.dbml'",
      '',
      regionRef,
    ].join('\n'));
    const diagram = at('gold/diagrams/sales.dbml');
    const regionUse = "use { table gold.dim_region } from '../tables/gold/dim_region.dbml'\n";
    const text = fs.readFileSync(diagram, 'utf-8');
    expect(text).toContain(regionUse);
    fs.writeFileSync(diagram, text.replace(regionUse, '').replace('  erd_layout_options', "  erd_unlinked_tables: 'dim_region'\n  erd_layout_options"));
    const { subjectAreaService } = buildProvider();
    subjectAreaService.getSubjectArea(diagram);
    expect(subjectAreaService.relationshipsImportDrift(diagram)).toEqual(['gold/relationships/region.dbml']);
  });
});

describe('an unlinked member whose .dbml table sits outside the folders the diagram\'s use lines name', () => {
  /** silver's diagram draws fct (a use line) and dim_x (erd_unlinked_tables), whose file is in gold. */
  function seed(): string {
    const write = (rel: string, text: string): void => {
      fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
      fs.writeFileSync(at(rel), text);
    };
    write('layers.json', JSON.stringify({ schemaVersion: 1, layers: [{ id: 'silver', label: 'Silver' }, { id: 'gold', label: 'Gold' }] }));
    write('silver/tables/silver/fct.dbml', 'Table silver.fct {\n  id int [pk]\n}\n');
    write('gold/tables/gold/dim_x.dbml', 'Table gold.dim_x {\n  x_key int [pk]\n}\n');
    write('silver/diagrams/d.dbml', "use { table silver.fct } from '../tables/silver/fct.dbml'\n\nProject d {\n  erd_schema_version: '7'\n  erd_unlinked_tables: 'dim_x'\n}\n");
    return 'silver/diagrams/d.dbml';
  }

  it('is drawn missing by both sides (core cannot list folders), until an edit gives it a use line', async () => {
    const diagram = seed();
    const core = drawn(await coreOf(diagram));
    const canvas = drawn(await canvasOf(diagram));
    expect(canvas).toEqual(core);
    const dimX = (canvas.models as Array<{ name: string; columns?: unknown[] }>).find((m) => m.name === 'dim_x');
    expect(dimX?.columns ?? []).toEqual([]);
  });

  it('one in a folder a use line names is drawn with its columns by both sides', async () => {
    const diagram = seed();
    fs.mkdirSync(at('silver/tables/silver'), { recursive: true });
    fs.renameSync(at('gold/tables/gold/dim_x.dbml'), at('silver/tables/silver/dim_x.dbml'));
    fs.writeFileSync(at('silver/tables/silver/dim_x.dbml'), 'Table silver.dim_x {\n  x_key int [pk]\n}\n');
    const core = drawn(await coreOf(diagram));
    const canvas = drawn(await canvasOf(diagram));
    expect(canvas).toEqual(core);
    const dimX = (canvas.models as Array<{ name: string; columns?: unknown[] }>).find((m) => m.name === 'dim_x');
    expect(dimX?.columns).toHaveLength(1);
  });
});

describe('two tables of one name in different schema folders, a file gone (owner decision B)', () => {
  const TWIN = path.join(TWINS, 'same-name-two-schemas');

  it('the diagram of both, bqs/addresse.dbml deleted: both sides draw bqs.addresse missing, never with ccc\'s columns', async () => {
    fs.cpSync(TWIN, root, { recursive: true });
    fs.rmSync(at('bronze/tables/bqs/addresse.dbml'));
    const core = drawn(await coreOf('bronze/diagrams/kunden.dbml'));
    const canvas = drawn(await canvasOf('bronze/diagrams/kunden.dbml'));
    expect(canvas).toEqual(core);
    const bqs = (canvas.models as Array<{ name: string; columns?: unknown[] }>).find((m) => m.name === 'bqs.addresse');
    expect(bqs?.columns ?? []).toEqual([]);
  });

  it('a diagram of bqs.addresse and ccc.kunde, bqs/addresse.dbml deleted: both sides read the one other addresse, which no member\'s line names', async () => {
    fs.cpSync(TWIN, root, { recursive: true });
    fs.rmSync(at('bronze/tables/bqs/addresse.dbml'));
    fs.writeFileSync(at('bronze/diagrams/stale.dbml'), [
      "Project stale {\n  erd_schema_version: '7'\n}",
      "use { table bqs.addresse } from '../tables/bqs/addresse.dbml'",
      "use { table ccc.kunde } from '../tables/ccc/kunde.dbml'",
      '',
    ].join('\n'));
    const core = drawn(await coreOf('bronze/diagrams/stale.dbml'));
    const canvas = drawn(await canvasOf('bronze/diagrams/stale.dbml'));
    expect(canvas).toEqual(core);
  });

  it('a diagram whose lines name three schema folders, bqs/addresse.dbml deleted, ccc and ddd each holding an addresse no member reads: both sides draw it missing', async () => {
    fs.cpSync(TWIN, root, { recursive: true });
    fs.rmSync(at('bronze/tables/bqs/addresse.dbml'));
    fs.mkdirSync(at('bronze/tables/ddd'), { recursive: true });
    fs.writeFileSync(at('bronze/tables/ddd/addresse.dbml'), fs.readFileSync(at('bronze/tables/ccc/addresse.dbml'), 'utf-8').replace('ccc.addresse', 'ddd.addresse'));
    fs.writeFileSync(at('bronze/tables/ddd/kunde.dbml'), fs.readFileSync(at('bronze/tables/ccc/kunde.dbml'), 'utf-8').replace('ccc.kunde', 'ddd.kunde'));
    fs.writeFileSync(at('bronze/diagrams/three.dbml'), [
      "Project three {\n  erd_schema_version: '7'\n}",
      "use { table bqs.addresse } from '../tables/bqs/addresse.dbml'",
      "use { table ccc.kunde } from '../tables/ccc/kunde.dbml'",
      "use { table ddd.kunde } from '../tables/ddd/kunde.dbml'",
      '',
    ].join('\n'));
    const core = drawn(await coreOf('bronze/diagrams/three.dbml'));
    const canvas = drawn(await canvasOf('bronze/diagrams/three.dbml'));
    expect(canvas).toEqual(core);
    const addresse = (canvas.models as Array<{ name: string; columns?: unknown[] }>).find((m) => m.name === 'addresse');
    expect(addresse?.columns ?? []).toEqual([]);
  });
});

describe('an unqualified Ref end two schema folders share (core rule 3 counts the file\'s own use lines)', () => {
  const TWIN = path.join(TWINS, 'same-name-two-schemas');

  it('the ccc-only diagram: neither side draws `ccc.kunde.full_name > addresse.street`, whose file imports addresse from bqs and ccc', async () => {
    fs.cpSync(TWIN, root, { recursive: true });
    fs.appendFileSync(at('bronze/relationships/bronze.dbml'), 'Ref: ccc.kunde.full_name > addresse.street\n');
    const core = drawn(await coreOf('bronze/diagrams/ccc.dbml'));
    const canvas = drawn(await canvasOf('bronze/diagrams/ccc.dbml'));
    expect(canvas).toEqual(core);
    const lines = (canvas.relationships as Array<{ fromColumn: string; toColumn: string }>).map((r) => `${r.fromColumn}>${r.toColumn}`);
    expect(lines).toContain('addresse_id>id');
    expect(lines).not.toContain('full_name>street');
  });
});

describe('a Ref end whose relationships file says it means another schema folder\'s table of its name (core sees only the diagram\'s)', () => {
  const TWIN = path.join(TWINS, 'same-name-two-schemas');

  /** The ccc tables on a diagram importing only `relationships/r.dbml` (`lines`); the twins' own relationships file gone. */
  function seed(lines: string[], options: { unqualifiedTables?: boolean } = {}): void {
    fs.cpSync(TWIN, root, { recursive: true });
    fs.rmSync(at('bronze/relationships/bronze.dbml'));
    if (options.unqualifiedTables) {
      for (const file of ['bqs/addresse', 'bqs/kunde', 'ccc/addresse', 'ccc/kunde']) {
        const p = at(`bronze/tables/${file}.dbml`);
        fs.writeFileSync(p, fs.readFileSync(p, 'utf-8').replace(/^Table \w+\./m, 'Table '));
      }
    }
    const q = options.unqualifiedTables ? '' : 'ccc.';
    fs.writeFileSync(at('bronze/diagrams/cc.dbml'), [
      "Project cc {\n  erd_schema_version: '7'\n}",
      `use { table ${q}addresse } from '../tables/ccc/addresse.dbml'`,
      `use { table ${q}kunde } from '../tables/ccc/kunde.dbml'`,
      "use * from '../relationships/r.dbml'",
      '',
    ].join('\n'));
    fs.writeFileSync(at('bronze/relationships/r.dbml'), [...lines, ''].join('\n'));
  }

  async function bothDraw(): Promise<string[]> {
    const core = drawn(await coreOf('bronze/diagrams/cc.dbml'));
    const canvas = drawn(await canvasOf('bronze/diagrams/cc.dbml'));
    // The lines each side draws (a table declaring no schema shows its folder in core, not on the canvas: another matter).
    expect(canvas.relationships).toEqual(core.relationships);
    return (canvas.relationships as Array<{ fromModel: string; toModel: string }>).map((r) => `${r.fromModel}>${r.toModel}`);
  }

  it('the file imports both names from bqs only, by qualified specifiers, and its Ref is unqualified: neither side draws it on ccc\'s tables', async () => {
    seed([
      "use { table bqs.addresse } from '../tables/bqs/addresse.dbml'",
      "use { table bqs.kunde } from '../tables/bqs/kunde.dbml'",
      'Ref: kunde.addresse_id > addresse.id',
    ]);
    expect(await bothDraw()).toEqual([]);
  });

  it('the same with unqualified specifiers from bqs: neither side draws it', async () => {
    seed([
      "use { table addresse } from '../tables/bqs/addresse.dbml'",
      "use { table kunde } from '../tables/bqs/kunde.dbml'",
      'Ref: kunde.addresse_id > addresse.id',
    ]);
    expect(await bothDraw()).toEqual([]);
  });

  it('tables that declare no schema, the file\'s own use lines naming bqs\'s files: neither side draws it', async () => {
    seed([
      "use { table addresse } from '../tables/bqs/addresse.dbml'",
      "use { table kunde } from '../tables/bqs/kunde.dbml'",
      'Ref: kunde.addresse_id > addresse.id',
    ], { unqualifiedTables: true });
    expect(await bothDraw()).toEqual([]);
  });

  it('control: the file imports ccc\'s tables, and both sides draw its Ref', async () => {
    seed([
      "use { table ccc.addresse } from '../tables/ccc/addresse.dbml'",
      "use { table ccc.kunde } from '../tables/ccc/kunde.dbml'",
      'Ref: ccc.kunde.addresse_id > ccc.addresse.id',
    ]);
    expect(await bothDraw()).toEqual(['kunde>addresse']);
  });
});

describe('a qualified Ref end naming a schema folder that has no table of its name, on a diagram showing one of two such tables (never guessed)', () => {
  const TWIN = path.join(TWINS, 'same-name-two-schemas');

  /** bqs.kunde and ccc.addresse on a diagram importing only `relationships/r.dbml`, whose Ref names `zzz.addresse`. */
  function seed(): string {
    fs.cpSync(TWIN, root, { recursive: true });
    fs.rmSync(at('bronze/relationships/bronze.dbml'));
    fs.writeFileSync(at('bronze/diagrams/mix.dbml'), [
      "Project mix {\n  erd_schema_version: '7'\n}",
      "use { table bqs.kunde } from '../tables/bqs/kunde.dbml'",
      "use { table ccc.addresse } from '../tables/ccc/addresse.dbml'",
      "use * from '../relationships/r.dbml'",
      '',
    ].join('\n'));
    fs.writeFileSync(at('bronze/relationships/r.dbml'), [
      "use { table bqs.kunde } from '../tables/bqs/kunde.dbml'",
      'Ref: bqs.kunde.addresse_id > zzz.addresse.id',
      '',
    ].join('\n'));
    return 'bronze/diagrams/mix.dbml';
  }

  it('neither side draws kunde > addresse: bqs has an addresse too, and zzz names neither', async () => {
    const diagram = seed();
    const core = drawn(await coreOf(diagram));
    const canvas = drawn(await canvasOf(diagram));
    expect(canvas).toEqual(core);
    expect(canvas.relationships).toEqual([]);
  });

  it('control: with bqs\'s addresse gone, the one addresse is the Ref\'s, as it always drew (rule 4), on both sides', async () => {
    const diagram = seed();
    fs.rmSync(at('bronze/tables/bqs/addresse.dbml'));
    const core = drawn(await coreOf(diagram));
    const canvas = drawn(await canvasOf(diagram));
    expect(canvas).toEqual(core);
    expect((canvas.relationships as Array<{ fromModel: string; toModel: string }>).map((r) => `${r.fromModel}>${r.toModel}`)).toEqual(['kunde>addresse']);
  });
});
