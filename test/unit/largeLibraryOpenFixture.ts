/**
 * A generated project of the shape that made opening a small diagram cost
 * time and memory in proportion to the whole library (an imported CRM
 * schema): one big layer of thousands of tables of mixed width (some
 * hundreds of columns wide), ONE relationships file holding tens of
 * thousands of Refs, hub tables thousands of other tables point at (audit
 * columns such as `created_by` → the user table), and beside it an unrelated
 * small layer with a diagram of its own. Invented names only. Shared by
 * `largeLibraryOpen.test.ts` (counts) and `largeLibraryOpen.budget.test.ts`
 * (time); not a test file.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { createMockTextDocument, createMockWebviewPanel } from '../__mocks__/vscode';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SelectorsService } from '../../src/services/selectorsService';
import { OwnWriteTracker } from '../../src/services/ownWriteTracker';
import type { ManifestService } from '../../src/services/manifestService';
import type { YmlParserService } from '../../src/services/ymlParserService';
import type { TemplateService } from '../../src/services/templateService';

/** The big layer and its one schema folder. */
export const BIG = 'crm';
/** The hub tables: every other big-layer table points at them. */
export const HUBS = ['app_user', 'business_unit', 'currency'] as const;
/** The small, unrelated layer. */
export const SMALL = 'shop';
export const SMALL_TABLES = ['shop_customer', 'shop_order', 'shop_order_line', 'shop_product'] as const;
/** The big layer's diagram: a hub and three ordinary tables. */
export const BIG_DIAGRAM_MEMBERS = ['app_user', 'tbl_0007', 'tbl_0420', 'tbl_1999'] as const;

const HEADER = '// ERD Studio relationships: Refs only.\n';

/** A small deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface LargeLibrary {
  root: string;
  semantic: string;
  /** Every big-layer table name. */
  tables: string[];
  /** Each table's own Refs' targets (the FK end's table → the tables its Refs point at). */
  targetsOf: Map<string, Set<string>>;
  /** How many Refs the big relationships file holds. */
  refCount: number;
  /** Inbound Refs per hub. */
  hubInDegree: Map<string, number>;
  bigRelationshipsFile: string;
  smallRelationshipsFile: string;
  smallDiagram: string;
  bigDiagram: string;
}

/** Write the project under a fresh temporary folder. `tableCount` ≥ 2,000 for the shape the tests need. */
export function writeLargeLibrary(tableCount = 2100, seed = 7): LargeLibrary {
  const random = rng(seed);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-large-open-'));
  const semantic = path.join(root, '.erd-studio');
  const write = (rel: string, text: string): string => {
    const file = path.join(semantic, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  write('layers.json', JSON.stringify({
    schemaVersion: 1,
    layers: [
      { id: SMALL, label: 'Shop', abbreviation: 'SHP', color: '#cd7f32', creatable: true, order: 1 },
      { id: BIG, label: 'CRM', abbreviation: 'CRM', color: '#336699', creatable: true, order: 2 },
    ],
  }, null, 2) + '\n');

  // The big layer: hubs first, then the ordinary tables, some of them very wide.
  const tables = [...HUBS, ...Array.from({ length: tableCount - HUBS.length }, (_, i) => `tbl_${String(i).padStart(4, '0')}`)];
  const AUDIT = ['created_by', 'modified_by', 'owner_id', 'owning_unit', 'currency_id'];
  for (const [i, name] of tables.entries()) {
    const width = i % 97 === 0 ? 400 : 8 + Math.floor(random() * 50);
    const columns = [`  id uuid [pk]`, ...AUDIT.map((c) => `  ${c} uuid`), ...Array.from({ length: width }, (_, c) => `  col_${c} varchar [note: 'Column ${c} of ${name}.']`)];
    for (let r = 0; r < 10; r++) columns.push(`  ref_${r} uuid`);
    write(`${BIG}/tables/${BIG}/${name}.dbml`, `Table ${BIG}.${name} {\n  Note: 'Generated table ${i}.'\n\n${columns.join('\n')}\n}\n`);
  }

  // One relationships file: every table's audit columns → the hubs, and ten Refs to other tables.
  const targetsOf = new Map<string, Set<string>>();
  const hubInDegree = new Map<string, number>(HUBS.map((h) => [h, 0]));
  const refs: string[] = [];
  const addRef = (owner: string, column: string, target: string): void => {
    refs.push(`Ref: ${BIG}.${owner}.${column} >? ${BIG}.${target}.id`);
    (targetsOf.get(owner) ?? targetsOf.set(owner, new Set()).get(owner)!).add(target);
    if (hubInDegree.has(target)) hubInDegree.set(target, hubInDegree.get(target)! + 1);
  };
  for (const [i, name] of tables.entries()) {
    addRef(name, 'created_by', 'app_user');
    addRef(name, 'modified_by', 'app_user');
    addRef(name, 'owner_id', 'app_user');
    addRef(name, 'owning_unit', 'business_unit');
    addRef(name, 'currency_id', 'currency');
    for (let r = 0; r < 10; r++) {
      // Mostly near neighbours, some anywhere: never itself.
      const j = random() < 0.7 ? (i + 1 + Math.floor(random() * 40)) % tables.length : Math.floor(random() * tables.length);
      if (j !== i) addRef(name, `ref_${r}`, tables[j]);
    }
  }
  refs.sort();
  const uses = tables.map((t) => `use { table ${BIG}.${t} } from '../tables/${BIG}/${t}.dbml'`);
  const bigRelationshipsFile = write(`${BIG}/relationships/${BIG}.dbml`, `${HEADER}${uses.join('\n')}\n\n${refs.join('\n')}\n`);
  write(`${BIG}/diagrams/core.dbml`, diagramText('core', BIG_DIAGRAM_MEMBERS.map((t) => ({ schema: BIG, name: t })), `${BIG}.dbml`));

  // The small layer, with its own relationships file and diagram.
  for (const name of SMALL_TABLES) {
    write(`${SMALL}/tables/${SMALL}/${name}.dbml`, `Table ${SMALL}.${name} {\n  id int [pk]\n  customer_id int\n  order_id int\n  product_id int\n}\n`);
  }
  const smallRefs = [
    `Ref: ${SMALL}.shop_order.customer_id >? ${SMALL}.shop_customer.id`,
    `Ref: ${SMALL}.shop_order_line.order_id >? ${SMALL}.shop_order.id`,
    `Ref: ${SMALL}.shop_order_line.product_id >? ${SMALL}.shop_product.id`,
  ];
  const smallUses = SMALL_TABLES.map((t) => `use { table ${SMALL}.${t} } from '../tables/${SMALL}/${t}.dbml'`);
  const smallRelationshipsFile = write(`${SMALL}/relationships/${SMALL}.dbml`, `${HEADER}${smallUses.join('\n')}\n\n${smallRefs.join('\n')}\n`);
  write(`${SMALL}/diagrams/orders.dbml`, diagramText('orders', SMALL_TABLES.map((t) => ({ schema: SMALL, name: t })), `${SMALL}.dbml`));

  return {
    root,
    semantic,
    tables,
    targetsOf,
    refCount: refs.length,
    hubInDegree,
    bigRelationshipsFile,
    smallRelationshipsFile,
    smallDiagram: path.join(semantic, SMALL, 'diagrams', 'orders.dbml'),
    bigDiagram: path.join(semantic, BIG, 'diagrams', 'core.dbml'),
  };
}

function diagramText(name: string, members: ReadonlyArray<{ schema: string; name: string }>, relationshipsFile: string): string {
  const uses = members.map((m) => `use { table ${m.schema}.${m.name} } from '../tables/${m.schema}/${m.name}.dbml'`);
  const layout = members.map((m, i) => `    ${m.name} ${40 + (i % 3) * 420} ${40 + Math.floor(i / 3) * 600}`);
  return `${uses.join('\n')}\nuse * from '../relationships/${relationshipsFile}'\n\nProject ${name} {\n  erd_schema_version: '7'\n  erd_layout: '''\n${layout.join('\n')}\n  '''\n}\n`;
}

/**
 * A provider over `root`, as the extension builds one (no dbt; logical only).
 * `dbt`: as in a dbt project whose schema yml is not read yet instead, each
 * dbt read (manifest, schema yml) told to `onRead` as it starts and ends.
 */
export function buildLargeLibraryProvider(
  root: string,
  options: { dbt?: { onRead: (event: 'manifest:start' | 'manifest:end' | 'yml:start' | 'yml:end') => void } } = {},
): { provider: SemanticEditorProvider; library: TableLibraryService } {
  const dbt = options.dbt;
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const library = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(library);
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
    context,
    subjectAreaService,
    {
      loadManifest: async () => {
        dbt?.onRead('manifest:start');
        await new Promise((resolve) => setTimeout(resolve, 5));
        dbt?.onRead('manifest:end');
        return empty;
      },
      getManifestPath: () => path.join(root, 'target', 'manifest.json'),
    } as unknown as ManifestService,
    {
      loadYmlData: async () => {
        dbt?.onRead('yml:start');
        await new Promise((resolve) => setTimeout(resolve, 5));
        dbt?.onRead('yml:end');
        return { models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map() };
      },
      ...(dbt ? { peekYmlData: () => undefined } : {}),
    } as unknown as YmlParserService,
    { loadTemplates: () => [] } as unknown as TemplateService,
    layerService,
    root,
    new SelectorsService(subjectAreaService, root, '.erd-studio'),
    library,
    new OwnWriteTracker(),
  );
  provider.setLogicalOnly(dbt === undefined);
  return { provider, library };
}

export interface OpenedCanvas {
  posted: Array<{ type: string; payload?: unknown }>;
  document: ReturnType<typeof createMockTextDocument>;
}

/**
 * Open `diagram` on `provider` as VS Code does (resolve, then the webview's
 * `ready`), and wait until the work that follows the first paint (the canvas
 * context and the "not shown" notes) has posted.
 */
export async function openCanvas(provider: SemanticEditorProvider, diagram: string): Promise<OpenedCanvas> {
  const document = createMockTextDocument(diagram, fs.readFileSync(diagram, 'utf-8'), { persist: true });
  (vscode.workspace.textDocuments as unknown[]).push(document);
  const panel = createMockWebviewPanel();
  await provider.resolveCustomTextEditor(document as never, panel as never, {} as never);
  await panel._simulateMessage({ type: 'ready' });
  const posted = panel._postedMessages as Array<{ type: string; payload?: unknown }>;
  const deadline = Date.now() + 60_000;
  while (!(posted.some((m) => m.type === 'canvasContext') && posted.some((m) => m.type === 'filesNotShown'))) {
    if (Date.now() > deadline) throw new Error(`no canvas context and notes for ${diagram}: ${posted.map((m) => m.type).join(', ')}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return { posted, document };
}

/** The table files `library` has read (its DBML parse cache), relative to the semantic dir with `/`. */
export function tableFilesRead(library: TableLibraryService, semantic: string): string[] {
  return [...(library as unknown as { dbmlCache: Map<string, unknown> }).dbmlCache.keys()]
    .map((p) => path.relative(semantic, p).split(path.sep).join('/'))
    .sort();
}

/** The relationships files `library` has parsed (its reading cache), relative to the semantic dir with `/`. */
export function relationshipsFilesParsed(library: TableLibraryService, semantic: string): string[] {
  return [...(library as unknown as { relationshipsCache: Map<string, unknown> }).relationshipsCache.keys()]
    .map((p) => path.relative(semantic, p).split(path.sep).join('/'))
    .sort();
}
