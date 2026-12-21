/**
 * #449: a dbt project whose models declare no columns. Real files on disk
 * through the real yml, manifest and catalog services; nothing of dbtDraft is mocked.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { _resetMockWorkspace, createMockTextDocument, createMockWebviewPanel } from '../__mocks__/vscode';
import { DBT_COLUMNS_GUIDE_URL, DBT_GUIDE_BUTTON, DRAW_FROM_CATALOG_BUTTON, drawFromDbt, type DrawFromDbtDeps } from '../../src/commands/drawFromDbt';
import { extractCatalogData } from '../../src/services/catalogService';
import { nothingToDraw, nothingToDrawMessage, withCatalogColumns } from '../../src/services/dbtNoColumns';
import { listDraftModels, seedTableFromDbt } from '../../src/services/dbtDraft';
import { MORE_STARTS_LABEL, OTHER_STARTS_ARG, START_COMMAND } from '../../src/types/startActions';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { CatalogService } from '../../src/services/catalogService';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { ManifestService } from '../../src/services/manifestService';
import { SelectorsService } from '../../src/services/selectorsService';
import { telemetry } from '../../src/services/telemetryService';
import { TemplateService } from '../../src/services/templateService';
import { YmlParserService } from '../../src/services/ymlParserService';
import { fakeDraftPreview } from './helpers/draftDriver';

const NAMES = ['stg_orders', 'dim_customer', 'fct_order'];
const FOLDER: Record<string, string> = { stg_orders: 'staging', dim_customer: 'marts', fct_order: 'marts' };
const COLUMNS: Record<string, string[]> = {
  stg_orders: ['ORDER_ID', 'STATUS'],
  dim_customer: ['CUSTOMER_ID', 'CUSTOMER_NAME'],
  fct_order: ['ORDER_ID', 'CUSTOMER_ID', 'AMOUNT'],
};
interface Shape { models?: string[]; yml?: boolean; manifest?: boolean; catalog?: boolean; documented?: string }

let root: string;
const put = (rel: string, text: string): void => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

function project({ models = NAMES, yml = true, manifest = true, catalog = false, documented }: Shape = {}): void {
  put('dbt_project.yml', 'name: shop\nversion: "1.0"\nprofile: shop\nmodel-paths: ["models"]\n');
  fs.mkdirSync(path.join(root, 'models'), { recursive: true });
  for (const n of models) put(`models/${FOLDER[n]}/${n}.sql`, 'select 1 as id\n');
  if (yml && models.length > 0) {
    put('models/schema.yml', `version: 2\nmodels:\n${models.map((n) => `  - name: ${n}\n    description: ${n} table\n`
      + (n === documented ? '    columns:\n      - name: customer_id\n' : '')).join('')}`);
  }
  if (manifest) {
    put('target/manifest.json', JSON.stringify({
      metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/manifest/v12.json', dbt_version: '1.9.1', project_name: 'shop', adapter_type: 'snowflake' },
      nodes: Object.fromEntries(models.map((n) => [`model.shop.${n}`, {
        unique_id: `model.shop.${n}`, resource_type: 'model', package_name: 'shop', name: n, alias: n, database: 'DB', schema: 'PUBLIC',
        path: `${FOLDER[n]}/${n}.sql`, original_file_path: `models/${FOLDER[n]}/${n}.sql`, fqn: ['shop', FOLDER[n], n],
        description: '', columns: n === documented ? { customer_id: { name: 'customer_id' } } : {},
        config: { enabled: true, materialized: 'table' }, tags: [], meta: {}, depends_on: { nodes: [], macros: [] },
      }])),
      sources: {}, disabled: {}, parent_map: {}, child_map: {},
    }));
  }
  if (catalog) {
    put('target/catalog.json', JSON.stringify({
      metadata: { generated_at: '2026-12-01T00:00:00Z' }, sources: {},
      nodes: Object.fromEntries(models.map((n) => [`model.shop.${n}`, {
        unique_id: `model.shop.${n}`, metadata: { type: 'BASE TABLE', schema: 'PUBLIC', name: n.toUpperCase(), database: 'DB', comment: null },
        columns: Object.fromEntries(COLUMNS[n].map((c, i) => [c, { name: c, type: 'TEXT', index: i + 1, comment: null }])), stats: {},
      }])),
    }));
  }
}

function services() {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const tableLibraryService = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(tableLibraryService);
  return {
    layerService, subjectAreaService, tableLibraryService,
    manifestService: new ManifestService({ parseInProcess: true }), ymlParserService: new YmlParserService(), catalogService: new CatalogService(),
  };
}

function deps(extra: Partial<DrawFromDbtDeps> = {}): DrawFromDbtDeps {
  const s = services();
  return {
    workspaceRoot: root, semanticDir: '.erd-studio', modelPaths: ['models'],
    layerService: s.layerService, subjectAreaService: s.subjectAreaService, tableLibraryService: s.tableLibraryService,
    // As extension.ts wires it.
    loadDbt: async () => {
      const ymlData = await s.ymlParserService.loadYmlData(root);
      const manifest = await s.manifestService.loadManifest(root);
      const catalog = await s.catalogService.loadCatalog(root);
      return { ymlData, manifest: s.manifestService.isMissing ? undefined : manifest, catalog: catalog ?? undefined };
    },
    validateDomainName: () => undefined, onWritten: () => undefined, ...extra,
  };
}

let info: ReturnType<typeof vi.spyOn>;
let features: ReturnType<typeof vi.spyOn>;
const said = (): { message: string; buttons: string[] }[] =>
  info.mock.calls.map((c: unknown[]) => ({ message: String(c[0]), buttons: c.slice(1).filter((b): b is string => typeof b === 'string') }));
const counted = (): string[] => features.mock.calls.map((c: unknown[]) => String(c[0]));

beforeEach(() => {
  _resetMockWorkspace();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-449-'));
  info = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined as never);
  features = vi.spyOn(telemetry, 'feature');
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

const press = (label: string): void => {
  info.mockImplementation((async (_m: string, ...items: unknown[]) => items.find((i) => i === label)) as never);
};

async function draw(): Promise<{ message: string; buttons: string[] }> {
  const preview = fakeDraftPreview(['discard']);
  await drawFromDbt(deps({ draft: { preview, trigger: 'palette' } }));
  expect(preview.drafts).toHaveLength(0);
  expect(said()).toHaveLength(1);
  return said()[0];
}

const NO_COLUMNS = 'ERD Studio found 3 dbt models, but none lists its columns in a schema .yml file';

describe('Import from dbt when no model lists its columns (#449)', () => {
  it.each([
    ['a schema yml with no columns:', {}],
    ['only .sql files', { yml: false }],
    ['only .sql files, never compiled', { yml: false, manifest: false }],
  ] as const)('%s: says how many models and why, with the guide and the other starts', async (_n, shape) => {
    project(shape);
    const { message, buttons } = await draw();
    expect(message).toBe(`${NO_COLUMNS}, so there is nothing to draw yet. Add columns: under each model you want, `
      + 'or run dbt docs generate once dbt has built them, then try again.');
    expect(buttons).toEqual([DBT_GUIDE_BUTTON, MORE_STARTS_LABEL]);
    expect(counted()).toEqual(['drawStarted', 'drawNoModels', 'drawNoModelsNoColumns']);
  });

  it.each([['with a', true], ['without a', false]] as const)('no models at all, %s manifest: its own sentence', async (_n, manifest) => {
    project({ models: [], manifest });
    const { message, buttons } = await draw();
    expect(message).toBe('This dbt project has no models yet, so there is nothing to import.');
    expect(buttons).toEqual([MORE_STARTS_LABEL]);
    expect(counted()).toEqual(['drawStarted', 'drawNoModels', 'drawNoModelsEmpty']);
  });

  it('with catalog.json: offers it first, says how old it is, and draws nothing unasked', async () => {
    project({ catalog: true });
    const { message, buttons } = await draw();
    expect(message).toBe(`${NO_COLUMNS}. catalog.json (written 1 December 2026) has the warehouse's columns for all of them, so you can draw from that instead.`);
    expect(buttons).toEqual([DRAW_FROM_CATALOG_BUTTON, DBT_GUIDE_BUTTON, MORE_STARTS_LABEL]);
    expect(counted()).toEqual(['drawStarted', 'drawNoModels', 'drawNoModelsNoColumns', 'drawNoModelsCatalogHasColumns']);
    expect(fs.existsSync(path.join(root, '.erd-studio'))).toBe(false);
  });

  it('the guide button opens the section that shows a columns: block; the other starts leave out Import from dbt', async () => {
    project();
    const open = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    press(DBT_GUIDE_BUTTON);
    await draw();
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(String(open.mock.calls[0][0])).toContain('docs/dbt.md');
    const anchor = DBT_COLUMNS_GUIDE_URL.split('#')[1].replace(/-/g, ' ');
    const guide = fs.readFileSync(path.resolve(__dirname, '../../docs/dbt.md'), 'utf-8');
    const section = guide.split(/^#{2,3} /m).find((s) => s.toLowerCase().startsWith(`${anchor}\n`));
    expect(section).toMatch(/^ {4}columns:$/m);

    info.mockClear();
    const run = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    press(MORE_STARTS_LABEL);
    await draw();
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(START_COMMAND, OTHER_STARTS_ARG));
  });

  it('the automatic draft stays silent, and never uses the catalog', async () => {
    project({ catalog: true });
    const drops: string[] = [];
    const preview = fakeDraftPreview(['discard']);
    await drawFromDbt(deps({ draft: { preview, trigger: 'sidebar', quiet: true, quietDrop: (r) => drops.push(r) } }));
    expect(said()).toEqual([]);
    expect(preview.drafts).toHaveLength(0);
    expect(drops).toEqual(['nothingFound']);
  });

  it('one model that lists its columns: the catalog makes no other model drawable', async () => {
    project({ catalog: true, documented: 'dim_customer' });
    const preview = fakeDraftPreview(['discard']);
    await drawFromDbt(deps({ draft: { preview, trigger: 'palette' } }));
    expect(said()).toEqual([]);
    expect(preview.last!.display.models.map((m) => m.name)).toEqual(['dim_customer']);
    expect(preview.last!.banner.notice).toBeUndefined();
  });
});

describe('Draw from catalog.json (#449)', () => {
  const drawn = (preview: ReturnType<typeof fakeDraftPreview>): Record<string, string[]> =>
    Object.fromEntries(preview.last!.display.models.map((m) => [m.name, m.columns.map((c) => c.name)]));

  it('draws the models with the catalog\'s columns, says so on the draft, and Keep writes them', async () => {
    project({ catalog: true });
    press(DRAW_FROM_CATALOG_BUTTON);
    const preview = fakeDraftPreview(['keep']);
    await drawFromDbt(deps({ draft: { preview, trigger: 'palette' } }));
    await vi.waitFor(() => expect(preview.settled).toHaveLength(1));
    expect(preview.settled[0].kept).toBe(true);
    expect(drawn(preview)).toEqual({ dim_customer: ['customer_id', 'customer_name'], fct_order: ['order_id', 'customer_id', 'amount'] });
    expect(preview.last!.banner.notice).toContain('catalog.json (written 1 December 2026)');
    // Nothing it drew is also listed as having no columns.
    expect(JSON.stringify(preview.last!.details)).not.toContain('no columns in your schema yml');
    expect(new TableLibraryService(root, '.erd-studio').getTable('fct_order')?.columns.map((c) => [c.name, c.dataType]))
      .toEqual([['order_id', 'TEXT'], ['customer_id', 'TEXT'], ['amount', 'TEXT']]);
  });

  it('the folder switcher, and a Keep after the files changed, stay with the catalog', async () => {
    project({ catalog: true });
    let generation = 0;
    const preview = fakeDraftPreview(['closed', 'closed']);
    const ask = preview.ask.bind(preview);
    preview.ask = async (draft) => {
      const answer = await ask(draft);
      const n = preview.drafts.length;
      const staging = draft.scopes?.options.find((s) => s.label.includes('staging'));
      if (n === 1) return { kind: 'scope', scopeId: staging!.id };
      if (n === 2) { generation++; return { kind: 'keep', settle: (o) => { preview.settled.push(o); } }; }
      return answer;
    };
    await drawFromDbt(deps({ columnsFromCatalog: true, draft: { preview, trigger: 'palette', generation: () => generation } }));
    expect(said().filter((m) => m.message.includes('nothing to draw'))).toEqual([]);
    expect(preview.drafts).toHaveLength(2);
    expect(drawn(preview)).toEqual({ stg_orders: ['order_id', 'status'] });
    expect(preview.settled[0].kept).toBe(true);
  });

  it('nothing to draw in it after all (deleted since the message): the message again, without the button', async () => {
    project();
    await drawFromDbt(deps({ columnsFromCatalog: true, draft: { preview: fakeDraftPreview([]), trigger: 'palette' } }));
    expect(said()[0].buttons).toEqual([DBT_GUIDE_BUTTON, MORE_STARTS_LABEL]);
  });
});

describe('which models the catalog may fill', () => {
  async function source(nodes: Record<string, string[]>) {
    const s = services();
    const ymlData = await s.ymlParserService.loadYmlData(root);
    const manifest = await s.manifestService.loadManifest(root);
    const catalog = extractCatalogData({
      metadata: {},
      nodes: Object.fromEntries(Object.entries(nodes).map(([id, cols]) => [id, {
        metadata: { name: id, schema: 's' }, columns: Object.fromEntries(cols.map((c, i) => [c, { name: c, type: 'TEXT', index: i }])),
      }])),
    });
    return { ymlData, manifest: s.manifestService.isMissing ? undefined : manifest, catalog, modelPaths: ['models'] };
  }
  const filled = (src: Awaited<ReturnType<typeof source>>): string[] =>
    listDraftModels({ ...src, ymlData: withCatalogColumns(src), projectRoot: root }).map((m) => m.name).sort();

  it('never a seed, a snapshot or a package\'s model of the same name', async () => {
    project();
    expect(filled(await source({ 'seed.shop.dim_customer': ['a'], 'snapshot.shop.fct_order': ['a'], 'model.other.stg_orders': ['a'] }))).toEqual([]);
    fs.rmSync(path.join(root, 'target'), { recursive: true });
    const src = await source({ 'model.shop.dim_customer': ['a'], 'model.other.dim_customer': ['b'], 'seed.shop.fct_order': ['a'], 'model.shop.stg_orders': ['A', ' '] });
    expect(filled(src)).toEqual(['stg_orders']);
    expect(nothingToDraw(src)).toEqual({ models: 3, inCatalog: 1, catalogWritten: null, disabled: 0 });
    expect(nothingToDrawMessage(nothingToDraw(src))).toContain('. catalog.json has the warehouse\'s columns for 1 of them');
  });

  it('a .sql file with no yml entry and no manifest can be drawn too', async () => {
    project({ yml: false, manifest: false });
    const src = await source({ 'model.shop.dim_customer': ['CUSTOMER_ID', 'LoadedAt'] });
    expect(seedTableFromDbt('dim_customer', withCatalogColumns(src), undefined, src.catalog)?.columns?.map((c) => c.name)).toEqual(['customer_id', 'LoadedAt']);
  });

  it('leaves what the services cache alone, and a model that lists its columns as it is', async () => {
    project({ documented: 'dim_customer' });
    const src = await source({ 'model.shop.dim_customer': ['other'], 'model.shop.fct_order': ['order_id'] });
    const out = withCatalogColumns(src)!;
    expect(out.models.get('dim_customer')!.columns.map((c) => c.name)).toEqual(['customer_id']);
    expect(out.models.get('fct_order')!.columns.map((c) => c.name)).toEqual(['order_id']);
    expect(src.ymlData.models.get('fct_order')!.columns).toEqual([]);
  });

  it('counts no package model, and says when every model is disabled', async () => {
    project({ models: [] });
    const src = await source({});
    const base = [...(await (async () => { project(); return source({}); })()).manifest!.models.values()][0];
    const pkg = { ...src.manifest!, models: new Map([['pkg_model', { ...base, name: 'pkg_model', projectName: 'pkg' }]]) };
    // The project's own files are unread here: none of them belongs to that package.
    expect(nothingToDraw({ ...src, manifest: pkg }).models).toBe(0);
    // A package's disabled models are not the project's.
    const pkgOff = { ...src, manifest: { ...src.manifest!, disabledModels: new Set(['pkg_model']) } };
    expect(nothingToDrawMessage(nothingToDraw(pkgOff))).toBe('This dbt project has no models yet, so there is nothing to import.');
    const own = await source({});
    const off = { ...own, manifest: { ...own.manifest!, disabledModels: new Set(NAMES) } };
    expect(nothingToDrawMessage(nothingToDraw(off))).toBe('Every model in this dbt project is disabled, so there is nothing to import.');
  });

  it('one model reads as one', () => {
    const found = { models: 1, inCatalog: 0, catalogWritten: null, disabled: 0 };
    expect(nothingToDrawMessage(found)).toContain("found 1 dbt model, but it doesn't list its columns");
    expect(nothingToDrawMessage({ ...found, inCatalog: 1, catalogWritten: 'not a date' })).toContain(". catalog.json has the warehouse's columns for it,");
  });
});

describe('the canvas\'s Add Tables from dbt (#449)', () => {
  async function canvas(members: string[]) {
    put('.erd-studio/gold/sales.json', JSON.stringify({ schemaVersion: 5, domain: 'sales', layer: 'gold', description: '', logical: { models: members, relationships: [] }, viewConfig: {} }, null, 2));
    for (const m of members) put(`.erd-studio/logical-models/${m}.yml`, `name: ${m}\ndescription: ''\ncolumns: []\n`);
    const s = services();
    const selectors = new SelectorsService(s.subjectAreaService, root, '.erd-studio');
    vi.spyOn(selectors, 'scheduleRegenerate').mockImplementation(() => undefined);
    const provider = new SemanticEditorProvider({
      extensionUri: vscode.Uri.file(path.resolve(__dirname, '../..')), globalStorageUri: vscode.Uri.file(path.join(root, '.gs')),
      extension: { packageJSON: { version: '0.0.0-test' } }, globalState: { get: () => true, update: async () => {} },
      workspaceState: vscode.createMockMemento(), secrets: vscode.createMockSecretStorage(), subscriptions: [],
    } as unknown as vscode.ExtensionContext, s.subjectAreaService, s.manifestService, s.ymlParserService, new TemplateService(),
    s.layerService, root, selectors, s.tableLibraryService);
    await s.catalogService.loadCatalog(root);
    provider.setCatalogService(s.catalogService);
    const file = path.join(root, '.erd-studio/gold/sales.json');
    const doc = createMockTextDocument(file, fs.readFileSync(file, 'utf-8'), { persist: true });
    (vscode.workspace.textDocuments as unknown[]).push(doc);
    const panel = createMockWebviewPanel();
    await provider.resolveCustomTextEditor(doc as never, panel as never, {} as never);
    await panel._simulateMessage({ type: 'ready' });
    const posted = () => panel._postedMessages as Array<{ type: string; payload?: any; [k: string]: any }>;
    await vi.waitFor(() => expect(posted().some((m) => m.type === 'domainLoaded')).toBe(true), { timeout: 8000 });
    return { panel, posted, services: s };
  }

  it('says the same, and adds the tables with the catalog\'s columns when chosen', async () => {
    project({ catalog: true });
    const { panel } = await canvas([]);
    info.mockClear();
    press(DRAW_FROM_CATALOG_BUTTON);
    vi.spyOn(vscode.window, 'showQuickPick').mockImplementation((async (items: unknown) => (await (items as unknown[]) as Array<{ label: string }>)[0]) as never);
    await panel._simulateMessage({ type: 'addModelsFromDbt' });
    await vi.waitFor(() => expect(services().tableLibraryService.getTable('fct_order')).toBeTruthy(), { timeout: 8000 });
    expect(said()[0].message).toContain(NO_COLUMNS);
    expect(said()[0].buttons).toEqual([DRAW_FROM_CATALOG_BUTTON, DBT_GUIDE_BUTTON, MORE_STARTS_LABEL]);
    expect(services().tableLibraryService.getTable('fct_order')!.columns!.map((c) => c.name)).toEqual(['order_id', 'customer_id', 'amount']);
  });

  it.each(['closed', 'on the Physical tab'] as const)('chosen once the canvas is %s: nothing is written', async (state) => {
    project({ catalog: true });
    const { panel, posted } = await canvas([]);
    let answer: (label: string) => void = () => {};
    info.mockClear();
    info.mockImplementation((() => new Promise((r) => { answer = r; })) as never);
    const quickPick = vi.spyOn(vscode.window, 'showQuickPick');
    await panel._simulateMessage({ type: 'addModelsFromDbt' });
    await vi.waitFor(() => expect(said()).toHaveLength(1), { timeout: 8000 });
    if (state === 'closed') panel._simulateDispose();
    else {
      await panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
      await vi.waitFor(() => expect(posted().some((m) => m.type === 'stageData')).toBe(true), { timeout: 8000 });
    }
    answer(DRAW_FROM_CATALOG_BUTTON);
    await new Promise((r) => setTimeout(r, 50));
    expect(quickPick).not.toHaveBeenCalled();
    expect(posted().some((m) => m.type === 'error' && /Switch to Logical/.test(m.payload.message))).toBe(state !== 'closed');
    expect(fs.existsSync(path.join(root, '.erd-studio/logical-models/fct_order.yml'))).toBe(false);
  });
});
