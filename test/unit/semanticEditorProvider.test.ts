/**
 * SemanticEditorProvider message-boundary tests (H21, H23, H24, H36).
 *
 * Drives the real provider with the real services over a temp copy of the
 * fixture dbt project, simulating webview messages through the vscode mock's
 * `createMockWebviewPanel`. The dbt-facing blocks (positions, the physical
 * stage and its guard, catalog, dbt parse, the manifest hint, Claude sync,
 * Add models from dbt) run on both storages: `dbt-project` (YAML/JSON) and
 * its native-DBML twin `dbt-project-dbml`. The rest are about the message
 * boundary or the YAML library's own files and stay on `dbt-project`; their
 * DBML counterparts are in `semanticEditorProvider.dbml.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import {
  SemanticEditorProvider,
  PENDING_REVEAL_MS,
  PHYSICAL_READ_ONLY_MESSAGE,
  MANIFEST_HINT_DISMISSED_KEY,
  describeSkippedDbtModels,
  tableFolderForSubjectArea,
} from '../../src/providers/SemanticEditorProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { ManifestService } from '../../src/services/manifestService';
import { YmlParserService } from '../../src/services/ymlParserService';
import { CatalogService } from '../../src/services/catalogService';
import { TemplateService } from '../../src/services/templateService';
import { SelectorsService } from '../../src/services/selectorsService';
import { SUBJECT_AREA_EDITOR_VIEW_TYPE } from '../../src/services/recoveryService';
import { hostErrorLog } from '../../src/services/feedbackService';
import { telemetry } from '../../src/services/telemetryService';
import { _resetDbtRunsForTests } from '../../src/commands/dbtTerminal';
import { _resetDbtFlowsForTests, _resetDbtIdentityCacheForTests } from '../../src/commands/dbtCandidate';
import { setDbtRunHost } from '../../src/commands/dbtRunHost';
import { defaultDbtProjectConfig } from '../../src/services/dbtProjectConfig';
import { _openPty } from '../__mocks__/vscode';
import { DBT_FIXTURES, dbtFixtureRoot, diagramPath, tableFilePath, type DbtStorage } from './helpers/dbtFixtures';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(__dirname, '../..');
const FIXTURE_ROOT = path.join(REPO_ROOT, 'test', 'fixtures', 'dbt-project');

type MockPanel = ReturnType<typeof vscode.createMockWebviewPanel>;
type Posted = { type: string; payload?: any; requestId?: number };

interface MockDoc {
  uri: ReturnType<typeof vscode.Uri.file>;
  isDirty: boolean;
  isClosed: boolean;
  getText: () => string;
  positionAt: (offset: number) => { offset: number };
  save: ReturnType<typeof vi.fn>;
  _setText: (text: string) => void;
}

/** Documents keyed by fsPath so the applyEdit spy can route edits to them. */
const docs = new Map<string, MockDoc>();

function makeDoc(fsPath: string): MockDoc {
  let text = fs.readFileSync(fsPath, 'utf-8');
  const doc: MockDoc = {
    uri: vscode.Uri.file(fsPath),
    isDirty: false,
    isClosed: false,
    getText: () => text,
    positionAt: (offset: number) => ({ offset }),
    save: vi.fn(async () => {
      fs.writeFileSync(fsPath, text);
      doc.isDirty = false;
      return true;
    }),
    _setText: (t: string) => {
      text = t;
      doc.isDirty = true;
    },
  };
  docs.set(fsPath, doc);
  return doc;
}

function buildProvider(root: string) {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const tableLibraryService = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(tableLibraryService);
  const manifestService = new ManifestService();
  const ymlParserService = new YmlParserService();
  const templateService = new TemplateService();
  const selectorsService = new SelectorsService(subjectAreaService, root, '.erd-studio');
  const context = {
    extensionUri: vscode.Uri.file(REPO_ROOT),
    globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
    extension: { packageJSON: { version: '0.0.0-test' } },
    globalState: { get: () => true, update: async () => {} },
    workspaceState: vscode.createMockMemento(),
    secrets: vscode.createMockSecretStorage(),
    subscriptions: [],
  } as unknown as import('vscode').ExtensionContext;

  const provider = new SemanticEditorProvider(
    context,
    subjectAreaService,
    manifestService,
    ymlParserService,
    templateService,
    layerService,
    root,
    selectorsService,
    tableLibraryService,
  );
  return { provider, tableLibraryService, context };
}

const posted = (panel: MockPanel) => panel._postedMessages as Posted[];
const types = (panel: MockPanel) => posted(panel).map((m) => m.type);
const lastError = (panel: MockPanel) =>
  posted(panel).filter((m) => m.type === 'error').at(-1)?.payload?.message as string | undefined;

async function waitForType(panel: MockPanel, type: string, count = 1) {
  await vi.waitFor(
    () => expect(types(panel).filter((t) => t === type).length).toBeGreaterThanOrEqual(count),
    { timeout: 4000, interval: 10 },
  );
}

async function waitForError(panel: MockPanel, pattern: RegExp) {
  await vi.waitFor(() => expect(lastError(panel)).toMatch(pattern), { timeout: 4000, interval: 10 });
}

/** Open the showcase domain in a fresh provider; optionally strip a model's position first. */
async function openShowcase(
  root: string,
  opts: { stripPosition?: string; clearViewConfig?: boolean; sendReady?: boolean } = {},
) {
  const file = showcasePath(root);
  if ((opts.stripPosition || opts.clearViewConfig) && storageOf(root) === 'yaml') {
    const json = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (opts.stripPosition) delete json.viewConfig.positions[opts.stripPosition];
    // What an AI assistant writes for a brand-new domain.
    if (opts.clearViewConfig) json.viewConfig = {};
    fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
  } else if (opts.stripPosition || opts.clearViewConfig) {
    // The DBML equivalents: drop the table's erd_layout line, or the whole erd_layout.
    const text = fs.readFileSync(file, 'utf-8');
    let next = text;
    if (opts.stripPosition) next = next.replace(new RegExp(`^ +${opts.stripPosition} -?\\d+ -?\\d+\\n`, 'm'), '');
    if (opts.clearViewConfig) next = next.replace(/\n  erd_layout: '''[\s\S]*?'''\n/, '\n');
    if (next === text) throw new Error(`openShowcase: nothing to strip in ${file}`);
    fs.writeFileSync(file, next);
  }
  const built = buildProvider(root);
  const doc = makeDoc(file);
  const panel = vscode.createMockWebviewPanel();
  await built.provider.resolveCustomTextEditor(
    doc as unknown as import('vscode').TextDocument,
    panel as unknown as import('vscode').WebviewPanel,
    {} as import('vscode').CancellationToken,
  );
  if (opts.sendReady !== false) {
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
  }
  return { ...built, doc, panel, file };
}

// ---------------------------------------------------------------------------
// Both storages
// ---------------------------------------------------------------------------

/** The storage of the fixture copied to `root`: the DBML twin has `<layer>/diagrams/`. */
function storageOf(root: string): DbtStorage {
  return fs.existsSync(path.join(root, '.erd-studio', 'silver', 'diagrams')) ? 'dbml' : 'yaml';
}

function showcasePath(root: string): string {
  return diagramPath(root, storageOf(root), 'silver', 'showcase');
}

/**
 * Run the enclosing describe on `fixture` instead of `dbt-project`: replaces
 * the copy the top-level beforeEach made (an inner beforeEach runs after it).
 */
function useFixture(fixture: string): void {
  if (fixture === 'dbt-project') return;
  beforeEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.cpSync(dbtFixtureRoot(fixture), root, { recursive: true, preserveTimestamps: true });
  });
}

/**
 * A diagram as the services read it (members, relationships, positions), on
 * either storage. `text` (an open document's) is written to the file first.
 */
function readDiagram(root: string, file: string, text?: string) {
  if (text !== undefined) fs.writeFileSync(file, text);
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  subjectAreaService.setTableLibraryService(new TableLibraryService(root, '.erd-studio'));
  const unified = subjectAreaService.getSubjectArea(file);
  return {
    models: unified.logical.models.map((m) => m.name),
    relationships: unified.logical.relationships,
    positions: (unified.viewConfig.positions ?? {}) as Record<string, { x: number; y: number }>,
  };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let root: string;
let applyEditSpy: ReturnType<typeof vi.spyOn>;

/** The mock's own applyEdit (applies text edits to registered docs, file ops to disk). */
const realApplyEdit = vscode.workspace.applyEdit;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-provider-'));
  fs.cpSync(FIXTURE_ROOT, root, { recursive: true });
  docs.clear();
  vscode._resetMockWorkspace();
  applyEditSpy = vi.spyOn(vscode.workspace, 'applyEdit').mockImplementation(async (edit: any) => {
    // Whole-document replaces aimed at the docs this file created are applied
    // here (they use a minimal positionAt); everything else — yml createFile /
    // deleteFile and edits to documents opened via openTextDocument — goes
    // through the mock's real implementation so it reaches the filesystem.
    // A replace may cover only part of the text (a DBML diagram's edits are
    // minimal, its no-change edits a one-character undo anchor): the docs'
    // positionAt returns plain offsets, so the range is spliced in by offset.
    const rest = new vscode.WorkspaceEdit();
    for (const op of edit._ops ?? []) {
      const own = op.kind === 'replace' ? docs.get(op.uri.fsPath) : undefined;
      if (own) {
        const start = (op.range?.start as { offset?: number } | undefined)?.offset;
        const end = (op.range?.end as { offset?: number } | undefined)?.offset;
        const current = own.getText();
        own._setText(typeof start === 'number' && typeof end === 'number'
          ? current.slice(0, start) + op.newText + current.slice(end)
          : op.newText);
      } else {
        rest._ops.push(op);
      }
    }
    return rest._ops.length > 0 ? realApplyEdit(rest as any) : true;
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vscode.window.terminals.length = 0;
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// H24 — auto-positioning never writes on its own (opening a diagram included)
// ---------------------------------------------------------------------------

describe.each(DBT_FIXTURES)('auto-positioning (H24) (%s storage)', (_storage, fixture) => {
  useFixture(fixture);

  it('places a missing position on ready without writing it', async () => {
    const { doc, panel, file } = await openShowcase(root, { stripPosition: 'fct_order' });

    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
    expect(readDiagram(root, file).positions.fct_order).toBeUndefined();

    const loaded = posted(panel).find((m) => m.type === 'domainLoaded')!;
    expect(loaded.payload.viewConfig.positions.fct_order).toBeDefined();
  });

  it('does not write during a watcher-driven refresh but still sends computed positions', async () => {
    const { provider, doc, panel, file } = await openShowcase(root, {
      stripPosition: 'fct_order',
      sendReady: false,
    });
    const before = fs.readFileSync(file, 'utf-8');

    await provider.refreshAllOpenSubjectAreas();
    await waitForType(panel, 'domainLoaded');

    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);

    const loaded = posted(panel).find((m) => m.type === 'domainLoaded')!;
    expect(loaded.payload.viewConfig.positions.fct_order).toBeDefined();
    expect(Number.isFinite(loaded.payload.viewConfig.positions.fct_order.x)).toBe(true);

    await provider.refreshSubjectAreasReferencingTable('fct_order');
    await waitForType(panel, 'domainLoaded', 2);
    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });

  it('does not write when switching stage', async () => {
    const { doc, panel, file } = await openShowcase(root, { stripPosition: 'fct_order', sendReady: false });
    const before = fs.readFileSync(file, 'utf-8');

    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');

    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// First-open ELK auto layout — a domain with no stored position at all
// ---------------------------------------------------------------------------

describe.each(DBT_FIXTURES)('first-open auto layout (%s storage)', (_storage, fixture) => {
  useFixture(fixture);

  it('flags a fresh domain for auto layout and writes nothing on ready', async () => {
    const { doc, panel, file } = await openShowcase(root, { clearViewConfig: true, sendReady: false });
    const before = fs.readFileSync(file, 'utf-8');

    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');

    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);

    const loaded = posted(panel).find((m) => m.type === 'domainLoaded')! as Posted & { autoLayout?: boolean };
    expect(loaded.autoLayout).toBe(true);
    // The fallback placement still rides along so the first paint is not at 0,0.
    const positions = loaded.payload.viewConfig.positions as Record<string, { x: number; y: number }>;
    for (const model of loaded.payload.models as Array<{ name: string }>) {
      expect(positions[model.name]).toBeDefined();
      expect(Number.isFinite(positions[model.name].x)).toBe(true);
    }
  });

  it('flags a fresh domain on a refresh too, still without writing', async () => {
    const { provider, panel, file } = await openShowcase(root, { clearViewConfig: true, sendReady: false });
    const before = fs.readFileSync(file, 'utf-8');

    await provider.refreshAllOpenSubjectAreas();
    await waitForType(panel, 'domainLoaded');

    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    expect((posted(panel).find((m) => m.type === 'domainLoaded') as { autoLayout?: boolean }).autoLayout).toBe(true);
  });

  it('keeps the host\'s placement for a partially positioned domain: no flag, no write', async () => {
    const { panel, file } = await openShowcase(root, { stripPosition: 'fct_order' });

    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(readDiagram(root, file).positions.fct_order).toBeUndefined();
    const loaded = posted(panel).find((m) => m.type === 'domainLoaded')!;
    expect(loaded).not.toHaveProperty('autoLayout');
  });

  it('does nothing for a fully positioned domain', async () => {
    const { panel, doc } = await openShowcase(root);

    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
    expect(posted(panel).find((m) => m.type === 'domainLoaded')!).not.toHaveProperty('autoLayout');
  });

  it('never flags the physical stage', async () => {
    const { panel } = await openShowcase(root, { clearViewConfig: true, sendReady: false });

    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    expect(posted(panel).find((m) => m.type === 'stageData')!).not.toHaveProperty('autoLayout');

    // A load while the panel is on the physical stage goes out as physical.
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    const loaded = posted(panel).find((m) => m.type === 'domainLoaded')!;
    expect(loaded.payload.stage).toBe('physical');
    expect(loaded).not.toHaveProperty('autoLayout');
  });
});

// ---------------------------------------------------------------------------
// Positions drawn but not stored: held by the panel, saved by the user's first layout edit
// ---------------------------------------------------------------------------

describe.each(DBT_FIXTURES)('positions drawn but not stored (%s storage)', (storage, fixture) => {
  useFixture(fixture);

  type Points = Record<string, { x: number; y: number }>;
  const loadedOf = (panel: MockPanel) => posted(panel).filter((m) => m.type === 'domainLoaded').at(-1) as Posted & { autoLayout?: boolean; saveLayout?: boolean };
  const drawnOf = (panel: MockPanel): Points => loadedOf(panel).payload.viewConfig.positions;

  /** Drop the stored positions of `names` from showcase (the tables stay in the diagram). */
  function forget(names: string[]): void {
    const file = showcasePath(root);
    const text = fs.readFileSync(file, 'utf-8');
    if (storage === 'yaml') {
      const json = JSON.parse(text);
      for (const name of names) delete json.viewConfig.positions[name];
      fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
    } else {
      fs.writeFileSync(file, names.reduce((t, name) => t.replace(new RegExp(`^ +${name} -?\\d+ -?\\d+\\n`, 'm'), ''), text));
    }
  }

  /** What the webview's first-open ELK run of a fresh showcase sends back: every table, laid out. */
  const elkOf = (panel: MockPanel): Points =>
    Object.fromEntries(Object.keys(drawnOf(panel)).map((name, i) => [name, { x: 100 + i * 310, y: 70 + (i % 2) * 240 }]));

  /** Wait until `count` edits were applied. */
  const editsApplied = (count: number) =>
    vi.waitFor(() => expect(applyEditSpy).toHaveBeenCalledTimes(count), { timeout: 4000, interval: 10 });

  it('a partly placed diagram: dragging a neighbour stores the unstored table exactly where it was first drawn, in that one edit', async () => {
    const { panel, doc, file } = await openShowcase(root, { stripPosition: 'fct_order' });
    const firstPaint = drawnOf(panel).fct_order;
    expect(applyEditSpy).not.toHaveBeenCalled();

    panel._simulateMessage({ type: 'updatePositions', payload: { positions: { dim_customer: { x: 4000, y: 4000 } } } });
    await editsApplied(1);
    await vi.waitFor(() => expect(doc.save).toHaveBeenCalledTimes(1));

    const after = readDiagram(root, file);
    expect(after.positions.fct_order).toEqual(firstPaint);
    expect(after.positions.dim_customer).toEqual({ x: 4000, y: 4000 });
    expect(lastError(panel)).toBeUndefined();
  });

  it('an edit that does not touch the layout writes no unstored position', async () => {
    const { panel, file } = await openShowcase(root, { stripPosition: 'fct_order' });

    panel._simulateMessage({ type: 'updateModelDescription', payload: { modelName: 'dim_customer', description: 'Customers, described' } });
    await vi.waitFor(() => expect(applyEditSpy.mock.calls.length).toBeGreaterThanOrEqual(1));
    await waitForType(panel, 'domainLoaded', 2);

    expect(readDiagram(root, file).positions.fct_order).toBeUndefined();
    // The canvas still draws it where it was.
    expect(drawnOf(panel).fct_order).toBeDefined();
  });

  it('removing a table drawn but not stored leaves no position for it; the others drawn are stored', async () => {
    forget(['dim_date']);
    const { panel, file } = await openShowcase(root, { stripPosition: 'fct_order' });
    const firstPaint = drawnOf(panel);

    panel._simulateMessage({ type: 'removeModel', payload: { modelName: 'fct_order' } });
    await waitForType(panel, 'domainLoaded', 2);

    const after = readDiagram(root, file);
    expect(after.models).not.toContain('fct_order');
    expect(Object.keys(after.positions)).not.toContain('fct_order');
    expect(after.positions.dim_date).toEqual(firstPaint.dim_date);
  });

  it('adding a table places it beside a table drawn but not stored, never on it, and stores both', async () => {
    const { panel, file } = await openShowcase(root, { stripPosition: 'fct_order' });
    const firstPaint = drawnOf(panel).fct_order;

    panel._simulateMessage({ type: 'addExistingModel', payload: { modelName: 'fct_sale' } });
    await waitForType(panel, 'domainLoaded', 2);

    const after = readDiagram(root, file);
    expect(after.positions.fct_order).toEqual(firstPaint);
    expect(after.positions.fct_sale).toBeDefined();
    expect(after.positions.fct_sale).not.toEqual(firstPaint);
  });

  it('a fresh diagram: the unsaved first-open layout and layoutFinished write nothing; every refresh draws it again and asks for no second layout', async () => {
    const { provider, panel, doc, file } = await openShowcase(root, { clearViewConfig: true });
    const unopened = fs.readFileSync(file, 'utf-8');
    expect(loadedOf(panel).autoLayout).toBe(true);
    expect(loadedOf(panel)).not.toHaveProperty('saveLayout');
    const elk = elkOf(panel);

    await panel._simulateMessage({ type: 'updatePositions', payload: { positions: elk, unsaved: true } });
    await panel._simulateMessage({ type: 'layoutFinished', payload: { ms: 120, ok: true, firstOpen: true } });
    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(unopened);

    const loads = () => types(panel).filter((t) => t === 'domainLoaded').length;
    const expectElkRedrawn = () => {
      const loaded = loadedOf(panel);
      expect(loaded).not.toHaveProperty('autoLayout');
      expect(loaded.payload.viewConfig.positions).toEqual(elk);
    };
    // The manifest watcher (Refresh Manifest, a dbt run), then a table file's watcher.
    let count = loads();
    await provider.refreshAllOpenSubjectAreas();
    await waitForType(panel, 'domainLoaded', ++count);
    expectElkRedrawn();
    await provider.refreshSubjectAreasReferencingTable('dim_customer');
    await waitForType(panel, 'domainLoaded', ++count);
    expectElkRedrawn();
    // The focus check, after a table file changed with no event.
    const tableFile = tableFilePath(root, storage, 'dim_customer')!;
    fs.utimesSync(tableFile, new Date(), new Date(Date.now() + 60_000));
    expect(await provider.revalidateAgainstDisk(doc.uri.toString())).toBe(true);
    await waitForType(panel, 'domainLoaded', ++count);
    expectElkRedrawn();
    // A stage switch there and back.
    await panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await panel._simulateMessage({ type: 'switchStage', payload: { stage: 'logical', requestId: 2 } });
    await waitForType(panel, 'stageData', 2);
    const stageReplies = posted(panel).filter((m) => m.type === 'stageData');
    expect(stageReplies.at(-1)!.payload.viewConfig.positions).toEqual(elk);
    expect(stageReplies.at(-2)!.payload.viewConfig.positions).toMatchObject(elk);

    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(unopened);
  });

  it('a fresh diagram whose file gains stored positions (an AI assistant, a checkout) places the rest around them, not at the held layout', async () => {
    const { provider, panel, file } = await openShowcase(root, { clearViewConfig: true });
    const elk = elkOf(panel);
    await panel._simulateMessage({ type: 'updatePositions', payload: { positions: elk, unsaved: true } });
    const names = Object.keys(elk);
    // Two tables are stored where the held layout draws two others.
    const stored = { [names[0]]: elk[names[2]], [names[1]]: elk[names[3]] };
    const text = fs.readFileSync(file, 'utf-8');
    if (storage === 'yaml') {
      const json = JSON.parse(text);
      json.viewConfig = { positions: stored };
      fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n');
    } else {
      const lines = Object.entries(stored).map(([name, p]) => `    ${name} ${p.x} ${p.y}`).join('\n');
      const next = text.replace(/^(Project [^\n]*\{\n)/m, `$1  erd_layout: '''\n${lines}\n  '''\n`);
      expect(next).not.toBe(text);
      fs.writeFileSync(file, next);
    }

    const count = types(panel).filter((t) => t === 'domainLoaded').length;
    await provider.refreshAllOpenSubjectAreas();
    await waitForType(panel, 'domainLoaded', count + 1);
    const drawn = drawnOf(panel);
    expect(drawn[names[0]]).toEqual(stored[names[0]]);
    expect(drawn[names[1]]).toEqual(stored[names[1]]);
    const spots = Object.values(drawn).map((p) => `${p.x},${p.y}`);
    expect(new Set(spots).size).toBe(spots.length);
    expect(loadedOf(panel)).not.toHaveProperty('autoLayout');
  });

  it('a fresh diagram: the first drag saves the whole layout drawn, in one edit', async () => {
    const { panel, file } = await openShowcase(root, { clearViewConfig: true });
    const elk = elkOf(panel);
    await panel._simulateMessage({ type: 'updatePositions', payload: { positions: elk, unsaved: true } });

    panel._simulateMessage({ type: 'updatePositions', payload: { positions: { dim_date: { x: 9, y: 9 } } } });
    await editsApplied(1);
    await vi.waitFor(() => expect(readDiagram(root, file).positions).toEqual({ ...elk, dim_date: { x: 9, y: 9 } }));
  });

  it('a fresh diagram: undoing the first drag draws the held layout again, with no second auto layout', async () => {
    const { panel, doc, file } = await openShowcase(root, { clearViewConfig: true });
    const elk = elkOf(panel);
    await panel._simulateMessage({ type: 'updatePositions', payload: { positions: elk, unsaved: true } });
    const unopened = fs.readFileSync(file, 'utf-8');

    panel._simulateMessage({ type: 'updatePositions', payload: { positions: { dim_date: { x: 9, y: 9 } } } });
    await editsApplied(1);
    await vi.waitFor(() => expect(readDiagram(root, file).positions).toEqual({ ...elk, dim_date: { x: 9, y: 9 } }));

    // VS Code's undo rewinds the document in memory; the flush saves it and redraws.
    const count = types(panel).filter((t) => t === 'domainLoaded').length;
    doc._setText(unopened);
    await panel._simulateMessage({ type: 'undo' });
    await waitForType(panel, 'domainLoaded', count + 1);
    expect(fs.readFileSync(file, 'utf-8')).toBe(unopened);
    expect(loadedOf(panel)).not.toHaveProperty('autoLayout');
    expect(drawnOf(panel)).toEqual(elk);
  });

  it('the Layout button still saves, even when its layout is the one already drawn', async () => {
    const { panel, file } = await openShowcase(root, { clearViewConfig: true });
    const elk = elkOf(panel);
    await panel._simulateMessage({ type: 'updatePositions', payload: { positions: elk, unsaved: true } });

    panel._simulateMessage({ type: 'updatePositions', payload: { positions: JSON.parse(JSON.stringify(elk)) } });
    await editsApplied(1);
    await vi.waitFor(() => expect(readDiagram(root, file).positions).toEqual(elk));
  });

  it('a diagram the user just created in this window saves its first auto layout', async () => {
    const { provider, panel, file } = await openShowcase(root, { clearViewConfig: true, sendReady: false });
    provider.saveFirstLayoutWhenOpened(file);
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    expect(loadedOf(panel).autoLayout).toBe(true);
    expect(loadedOf(panel).saveLayout).toBe(true);
    expect(applyEditSpy).not.toHaveBeenCalled();

    // The webview posts that layout plainly, as the Layout button does.
    const elk = elkOf(panel);
    panel._simulateMessage({ type: 'updatePositions', payload: { positions: elk } });
    await editsApplied(1);
    await vi.waitFor(() => expect(readDiagram(root, file).positions).toEqual(elk));

    // Taken by that first load: a reload of the page asks for nothing more.
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded', 2);
    expect(loadedOf(panel)).not.toHaveProperty('autoLayout');
    expect(loadedOf(panel)).not.toHaveProperty('saveLayout');
  });

  it('a partly placed diagram the user just created here saves its placement on its first load', async () => {
    const { provider, panel, file } = await openShowcase(root, { stripPosition: 'fct_order', sendReady: false });
    provider.saveFirstLayoutWhenOpened(file);
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    await editsApplied(1);
    expect(readDiagram(root, file).positions.fct_order).toEqual(drawnOf(panel).fct_order);
  });

  it('the mark expires: a diagram made here but first opened after PENDING_REVEAL_MS saves nothing on open', async () => {
    const { provider, panel, doc, file } = await openShowcase(root, { clearViewConfig: true, sendReady: false });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    provider.saveFirstLayoutWhenOpened(file);
    clock.mockReturnValue(now + PENDING_REVEAL_MS + 1);
    const before = fs.readFileSync(file, 'utf-8');
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    clock.mockRestore();
    expect(loadedOf(panel).autoLayout).toBe(true);
    expect(loadedOf(panel)).not.toHaveProperty('saveLayout');
    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });

  it('the mark expires for a partly placed diagram too: its placement is not written on open', async () => {
    const { provider, panel, file } = await openShowcase(root, { stripPosition: 'fct_order', sendReady: false });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    provider.saveFirstLayoutWhenOpened(file);
    clock.mockReturnValue(now + PENDING_REVEAL_MS + 1);
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    clock.mockRestore();
    expect(applyEditSpy).not.toHaveBeenCalled();
    expect(readDiagram(root, file).positions.fct_order).toBeUndefined();
  });

  it('only the first load is owed: the mark does not save a later open of the diagram', async () => {
    const { provider, panel, file } = await openShowcase(root, { clearViewConfig: true, sendReady: false });
    provider.saveFirstLayoutWhenOpened(file);
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    panel._simulateDispose();

    const again = vscode.createMockWebviewPanel();
    await provider.resolveCustomTextEditor(
      makeDoc(file) as unknown as import('vscode').TextDocument,
      again as unknown as import('vscode').WebviewPanel,
      {} as import('vscode').CancellationToken,
    );
    again._simulateMessage({ type: 'ready' });
    await waitForType(again, 'domainLoaded');
    expect(loadedOf(again).autoLayout).toBe(true);
    expect(loadedOf(again)).not.toHaveProperty('saveLayout');
  });

  it('two panels on one diagram: moves made in both survive', async () => {
    const { provider, panel: first, doc, file } = await openShowcase(root, { stripPosition: 'fct_order' });
    const second = vscode.createMockWebviewPanel();
    await provider.resolveCustomTextEditor(
      doc as unknown as import('vscode').TextDocument,
      second as unknown as import('vscode').WebviewPanel,
      {} as import('vscode').CancellationToken,
    );
    second._simulateMessage({ type: 'ready' });
    await waitForType(second, 'domainLoaded');
    const firstPaint = drawnOf(second).fct_order;

    first._simulateMessage({ type: 'updatePositions', payload: { positions: { dim_customer: { x: 11, y: 11 } } } });
    await editsApplied(1);
    second._simulateMessage({ type: 'updatePositions', payload: { positions: { dim_date: { x: 22, y: 22 } } } });
    await editsApplied(2);

    await vi.waitFor(() => {
      const after = readDiagram(root, file).positions;
      expect(after.dim_customer).toEqual({ x: 11, y: 11 });
      expect(after.dim_date).toEqual({ x: 22, y: 22 });
      expect(after.fct_order).toEqual(firstPaint);
    });
  });

  it('two panels on one diagram: closing the newer one leaves the older one holding what it draws', async () => {
    const { provider, panel: first, doc, file } = await openShowcase(root, { stripPosition: 'fct_order' });
    const firstPaint = drawnOf(first).fct_order;
    const second = vscode.createMockWebviewPanel();
    await provider.resolveCustomTextEditor(
      doc as unknown as import('vscode').TextDocument,
      second as unknown as import('vscode').WebviewPanel,
      {} as import('vscode').CancellationToken,
    );
    second._simulateMessage({ type: 'ready' });
    await waitForType(second, 'domainLoaded');
    second._simulateDispose();

    first._simulateMessage({ type: 'updatePositions', payload: { positions: { dim_customer: { x: 11, y: 11 } } } });
    await editsApplied(1);
    await vi.waitFor(() => {
      const after = readDiagram(root, file).positions;
      expect(after.dim_customer).toEqual({ x: 11, y: 11 });
      expect(after.fct_order).toEqual(firstPaint);
    });
    // And it is still the canvas a refresh redraws.
    const count = types(first).filter((t) => t === 'domainLoaded').length;
    await provider.refreshAllOpenSubjectAreas();
    await waitForType(first, 'domainLoaded', count + 1);
  });

  it('rejects an unsaved flag that is not true, writing nothing', async () => {
    const { panel } = await openShowcase(root, { clearViewConfig: true });
    await panel._simulateMessage({ type: 'updatePositions', payload: { positions: elkOf(panel), unsaved: 'yes' } });
    expect(lastError(panel)).toMatch(/"unsaved" must be true/);
    expect(applyEditSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// H24 — disposed webviews
// ---------------------------------------------------------------------------

describe('disposed panels (H24)', () => {
  it('drops messages to a disposed webview and skips it during refresh', async () => {
    const { provider, panel } = await openShowcase(root);
    const countBefore = posted(panel).length;

    panel._simulateDispose();

    (provider as unknown as { post: (w: unknown, m: unknown) => void }).post(panel._webview, { type: 'error', payload: { message: 'x' } });
    await provider.refreshAllOpenSubjectAreas();
    await new Promise((r) => setTimeout(r, 30));

    expect(posted(panel).length).toBe(countBefore);
  });

  it('post() observes a rejected postMessage instead of surfacing it', async () => {
    const { provider, panel } = await openShowcase(root);
    const rejecting = { postMessage: vi.fn(async () => { throw new Error('gone'); }) };
    expect(() =>
      (provider as unknown as { post: (w: unknown, m: unknown) => void }).post(rejecting, { type: 'x' }),
    ).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(rejecting.postMessage).toHaveBeenCalledTimes(1);
    expect(posted(panel).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// target/catalog.json reaches the physical stage (and its absence changes nothing)
// ---------------------------------------------------------------------------

describe.each(DBT_FIXTURES)('catalog injection (%s storage)', (_storage, fixture) => {
  useFixture(fixture);

  /** Open showcase on the physical stage, optionally with a catalog reader injected. */
  async function physicalShowcase(opts: { withCatalog: boolean }) {
    const file = showcasePath(root);
    const built = buildProvider(root);
    if (opts.withCatalog) {
      built.provider.setCatalogService(new CatalogService());
    }
    const doc = makeDoc(file);
    const panel = vscode.createMockWebviewPanel();
    await built.provider.resolveCustomTextEditor(
      doc as unknown as import('vscode').TextDocument,
      panel as unknown as import('vscode').WebviewPanel,
      {} as import('vscode').CancellationToken,
    );
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    return posted(panel).find((m) => m.type === 'stageData')!.payload;
  }

  it('produces a physical stage with no catalog when none was injected', async () => {
    // Every other buildProvider() in this suite is in exactly this state, so
    // "purely additive" is proved by the whole file; this makes it explicit.
    const payload = await physicalShowcase({ withCatalog: false });

    expect(payload.physicalSources).toEqual({ yml: true, manifest: true, catalog: false });
    const task = payload.models.find((m: any) => m.name === 'dim_task');
    // The yml's own `data_type: STRING` stands, unchallenged by the warehouse.
    expect(task.columns.find((c: any) => c.name === 'status').dataType).toBe('STRING');
    expect(task.provenance).toEqual({ columns: ['yml'], types: 'yml' });
    const event = payload.models.find((m: any) => m.name === 'fct_task_event');
    expect(event.columns.map((c: any) => c.name)).not.toContain('loaded_at');
  });

  it('reads the fixture catalog once a service is injected', async () => {
    const payload = await physicalShowcase({ withCatalog: true });

    expect(payload.physicalSources).toEqual({ yml: true, manifest: true, catalog: true });

    const task = payload.models.find((m: any) => m.name === 'dim_task');
    // The warehouse says TEXT; the yml asserted STRING.
    expect(task.columns.find((c: any) => c.name === 'status').dataType).toBe('TEXT');
    expect(task.provenance).toEqual({ columns: ['catalog', 'yml'], types: 'catalog' });
    // Manifest-first for the schema: the catalog reports SILVER_SCHEMA.
    expect(task.schema).toBe('silver');
    // Declared spelling wins for display, not the catalog's UPPERCASE keys.
    expect(task.columns.map((c: any) => c.name)).toEqual(['task_key', 'project_key', 'name', 'status']);

    // A column the warehouse has and nothing declares is appended, not hidden.
    const event = payload.models.find((m: any) => m.name === 'fct_task_event');
    expect(event.columns.map((c: any) => c.name)).toContain('loaded_at');
  });
});

// ---------------------------------------------------------------------------
// H23 — physical stage guard & stage switching
// ---------------------------------------------------------------------------

describe.each(DBT_FIXTURES)('stage switching and the physical guard (H23) (%s storage)', (_storage, fixture) => {
  useFixture(fixture);

  it('echoes the requestId on stageData', async () => {
    const { panel } = await openShowcase(root);

    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 42 } });
    await waitForType(panel, 'stageData');

    const reply = posted(panel).find((m) => m.type === 'stageData')!;
    expect(reply.requestId).toBe(42);
    expect(reply.payload.stage).toBe('physical');
    expect(reply.payload.readOnly).toBe(true);
  });

  it('omits requestId when the request carried none', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical' } });
    await waitForType(panel, 'stageData');
    const reply = posted(panel).find((m) => m.type === 'stageData')!;
    expect('requestId' in reply).toBe(false);
  });

  it('rejects an unknown stage with an error and stays on logical', async () => {
    const { panel } = await openShowcase(root);

    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'conceptual' } });
    await waitForError(panel, /unknown stage "conceptual"/);
    expect(types(panel)).not.toContain('stageData');

    // Still logical: a mutation is accepted (no read-only error)
    panel._simulateMessage({ type: 'updateModelGrain', payload: { modelName: 'dim_task', grain: 'one row per task' } });
    await waitForType(panel, 'domainLoaded', 2);
    expect(lastError(panel)).not.toBe(PHYSICAL_READ_ONLY_MESSAGE);
  });

  it('posts an error instead of silently dropping mutations while viewing physical', async () => {
    const { panel, file } = await openShowcase(root);
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    const before = fs.readFileSync(file, 'utf-8');

    panel._simulateMessage({
      type: 'updateColumn',
      payload: { modelName: 'dim_task', oldColumnName: 'task_id', column: { name: 'task_key', dataType: 'int' } },
    });
    await waitForError(panel, new RegExp(PHYSICAL_READ_ONLY_MESSAGE.slice(0, 30)));
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });

  it('blocks undo/redo while viewing physical', async () => {
    const { panel } = await openShowcase(root);
    const exec = vi.spyOn(vscode.commands, 'executeCommand');
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');

    panel._simulateMessage({ type: 'undo' });
    await waitForError(panel, /read-only/);
    expect(exec).not.toHaveBeenCalledWith('undo');
  });

  it('still allows position writes while viewing physical (shared viewConfig)', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');

    panel._simulateMessage({ type: 'updatePositions', payload: { positions: { dim_task: { x: 5, y: 6 } } } });
    await vi.waitFor(() => expect(applyEditSpy).toHaveBeenCalledTimes(1), { timeout: 4000 });
    expect(lastError(panel)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// H21 — payload validation
// ---------------------------------------------------------------------------

describe('payload validation (H21)', () => {
  it('rejects a model name that would escape logical-models/', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'addModel', payload: { name: '../evil', columns: [] } });
    await waitForError(panel, /path separators/);
    expect(fs.existsSync(path.join(root, '.erd-studio', 'evil.yml'))).toBe(false);
    expect(fs.existsSync(path.join(root, '.erd-studio', 'logical-models', 'evil.yml'))).toBe(false);
    expect(applyEditSpy).not.toHaveBeenCalled();
  });

  it('rejects a model name with a leading underscore (matches the rename rule)', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'addModel', payload: { name: '_dim', columns: [] } });
    await waitForError(panel, /start with a letter/);
  });

  it('rejects duplicate column names on addModel', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({
      type: 'addModel',
      payload: {
        name: 'dim_dupe',
        columns: [
          { name: 'name', dataType: 'string', description: '' },
          { name: 'is_active', dataType: 'boolean', description: '' },
          { name: 'name', dataType: 'string', description: '' },
        ],
      },
    });
    await waitForError(panel, /Duplicate column name "name"/);
    expect(fs.existsSync(path.join(root, '.erd-studio', 'logical-models', 'dim_dupe.yml'))).toBe(false);
  });

  it('accepts a valid addModel and writes the model file (a flat library stays flat)', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({
      type: 'addModel',
      payload: { name: 'dim_fresh', columns: [{ name: 'fresh_id', dataType: 'int', description: '' }], modelRole: 'domain-dim' },
    });
    // The fixture library is flat, so layer folders are not opted into.
    await vi.waitFor(
      () => expect(fs.existsSync(path.join(root, '.erd-studio', 'logical-models', 'dim_fresh.yml'))).toBe(true),
      { timeout: 4000 },
    );
    expect(fs.existsSync(path.join(root, '.erd-studio', 'logical-models', 'silver'))).toBe(false);
    expect(lastError(panel)).toBeUndefined();
  });

  it('writes a new model into the domain\'s layer folder once the library uses folders', async () => {
    const lib = path.join(root, '.erd-studio', 'logical-models');
    fs.mkdirSync(path.join(lib, 'gold'), { recursive: true });
    fs.renameSync(path.join(lib, 'fct_sale.yml'), path.join(lib, 'gold', 'fct_sale.yml'));
    const { panel } = await openShowcase(root);
    panel._simulateMessage({
      type: 'addModel',
      payload: { name: 'dim_fresh', columns: [{ name: 'fresh_id', dataType: 'int', description: '' }], modelRole: 'domain-dim' },
    });
    // showcase is a silver domain, so the new model lands in logical-models/silver/.
    await vi.waitFor(
      () => expect(fs.existsSync(path.join(lib, 'silver', 'dim_fresh.yml'))).toBe(true),
      { timeout: 4000 },
    );
    expect(fs.existsSync(path.join(lib, 'dim_fresh.yml'))).toBe(false);
    expect(lastError(panel)).toBeUndefined();
  });

  it('rejects an unknown modelRole on addModel', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'addModel', payload: { name: 'dim_role', columns: [], modelRole: 'dimension' } });
    await waitForError(panel, /unknown role "dimension"/);
  });

  it('rejects an unknown keyType', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({
      type: 'toggleColumnKey',
      payload: { modelName: 'dim_task', columnName: 'task_id', keyType: 'bogus', value: true },
    });
    await waitForError(panel, /Unknown key type "bogus"/);
    const yml = fs.readFileSync(path.join(root, '.erd-studio', 'logical-models', 'dim_task.yml'), 'utf-8');
    expect(yml).not.toContain('undefined');
  });

  it('rejects non-finite positions', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'updatePositions', payload: { positions: { dim_task: { x: NaN, y: 1 } } } });
    await waitForError(panel, /finite/);
    expect(applyEditSpy).not.toHaveBeenCalled();
  });

  it('rejects an unknown cardinality on addRelationship', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({
      type: 'addRelationship',
      payload: { fromModel: 'fct_order', fromColumn: 'task_id', toModel: 'dim_task', toColumn: 'task_id', cardinality: 'lots' },
    });
    await waitForError(panel, /unknown cardinality "lots"/);
    expect(applyEditSpy).not.toHaveBeenCalled();
  });

  it('rejects an unknown modelRole on updateModelRole but accepts null', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'updateModelRole', payload: { modelName: 'dim_task', modelRole: 'dimension' } });
    await waitForError(panel, /unknown role "dimension"/);

    panel._simulateMessage({ type: 'updateModelRole', payload: { modelName: 'dim_task', modelRole: null } });
    await waitForType(panel, 'domainLoaded', 2);
  });

  it('rejects a non-finite annotation position', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'addAnnotation', payload: { id: 'n1', text: 'hi', x: Infinity, y: 0 } });
    await waitForError(panel, /Failed to add annotation/);
    expect(applyEditSpy).not.toHaveBeenCalled();
  });

  it('ignores a removeModels payload without a modelNames array', async () => {
    const { panel } = await openShowcase(root);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      panel._simulateMessage({ type: 'removeModels', payload: {} });
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections).toEqual([]);
    expect(applyEditSpy).not.toHaveBeenCalled();
  });

  it('rejects an invalid rename target via the shared rule', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'renameModel', payload: { oldName: 'dim_task', newName: '../dim_task' } });
    await waitForError(panel, /path separators/);
    expect(fs.existsSync(path.join(root, '.erd-studio', 'logical-models', 'dim_task.yml'))).toBe(true);
  });

  it('rejects an invalid addExistingModel name before touching disk', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'addExistingModel', payload: { modelName: '../dim_customer' } });
    await waitForError(panel, /path separators/);
    expect(applyEditSpy).not.toHaveBeenCalled();
  });

  it('rejects an updateAnnotation with a non-finite size before touching disk', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({
      type: 'updateAnnotation',
      payload: { id: 'note-1', width: Number.NaN, height: 120 },
    });
    await waitForError(panel, /width must be a finite number/);
    expect(applyEditSpy).not.toHaveBeenCalled();
  });

  it('rejects an updateAnnotation without a string id', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'updateAnnotation', payload: { id: 42, text: 'hi' } });
    await waitForError(panel, /id must be a non-empty string/);
    expect(applyEditSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// H36 — asking Claude Code to update dbt from Compare
// ---------------------------------------------------------------------------

describe.each(DBT_FIXTURES)('Ask Claude Code from Compare (H36) (%s storage)', (_storage, fixture) => {
  useFixture(fixture);

  // It needs the AI helper's sync guide (the DBML twin ships without .claude/).
  const SYNC_GUIDE = path.join('.claude', 'skills', 'erd-studio', 'SYNC.md');
  beforeEach(() => {
    const guide = path.join(root, SYNC_GUIDE);
    if (!fs.existsSync(guide)) {
      fs.mkdirSync(path.dirname(guide), { recursive: true });
      fs.writeFileSync(guide, '# ERD Studio — Sync Reconciliation Guide\n');
    }
  });

  const PLAN = path.join('.erd-studio', '.sync-plan.json');
  const ASK = { type: 'requestDbtChanges', payload: { keys: ['col:fct_task_event:duration_hours'], to: 'claude' } };

  /** The showcase with Compare open, and no plan from before. */
  async function openComparison() {
    fs.rmSync(path.join(root, PLAN), { force: true });
    const opened = await openShowcase(root);
    opened.panel._simulateMessage({ type: 'toggleDiscrepancy', payload: { enabled: true, compareAgainst: 'physical' } });
    await vi.waitFor(() => expect((opened.panel._postedMessages as Array<{ type: string; payload?: unknown }>)
      .some((m) => m.type === 'discrepancyReport' && m.payload)).toBe(true), { timeout: 8000 });
    return opened;
  }

  const answered = (panel: Awaited<ReturnType<typeof openShowcase>>['panel']): boolean =>
    (panel._postedMessages as Array<{ type: string }>).some((m) => m.type === 'dbtRequest');

  it('offers Set Up My AI Helper instead of launching when the sync guide is missing', async () => {
    fs.rmSync(path.join(root, SYNC_GUIDE));
    const { panel } = await openComparison();
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Set Up My AI Helper' as never);
    const exec = vi.spyOn(vscode.commands, 'executeCommand');

    panel._simulateMessage(ASK);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith('erdStudio.setupAiHelper'), { timeout: 8000 });

    expect(vscode.window.terminals).toHaveLength(0);
    const [message, options] = warn.mock.calls[0] as unknown as [string, { modal: boolean; detail: string }];
    expect(message).toMatch(/AI helper files/);
    expect(options.modal).toBe(true);
    expect(options.detail).toContain('.claude/skills/erd-studio/SYNC.md is missing');
  });

  async function flushMicrotasks(rounds = 20) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  it('does nothing when the confirmation is dismissed', async () => {
    const { panel } = await openComparison();
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined as never);

    panel._simulateMessage(ASK);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1), { timeout: 8000 });
    await flushMicrotasks();

    expect(vscode.window.terminals).toHaveLength(0);
    // Nothing was handed over, so nothing is written or said to be.
    expect(fs.existsSync(path.join(root, PLAN))).toBe(false);
    expect(answered(panel)).toBe(false);
    const [message, options] = warn.mock.calls[0] as unknown as [string, { modal: boolean; detail: string }];
    expect(message).toMatch(/Open Claude Code/);
    expect(options.modal).toBe(true);
    expect(options.detail).toContain('Command: claude');
  });

  const SYNC_PROMPT = 'Execute the erd-studio sync plan at .erd-studio/.sync-plan.json using the erd-studio skill. '
    + 'Read .claude/skills/erd-studio/SYNC.md for the action reference and follow the execution steps.';

  it('passes the prompt as claude\'s initial-prompt argument and never types into its TUI later', async () => {
    const { panel } = await openComparison();
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Open Claude Code' as never);
    panel._simulateMessage(ASK);
    await vi.waitFor(() => expect(vscode.window.terminals[0]?._sentText).toHaveLength(1), { timeout: 8000 });
    vi.useFakeTimers();

    expect(vscode.window.terminals).toHaveLength(1);
    const terminal = vscode.window.terminals[0];
    // One line: a first run's folder-trust prompt holds the argument, and no
    // later text (or its newline) can land on "No, exit".
    expect(terminal._sentText).toEqual([`claude "${SYNC_PROMPT}"`]);
    const [, options] = warn.mock.calls[0] as unknown as [string, { detail: string }];
    expect(options.detail).toContain(`Command: claude "${SYNC_PROMPT}"`);
    // The plan it is given holds the one change that was asked for.
    const plan = JSON.parse(fs.readFileSync(path.join(root, PLAN), 'utf-8'));
    expect(plan.columns).toHaveLength(1);
    expect(plan.columns[0]).toMatchObject({ modelName: 'fct_task_event', columnName: 'duration_hours', action: 'add-column-to-physical' });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(terminal._sentText).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('adds --dangerously-skip-permissions only when the setting is enabled and says so in the prompt', async () => {
    const { panel } = await openComparison();
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
      get: (_k: string, d?: unknown) => d,
      inspect: (key: string) => (key === 'claudeSync.skipPermissions' ? { globalValue: true } : undefined),
    } as never);
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Open Claude Code' as never);
    panel._simulateMessage(ASK);
    await vi.waitFor(() => expect(vscode.window.terminals[0]?._sentText).toHaveLength(1), { timeout: 8000 });
    vi.useFakeTimers();

    const [, options] = warn.mock.calls[0] as unknown as [string, { detail: string }];
    expect(options.detail).toContain(`Command: claude --dangerously-skip-permissions "${SYNC_PROMPT}"`);
    expect(vscode.window.terminals[0]._sentText).toEqual([`claude --dangerously-skip-permissions "${SYNC_PROMPT}"`]);
  });

  it('closing the terminal right after launch throws nothing later', async () => {
    const { panel } = await openComparison();
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Open Claude Code' as never);
    panel._simulateMessage(ASK);
    await vi.waitFor(() => expect(vscode.window.terminals[0]?._sentText).toHaveLength(1), { timeout: 8000 });
    vi.useFakeTimers();
    const terminal = vscode.window.terminals[0];
    expect(terminal._sentText).toHaveLength(1);

    terminal.dispose();
    await expect(vi.advanceTimersByTimeAsync(10_000)).resolves.not.toThrow();
    expect(terminal._sentText).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// #110 — Run dbt parse from the physical stage
// ---------------------------------------------------------------------------

describe.each(DBT_FIXTURES)('runDbtParse (#110) (%s storage)', (_storage, fixture) => {
  useFixture(fixture);

  const savedEnv = { PATH: process.env.PATH, VIRTUAL_ENV: process.env.VIRTUAL_ENV, CONDA_PREFIX: process.env.CONDA_PREFIX };
  let binDir: string;

  beforeEach(() => {
    // A fake `dbt` alone on PATH, so the test never depends on this machine.
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-dbt-bin-'));
    const dbt = path.join(binDir, process.platform === 'win32' ? 'dbt.exe' : 'dbt');
    // Like dbt parse, it rewrites the manifest (a success must leave a new one, not the old file); PATH holds only binDir.
    fs.writeFileSync(dbt, '#!/bin/sh\nif [ -f target/manifest.json ]; then /usr/bin/touch target/manifest.json; fi\n');
    fs.chmodSync(dbt, 0o755);
    process.env.PATH = binDir;
    delete process.env.VIRTUAL_ENV;
    delete process.env.CONDA_PREFIX;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) { delete process.env[k]; } else { process.env[k] = v; }
    }
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  afterEach(() => {
    _resetDbtRunsForTests();
    _resetDbtFlowsForTests();
    _resetDbtIdentityCacheForTests();
    setDbtRunHost(undefined);
  });

  it('is allowed on the physical stage and opens a dbt parse terminal that runs dbt itself (no typed line)', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    const feature = vi.spyOn(telemetry, 'feature');

    panel._simulateMessage({ type: 'runDbtParse' });

    await vi.waitFor(() => expect(vscode.window.terminals).toHaveLength(1));
    const terminal = vscode.window.terminals[0];
    expect(terminal._options).toMatchObject({ name: 'dbt parse', isTransient: true });
    expect(terminal._pty).toBeDefined();
    expect(terminal._sentText).toEqual([]);
    expect(feature).toHaveBeenCalledWith('dbtParse');
    expect(feature).toHaveBeenCalledWith('dbtParseLaunched');
    expect(lastError(panel)).not.toBe(PHYSICAL_READ_ONLY_MESSAGE);
  });

  // The fake dbt is a sh script, which Windows cannot run.
  it.skipIf(process.platform === 'win32')('passes the canvas that asked as the origin for Open Physical view', async () => {
    const { panel, doc } = await openShowcase(root);
    const asked: Array<string | undefined> = [];
    setDbtRunHost({
      storageDir: path.join(root, '.global-storage'),
      dbtConfig: () => defaultDbtProjectConfig(),
      physicalTarget: (origin) => { asked.push(origin?.toString()); return undefined; },
      originIsPhysical: (origin) => { asked.push(origin?.toString()); return false; },
      openPhysical: async () => true,
    });
    panel._simulateMessage({ type: 'runDbtParse' });
    await vi.waitFor(() => expect(vscode.window.terminals).toHaveLength(1));
    _openPty(vscode.window.terminals[0]);
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(0), { timeout: 4000 });
    expect(asked.every((u) => u === doc.uri.toString())).toBe(true);
  });

  it('routes runDbtCompile to the shared runner (a dbt compile pty terminal)', async () => {
    const { panel } = await openShowcase(root);
    const feature = vi.spyOn(telemetry, 'feature');
    panel._simulateMessage({ type: 'runDbtCompile' });
    await vi.waitFor(() => expect(vscode.window.terminals).toHaveLength(1));
    expect(vscode.window.terminals[0]._options).toMatchObject({ name: 'dbt compile', isTransient: true });
    expect(vscode.window.terminals[0]._sentText).toEqual([]);
    expect(feature).toHaveBeenCalledWith('dbtCompile');
    expect(feature).toHaveBeenCalledWith('dbtCompileLaunched');
  });
});

describe.each(DBT_FIXTURES)('physicalSwitchTarget / originIsPhysical (%s storage)', (_storage, fixture) => {
  useFixture(fixture);

  it('returns a logical canvas only, and falls back to the last active one', async () => {
    const { provider, panel, doc } = await openShowcase(root);
    expect(provider.physicalSwitchTarget(doc.uri)?.toString()).toBe(doc.uri.toString());
    expect(provider.physicalSwitchTarget(undefined)?.toString()).toBe(doc.uri.toString());
    expect(provider.physicalSwitchTarget(vscode.Uri.file(path.join(root, 'nope.json')))?.toString()).toBe(doc.uri.toString());
    expect(provider.originIsPhysical(doc.uri)).toBe(false);

    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    expect(provider.physicalSwitchTarget(doc.uri)).toBeUndefined();
    expect(provider.originIsPhysical(doc.uri)).toBe(true);
    expect(provider.originIsPhysical(undefined)).toBe(false);
  });

  it('is undefined in a logical-only window', async () => {
    const { provider, doc } = await openShowcase(root);
    provider.setLogicalOnly(true);
    expect(provider.physicalSwitchTarget(doc.uri)).toBeUndefined();
  });
  it('revealCanvas brings the canvas to the front (Open Physical view can target a background tab)', async () => {
    const { provider, panel, doc } = await openShowcase(root);
    const before = panel._reveals.length;
    expect(provider.revealCanvas(doc.uri)).toBe(true);
    expect(panel._reveals.length).toBe(before + 1);
    expect(provider.revealCanvas(vscode.Uri.file(path.join(root, 'nope.json')))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Export Diagram from the canvas toolbar
// ---------------------------------------------------------------------------

describe('exportDiagram', () => {
  /** Stand in for the real command (registered by activate()) and record its argument. */
  function captureExportCommand() {
    const calls: unknown[][] = [];
    const real = vscode.commands.executeCommand;
    vi.spyOn(vscode.commands, 'executeCommand').mockImplementation((async (command: string, ...args: unknown[]) => {
      if (command === 'erdStudio.exportDiagram') { calls.push(args); return undefined; }
      return real(command, ...args);
    }) as never);
    return calls;
  }

  it('runs erdStudio.exportDiagram with the panel\'s domain file', async () => {
    const { panel, file } = await openShowcase(root);
    const calls = captureExportCommand();

    await panel._simulateMessage({ type: 'exportDiagram' });

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect((calls[0][0] as { fsPath: string }).fsPath).toBe(file);
  });

  it('is allowed on the read-only physical stage (it always exports the logical design)', async () => {
    const { panel, file } = await openShowcase(root);
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    const calls = captureExportCommand();

    await panel._simulateMessage({ type: 'exportDiagram' });

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect((calls[0][0] as { fsPath: string }).fsPath).toBe(file);
    expect(lastError(panel)).not.toBe(PHYSICAL_READ_ONLY_MESSAGE);
  });

  it('refuses a payload and runs nothing', async () => {
    const { panel } = await openShowcase(root);
    const calls = captureExportCommand();

    await panel._simulateMessage({ type: 'exportDiagram', payload: { format: 'dbml' } });

    await waitForError(panel, /Export takes no payload/);
    expect(calls).toHaveLength(0);
  });

  it('activeDomainPath names the focused canvas only', async () => {
    const { provider, file } = await openShowcase(root);
    const tabGroups = vscode.window.tabGroups as unknown as { activeTabGroup: { activeTab?: unknown } };
    const saved = tabGroups.activeTabGroup.activeTab;
    try {
      tabGroups.activeTabGroup.activeTab = undefined;
      expect(provider.activeSubjectAreaPath()).toBeUndefined();
      tabGroups.activeTabGroup.activeTab = { input: new vscode.TabInputCustom(vscode.Uri.file(file), SUBJECT_AREA_EDITOR_VIEW_TYPE) };
      expect(provider.activeSubjectAreaPath()).toBe(file);
      // A custom editor this provider has no panel for is not a canvas.
      tabGroups.activeTabGroup.activeTab = { input: new vscode.TabInputCustom(vscode.Uri.file(path.join(root, 'x.json')), 'other') };
      expect(provider.activeSubjectAreaPath()).toBeUndefined();
    } finally {
      tabGroups.activeTabGroup.activeTab = saved;
    }
  });
});

// ---------------------------------------------------------------------------
// #113 — the logical stage's "Run dbt parse" hint
// ---------------------------------------------------------------------------

describe.each(DBT_FIXTURES)('manifestMissing hint (#113) (%s storage)', (_storage, fixture) => {
  useFixture(fixture);

  const removeManifest = () => fs.rmSync(path.join(root, 'target', 'manifest.json'), { force: true });
  const lastOf = (panel: MockPanel, type: string) => posted(panel).filter((m) => m.type === type).at(-1) as
    | (Posted & { manifestMissing?: boolean })
    | undefined;

  it('flags a logical domainLoaded when manifest.json is missing', async () => {
    removeManifest();
    const { panel } = await openShowcase(root);
    expect(lastOf(panel, 'domainLoaded')?.manifestMissing).toBe(true);
  });

  it('does not flag it when the manifest is present', async () => {
    const { panel } = await openShowcase(root);
    expect(lastOf(panel, 'domainLoaded')).not.toHaveProperty('manifestMissing');
  });

  it('does not flag it once the workspace has dismissed the hint', async () => {
    removeManifest();
    const { panel, context } = await openShowcase(root, { sendReady: false });
    await context.workspaceState.update(MANIFEST_HINT_DISMISSED_KEY, true);
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    expect(lastOf(panel, 'domainLoaded')).not.toHaveProperty('manifestMissing');
  });

  it('does not flag it in a project folder without dbt_project.yml (#111)', async () => {
    removeManifest();
    fs.rmSync(path.join(root, 'dbt_project.yml'));
    const { panel } = await openShowcase(root);
    expect(lastOf(panel, 'domainLoaded')).not.toHaveProperty('manifestMissing');
  });

  it('flags logical stageData but never physical stageData', async () => {
    removeManifest();
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    expect(lastOf(panel, 'stageData')).not.toHaveProperty('manifestMissing');

    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'logical', requestId: 2 } });
    await waitForType(panel, 'stageData', 2);
    expect(lastOf(panel, 'stageData')).toMatchObject({ requestId: 2, manifestMissing: true });
  });

  it('dismissManifestHint persists in workspaceState, records the feature and re-sends nothing', async () => {
    removeManifest();
    const { panel, context } = await openShowcase(root);
    const featureOnce = vi.spyOn(telemetry, 'featureOnce');
    const before = types(panel).length;

    panel._simulateMessage({ type: 'dismissManifestHint' });

    await vi.waitFor(() => expect(context.workspaceState.get(MANIFEST_HINT_DISMISSED_KEY)).toBe(true));
    expect(featureOnce).toHaveBeenCalledWith('manifestHintDismissed');
    expect(types(panel).slice(before)).toEqual([]);
  });

  it('refuses a dismissManifestHint carrying a payload', async () => {
    const { panel, context } = await openShowcase(root);
    panel._simulateMessage({ type: 'dismissManifestHint', payload: { forever: true } });
    await waitForError(panel, /takes no payload/);
    expect(context.workspaceState.get(MANIFEST_HINT_DISMISSED_KEY)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// H21 — message boundary: unknown types are logged, handler failures reported
// ---------------------------------------------------------------------------

describe('message boundary (H21)', () => {
  it('logs an unknown message type instead of dropping it silently', async () => {
    const { panel } = await openShowcase(root);
    const warn = vi.mocked(console.warn);
    warn.mockClear();

    panel._simulateMessage({ type: 'renameColumnGroup', payload: {} });
    await vi.waitFor(() =>
      expect(warn.mock.calls.some((c) => String(c[0]).includes('unknown webview message type "renameColumnGroup"'))).toBe(true),
    );
    expect(types(panel)).not.toContain('error');
    expect(applyEditSpy).not.toHaveBeenCalled();
  });

  it('logs a message without a string type', async () => {
    const { panel } = await openShowcase(root);
    const warn = vi.mocked(console.warn);
    warn.mockClear();

    panel._simulateMessage({ payload: { modelName: 'dim_task' } });
    await vi.waitFor(() =>
      expect(warn.mock.calls.some((c) => String(c[0]).includes('without a string "type"'))).toBe(true),
    );
    expect(types(panel)).not.toContain('error');
  });

  it('reports a handler that throws as an error message rather than an unhandled rejection', async () => {
    const { panel, provider } = await openShowcase(root);
    (provider as unknown as { handleUpdateModelGrain: unknown }).handleUpdateModelGrain = vi
      .fn()
      .mockRejectedValue(new Error('boom'));

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      panel._simulateMessage({ type: 'updateModelGrain', payload: { modelName: 'dim_task', grain: 'x' } });
      // Ours (#319): neither the exception's text nor the message type.
      await waitForError(panel, /^That action hit a problem in ERD Studio while handling it, so it may not have been done\./);
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections).toEqual([]);

    // The boundary must not poison the edit queue: a later mutation still runs.
    panel._simulateMessage({ type: 'updateModelRationale', payload: { modelName: 'dim_task', rationale: { purpose: 'after' } } });
    await waitForType(panel, 'domainLoaded', 2);
  });
});

// ---------------------------------------------------------------------------
// Feedback — `submitFeedback` message and requestFeedbackDialog()
// ---------------------------------------------------------------------------

const feedbackPayload = (overrides: Record<string, unknown> = {}) => ({
  kind: 'bug' as const,
  title: 'Edge vanished after rename',
  description: 'Renamed dim_task and the FK edge disappeared.',
  includeDiagnostics: true,
  domain: { stage: 'logical', modelCount: 4, relationshipCount: 3, schemaVersion: 5 },
  ...overrides,
});

const lastSubmitted = (panel: MockPanel) =>
  posted(panel).filter((m) => m.type === 'feedbackSubmitted').at(-1)?.payload as
    | { ok: boolean; commentedOn?: number; error?: string }
    | undefined;

describe('feedback (submitFeedback message)', () => {
  it('opens the prefilled GitHub issue for a valid payload', async () => {
    const { panel } = await openShowcase(root);
    const open = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);

    panel._simulateMessage({ type: 'submitFeedback', payload: feedbackPayload() });

    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    const url = String(open.mock.calls[0][0]);
    expect(url).toMatch(/^https:\/\/github\.com\/liam-machine\/erd-studio\/issues\/new\?/);
    expect(url).toContain('template=bug_report.yml');
    const decoded = decodeURIComponent(url.replace(/\+/g, ' '));
    expect(decoded).toContain('title=Edge vanished after rename');
    expect(decoded).toContain('description=Renamed dim_task and the FK edge disappeared.');
    expect(decoded).toContain('Canvas:     stage=logical, schemaVersion=5');
    // Nothing in the filed issue names the user's own domain.
    expect(decoded).not.toContain('showcase');
    expect(decoded).toContain('ERD Studio: 0.0.0-test');
    await vi.waitFor(() => expect(lastSubmitted(panel)).toEqual({ ok: true }));
    expect(lastError(panel)).toBeUndefined();
  });

  it('is accepted while viewing the physical stage (it is not a schema mutation)', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    const open = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);

    panel._simulateMessage({ type: 'submitFeedback', payload: feedbackPayload() });

    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(lastError(panel)).not.toBe(PHYSICAL_READ_ONLY_MESSAGE);
  });

  it('answers a malformed payload with feedbackSubmitted { ok: false }, never a bare error', async () => {
    const { panel } = await openShowcase(root);
    const open = vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);

    await panel._simulateMessage({ type: 'submitFeedback', payload: { title: 'no kind' } });
    await panel._simulateMessage({ type: 'submitFeedback', payload: null });
    await panel._simulateMessage({ type: 'submitFeedback' });
    await new Promise((r) => setTimeout(r, 20));

    expect(open).not.toHaveBeenCalled();
    expect(lastError(panel)).toBeUndefined();
    expect(posted(panel).filter((m) => m.type === 'feedbackSubmitted')).toHaveLength(3);
    expect(lastSubmitted(panel)?.ok).toBe(false);
    expect(typeof lastSubmitted(panel)?.error).toBe('string');
  });

  it('tells the user when the browser could not be opened, offering the link and the report', async () => {
    const { panel } = await openShowcase(root);
    vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(false);
    const showError = vi.spyOn(vscode.window, 'showErrorMessage');

    panel._simulateMessage({ type: 'submitFeedback', payload: feedbackPayload() });

    await vi.waitFor(() =>
      expect(showError).toHaveBeenCalledWith("ERD Studio couldn't open your browser.", 'Copy Link', 'Copy Report'),
    );
    await vi.waitFor(() => expect(lastSubmitted(panel)).toEqual({ ok: false, error: "ERD Studio couldn't open your browser." }));
    expect(lastError(panel)).toBeUndefined();
  });

  it('turns a thrown error into a failed reply and records it for later diagnostics', async () => {
    const { panel } = await openShowcase(root);
    vi.spyOn(vscode.env, 'openExternal').mockRejectedValue(new Error('EPERM'));

    panel._simulateMessage({ type: 'submitFeedback', payload: feedbackPayload() });

    // The dialog gets a sentence, never the raw exception (#285); the log keeps it.
    await vi.waitFor(() => expect(lastSubmitted(panel)).toEqual({
      ok: false,
      error: "ERD Studio couldn't open your report on GitHub. This is a problem in ERD Studio, not something you did.",
    }));
    expect(hostErrorLog.recent().at(-1)).toMatch(/\[submitFeedback\] EPERM$/);
    expect(types(panel)).not.toContain('error');
  });

  it('writes nothing to global storage — a report carries no files at all', async () => {
    // The dialog captures no image, so there is nothing to save as the
    // fallback for a refused clipboard, and no folder to reveal.
    const { panel } = await openShowcase(root);
    vi.spyOn(vscode.env, 'openExternal').mockResolvedValue(true);
    const info = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);

    panel._simulateMessage({ type: 'submitFeedback', payload: feedbackPayload() });

    await vi.waitFor(() => expect(lastSubmitted(panel)?.ok).toBe(true));
    expect(fs.existsSync(path.join(root, '.global-storage', 'feedback'))).toBe(false);
    expect(info).not.toHaveBeenCalled();
  });
});

describe('requestFeedbackDialog', () => {
  afterEach(() => {
    vscode.window.tabGroups.activeTabGroup.activeTab = undefined;
  });

  it('routes to the focused canvas and returns true', async () => {
    const { provider, panel, doc } = await openShowcase(root);
    vscode.window.tabGroups.activeTabGroup.activeTab = {
      input: new vscode.TabInputCustom(doc.uri, SUBJECT_AREA_EDITOR_VIEW_TYPE),
    };

    expect(provider.requestFeedbackDialog({ kind: 'bug', title: 'From palette' })).toBe(true);

    await vi.waitFor(() =>
      expect(posted(panel).at(-1)).toEqual({
        type: 'openFeedback',
        payload: { kind: 'bug', title: 'From palette' },
      }),
    );
  });

  it('returns false (so the caller falls back to the QuickPick flow) when no canvas of ours is focused', async () => {
    const { provider, panel } = await openShowcase(root);
    const before = posted(panel).length;

    vscode.window.tabGroups.activeTabGroup.activeTab = undefined;
    expect(provider.requestFeedbackDialog()).toBe(false);

    // A text editor tab (not a custom editor input)
    vscode.window.tabGroups.activeTabGroup.activeTab = { input: { uri: vscode.Uri.file('/elsewhere.json') } };
    expect(provider.requestFeedbackDialog()).toBe(false);

    // One of our canvases, but for a document this provider has not opened
    vscode.window.tabGroups.activeTabGroup.activeTab = {
      input: new vscode.TabInputCustom(
        vscode.Uri.file(path.join(root, '.erd-studio', 'silver', 'other.json')),
        SUBJECT_AREA_EDITOR_VIEW_TYPE,
      ),
    };
    expect(provider.requestFeedbackDialog()).toBe(false);

    expect(posted(panel).length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Layer folders — logical-models/{layer}/{name}.yml (issue #76)
// ---------------------------------------------------------------------------

describe('tableFolderForSubjectArea', () => {
  it('is the layer directory of the domain file', () => {
    expect(tableFolderForSubjectArea('/p/.erd-studio/silver/showcase.json')).toBe('silver');
    expect(tableFolderForSubjectArea('/p/.erd-studio/gold/finance.json')).toBe('gold');
    expect(tableFolderForSubjectArea(path.join('C:', 'p', '.erd-studio', 'bronze', 'x.json'))).toBe('bronze');
  });

  it('returns whatever the parent directory is called (TableLibraryService rejects non-layer names)', () => {
    expect(tableFolderForSubjectArea('/tmp/Some Folder/domain.json')).toBe('Some Folder');
  });
});

describe('layer folders in the edit pipeline (issue #76)', () => {
  const lib = () => path.join(root, '.erd-studio', 'logical-models');

  /** Move a fixture model file from the top level into logical-models/{folder}/. */
  function moveIntoFolder(name: string, folder: string, prependComment?: string): string {
    const from = path.join(lib(), `${name}.yml`);
    const to = path.join(lib(), folder, `${name}.yml`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const text = fs.readFileSync(from, 'utf-8');
    fs.writeFileSync(to, prependComment ? `${prependComment}\n${text}` : text);
    fs.unlinkSync(from);
    return to;
  }

  /** Write an empty v5 domain at {layer}/{domain}.json, open it in a fresh provider and wait for the first load. */
  async function openNewSubjectArea(layer: string, domain: string) {
    const file = path.join(root, '.erd-studio', layer, `${domain}.json`);
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 5,
      domain,
      layer,
      description: '',
      logical: { models: [], relationships: [] },
      viewConfig: { positions: {} },
    }, null, 2) + '\n');
    const built = buildProvider(root);
    const doc = makeDoc(file);
    const panel = vscode.createMockWebviewPanel();
    await built.provider.resolveCustomTextEditor(
      doc as unknown as import('vscode').TextDocument,
      panel as unknown as import('vscode').WebviewPanel,
      {} as import('vscode').CancellationToken,
    );
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    return { ...built, doc, panel, file };
  }

  it('renaming a model that lives in silver/ writes the new file in silver/ and deletes the old one', async () => {
    moveIntoFolder('dim_task', 'silver', '# hand-written note');
    const { panel, doc } = await openShowcase(root);
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'renameModel', payload: { oldName: 'dim_task', newName: 'dim_work_item' } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    const renamed = path.join(lib(), 'silver', 'dim_work_item.yml');
    expect(fs.existsSync(renamed)).toBe(true);
    expect(fs.existsSync(path.join(lib(), 'silver', 'dim_task.yml'))).toBe(false);
    expect(fs.existsSync(path.join(lib(), 'dim_work_item.yml'))).toBe(false);
    const text = fs.readFileSync(renamed, 'utf-8');
    expect(text).toContain('# hand-written note');
    expect(text).toContain('name: dim_work_item');
    expect(JSON.parse(doc.getText()).logical.models).toContain('dim_work_item');
    expect(lastError(panel)).toBeUndefined();
  });

  it('renaming a top-level model keeps it at the top level, even from a silver domain', async () => {
    const { panel } = await openShowcase(root);
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'renameModel', payload: { oldName: 'dim_task', newName: 'dim_work_item' } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(fs.existsSync(path.join(lib(), 'dim_work_item.yml'))).toBe(true);
    expect(fs.existsSync(path.join(lib(), 'silver', 'dim_work_item.yml'))).toBe(false);
    expect(fs.existsSync(path.join(lib(), 'dim_task.yml'))).toBe(false);
  });

  it('an edit to a model in silver/ edits that file in place and creates no top-level file', async () => {
    const inFolder = moveIntoFolder('dim_task', 'silver', '# keep this comment');
    const { panel } = await openShowcase(root);

    panel._simulateMessage({
      type: 'updateModelDescription',
      payload: { modelName: 'dim_task', description: 'Edited in its layer folder' },
    });
    await vi.waitFor(
      () => expect(fs.readFileSync(inFolder, 'utf-8')).toContain('description: Edited in its layer folder'),
      { timeout: 4000 },
    );
    expect(fs.readFileSync(inFolder, 'utf-8')).toContain('# keep this comment');
    expect(fs.existsSync(path.join(lib(), 'dim_task.yml'))).toBe(false);

    panel._simulateMessage({
      type: 'addColumn',
      payload: { modelName: 'dim_task', column: { name: 'extra_col', dataType: 'int', description: '' } },
    });
    await vi.waitFor(
      () => expect(fs.readFileSync(inFolder, 'utf-8')).toContain('extra_col'),
      { timeout: 4000 },
    );
    expect(fs.existsSync(path.join(lib(), 'dim_task.yml'))).toBe(false);
    expect(fs.readdirSync(path.join(lib(), 'silver'))).toEqual(['dim_task.yml']);
    expect(lastError(panel)).toBeUndefined();
  });

  it('a model at the top level stays there when edited from a silver domain (no migration on edit)', async () => {
    const topLevel = path.join(lib(), 'dim_customer.yml');
    const { panel } = await openShowcase(root);

    panel._simulateMessage({
      type: 'updateModelDescription',
      payload: { modelName: 'dim_customer', description: 'Still at the top' },
    });
    await vi.waitFor(
      () => expect(fs.readFileSync(topLevel, 'utf-8')).toContain('description: Still at the top'),
      { timeout: 4000 },
    );
    expect(fs.existsSync(path.join(lib(), 'silver', 'dim_customer.yml'))).toBe(false);
    expect(fs.existsSync(path.join(lib(), 'silver'))).toBe(false);
  });

  it('addExistingModel into a flat library seeds the file at the top level', async () => {
    fs.unlinkSync(path.join(lib(), 'fct_sale.yml'));
    const { panel } = await openShowcase(root);
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModel', payload: { modelName: 'fct_sale' } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(fs.existsSync(path.join(lib(), 'fct_sale.yml'))).toBe(true);
    expect(fs.existsSync(path.join(lib(), 'silver'))).toBe(false);
  });

  it('addExistingModel seeds a new library file from the dbt yml into the domain\'s layer folder', async () => {
    // fct_sale is in the dbt project yml but not in showcase; drop its library file so it gets seeded.
    fs.unlinkSync(path.join(lib(), 'fct_sale.yml'));
    moveIntoFolder('dim_location', 'gold'); // the library has opted into folders
    const { panel, doc } = await openShowcase(root);
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModel', payload: { modelName: 'fct_sale' } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    const seeded = path.join(lib(), 'silver', 'fct_sale.yml');
    expect(fs.existsSync(seeded)).toBe(true);
    expect(fs.readFileSync(seeded, 'utf-8')).toContain('name: fct_sale');
    expect(fs.existsSync(path.join(lib(), 'fct_sale.yml'))).toBe(false);
    expect(JSON.parse(doc.getText()).logical.models).toContain('fct_sale');
    expect(lastError(panel)).toBeUndefined();
  });

  it('a hand-made folder that is not a layer does not opt the library into layer folders', async () => {
    fs.unlinkSync(path.join(lib(), 'fct_sale.yml'));
    moveIntoFolder('dim_location', 'Staging');
    const { panel } = await openShowcase(root);
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModel', payload: { modelName: 'fct_sale' } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(fs.existsSync(path.join(lib(), 'fct_sale.yml'))).toBe(true);
    expect(fs.existsSync(path.join(lib(), 'silver'))).toBe(false);
  });

  it('addExistingModel from a gold domain seeds into gold/', async () => {
    fs.unlinkSync(path.join(lib(), 'fct_sale.yml'));
    moveIntoFolder('dim_location', 'silver'); // the library has opted into (layer) folders
    const { panel } = await openNewSubjectArea('gold', 'reporting');
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModel', payload: { modelName: 'fct_sale' } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(fs.existsSync(path.join(lib(), 'gold', 'fct_sale.yml'))).toBe(true);
    expect(fs.existsSync(path.join(lib(), 'silver', 'fct_sale.yml'))).toBe(false);
  });

  it('addExistingModel of a model already in another layer folder references it without moving or copying', async () => {
    const inSilver = moveIntoFolder('fct_sale', 'silver');
    const { panel, doc } = await openNewSubjectArea('gold', 'reporting');
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModel', payload: { modelName: 'fct_sale' } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(fs.existsSync(inSilver)).toBe(true);
    expect(fs.existsSync(path.join(lib(), 'gold', 'fct_sale.yml'))).toBe(false);
    expect(fs.existsSync(path.join(lib(), 'fct_sale.yml'))).toBe(false);
    expect(JSON.parse(doc.getText()).logical.models).toContain('fct_sale');
  });

  it('names the real folder when addModel collides with a model in a layer folder', async () => {
    moveIntoFolder('fct_sale', 'gold');
    const { panel } = await openShowcase(root);
    panel._simulateMessage({
      type: 'addModel',
      payload: { name: 'fct_sale', columns: [{ name: 'sale_id', dataType: 'int', description: '' }] },
    });
    await waitForError(panel, /already exists in the Table Library/);
    expect(lastError(panel)).toContain('(logical-models/gold/fct_sale.yml)');
    expect(fs.existsSync(path.join(lib(), 'silver', 'fct_sale.yml'))).toBe(false);
  });

  it('names the real folder when a rename collides with a model in a layer folder', async () => {
    moveIntoFolder('fct_sale', 'gold');
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'renameModel', payload: { oldName: 'dim_task', newName: 'fct_sale' } });
    await waitForError(panel, /already exists in the Table Library/);
    expect(lastError(panel)).toContain('(logical-models/gold/fct_sale.yml)');
    expect(fs.existsSync(path.join(lib(), 'dim_task.yml'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Add models from dbt (the empty canvas's batch add)
// ---------------------------------------------------------------------------

describe.each(DBT_FIXTURES)('addModelsFromDbt (%s storage)', (storage, fixture) => {
  useFixture(fixture);

  const SILVER_MODELS = ['dim_customer', 'dim_project', 'dim_task', 'fct_order', 'fct_sale'];

  /** Answer the scope QuickPick with the `folder:<folder>` scope. */
  function pickFolder(folder: string) {
    return vi.spyOn(vscode.window, 'showQuickPick').mockImplementationOnce(async (items: any) => {
      const list = await items;
      return list.find((i: any) => i.scope?.id === `folder:${folder}`);
    });
  }

  async function openEmptySubjectArea(layer: string, domain: string) {
    const file = diagramPath(root, storage, layer, domain);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, storage === 'yaml'
      ? JSON.stringify({
        schemaVersion: 5,
        domain,
        layer,
        description: '',
        logical: { models: [], relationships: [] },
        viewConfig: { positions: {} },
      }, null, 2) + '\n'
      : `Project ${domain} {\n  erd_schema_version: '7'\n}\n`);
    const built = buildProvider(root);
    const doc = makeDoc(file);
    const panel = vscode.createMockWebviewPanel();
    await built.provider.resolveCustomTextEditor(
      doc as unknown as import('vscode').TextDocument,
      panel as unknown as import('vscode').WebviewPanel,
      {} as import('vscode').CancellationToken,
    );
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    return { ...built, doc, panel, file };
  }

  const lastLoaded = (panel: MockPanel) => posted(panel).filter((m) => m.type === 'domainLoaded').at(-1) as any;

  it('records emptyCanvas when a logical canvas opens on a domain with no models', async () => {
    const feature = vi.spyOn(telemetry, 'feature');
    await openEmptySubjectArea('gold', 'reporting');
    expect(feature).toHaveBeenCalledWith('emptyCanvas');
  });

  it('does not record emptyCanvas for a domain with models', async () => {
    const feature = vi.spyOn(telemetry, 'feature');
    await openShowcase(root);
    expect(feature).not.toHaveBeenCalledWith('emptyCanvas');
  });

  it('fills an empty domain in one edit, seeds missing library files and asks for an auto layout', async () => {
    fs.unlinkSync(tableFilePath(root, storage, 'fct_sale')!);
    const feature = vi.spyOn(telemetry, 'feature');
    const { panel, doc } = await openEmptySubjectArea('gold', 'reporting');
    const edits = applyEditSpy.mock.calls.length;
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;
    pickFolder('silver');

    panel._simulateMessage({ type: 'addModelsFromDbt' });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(lastError(panel)).toBeUndefined();
    expect(applyEditSpy.mock.calls.length).toBe(edits + 1);
    const onDisk = readDiagram(root, doc.uri.fsPath, doc.getText());
    expect([...onDisk.models].sort()).toEqual(SILVER_MODELS);
    const rels = onDisk.relationships.map((r: any) => `${r.fromModel}.${r.fromColumn}->${r.toModel}.${r.toColumn}`).sort();
    expect(rels).toEqual([
      // DBML keeps every relationship in the library, so a diagram draws each Ref between its
      // tables: also dim_project's self-reference, which the YAML fixture keeps in showcase.json.
      ...(storage === 'dbml' ? ['dim_project.parent_project_key->dim_project.project_key'] : []),
      'dim_task.project_key->dim_project.project_key',
      'fct_order.customer_key->dim_customer.customer_key',
      'fct_order.project_key->dim_project.project_key',
      // Tested on dim_task, whose key is unique: stored on the many side (#133).
      'fct_sale.amount->dim_task.task_key',
      'fct_sale.sale_id->dim_project.project_key',
    ]);
    // Still a fresh layout: no stored position, so the webview runs ELK, and
    // saves it, because the layout is this edit's (the user's own).
    for (const name of SILVER_MODELS) expect(onDisk.positions[name]).toBeUndefined();
    expect(lastLoaded(panel).autoLayout).toBe(true);
    expect(lastLoaded(panel).saveLayout).toBe(true);
    const elk = Object.fromEntries(SILVER_MODELS.map((name, i) => [name, { x: i * 300, y: 40 }]));
    panel._simulateMessage({ type: 'updatePositions', payload: { positions: elk } });
    await vi.waitFor(() => expect(applyEditSpy.mock.calls.length).toBe(edits + 2));
    await vi.waitFor(() => expect(readDiagram(root, doc.uri.fsPath).positions).toEqual(elk));
    // Only the model missing from the library was seeded: flat YAML library → top level;
    // DBML → the diagram's layer (gold), in its dbt schema's folder or the layer's.
    const seeded = tableFilePath(root, storage, 'fct_sale');
    expect(seeded).toBeDefined();
    const seededRel = path.relative(path.join(root, '.erd-studio'), seeded!).split(path.sep).join('/');
    expect(seededRel).toMatch(storage === 'yaml' ? /^logical-models\/fct_sale\.yml$/ : /^gold\/tables\/[^/]+\/fct_sale\.dbml$/);
    expect(feature).toHaveBeenCalledWith('addFromDbt');
  });

  it('the saved layout an add into an empty diagram is owed is asked for once: a later refresh or stage switch asks for an unsaved one', async () => {
    const { provider, panel, doc } = await openEmptySubjectArea('gold', 'reporting');
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;
    pickFolder('silver');
    panel._simulateMessage({ type: 'addModelsFromDbt' });
    await waitForType(panel, 'domainLoaded', loads + 1);
    expect(lastLoaded(panel)).toMatchObject({ autoLayout: true, saveLayout: true });
    const edits = applyEditSpy.mock.calls.length;
    const added = fs.readFileSync(doc.uri.fsPath, 'utf-8');

    // The webview's layout never came back (ELK and the grid both failed). A stage switch, then a watcher refresh.
    await panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await panel._simulateMessage({ type: 'switchStage', payload: { stage: 'logical', requestId: 2 } });
    await provider.refreshAllOpenSubjectAreas();
    await waitForType(panel, 'domainLoaded', loads + 2);
    expect(lastLoaded(panel).autoLayout).toBe(true);
    expect(lastLoaded(panel)).not.toHaveProperty('saveLayout');
    expect(applyEditSpy.mock.calls.length).toBe(edits);
    expect(fs.readFileSync(doc.uri.fsPath, 'utf-8')).toBe(added);
  });

  it('places new models beside existing ones in a domain that already has models', async () => {
    const { panel, doc } = await openShowcase(root);
    const edits = applyEditSpy.mock.calls.length;
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;
    const before = readDiagram(root, doc.uri.fsPath);
    const spy = pickFolder('silver');

    panel._simulateMessage({ type: 'addModelsFromDbt', payload: {} });
    await waitForType(panel, 'domainLoaded', loads + 1);

    // Models already in showcase are not offered.
    const offered = (await spy.mock.calls[0][0] as any[]).find((i) => i.scope?.id === 'folder:silver');
    expect(offered.scope.modelNames).toEqual(['fct_sale']);
    expect(applyEditSpy.mock.calls.length).toBe(edits + 1);
    const after = readDiagram(root, doc.uri.fsPath, doc.getText());
    expect(after.models).toEqual([...before.models, 'fct_sale']);
    expect(after.positions.fct_sale).toEqual({ x: expect.any(Number), y: expect.any(Number) });
    expect(lastLoaded(panel).autoLayout).toBeUndefined();
    const key = (r: { fromModel: string; fromColumn: string; toModel: string; toColumn: string }) => `${r.fromModel}.${r.fromColumn}->${r.toModel}.${r.toColumn}`;
    const had = new Set(before.relationships.map(key));
    const added = after.relationships.filter((r) => !had.has(key(r)));
    expect(added.length).toBeGreaterThan(0);
    expect(added.every((r) => r.fromModel === 'fct_sale' || r.toModel === 'fct_sale')).toBe(true);
    // Everything that was there stays.
    expect(after.relationships.map(key)).toEqual(expect.arrayContaining([...had]));
  });

  it('writes nothing when the picker is cancelled', async () => {
    const { panel, file } = await openShowcase(root);
    const before = fs.readFileSync(file, 'utf-8');
    const edits = applyEditSpy.mock.calls.length;
    const spy = vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValueOnce(undefined as any);

    panel._simulateMessage({ type: 'addModelsFromDbt' });
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));

    expect(applyEditSpy.mock.calls.length).toBe(edits);
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    expect(lastError(panel)).toBeUndefined();
  });

  it('counts the start and a cancelled picker as features, never as an error', async () => {
    const { panel } = await openShowcase(root);
    const feature = vi.spyOn(telemetry, 'feature');
    const error = vi.spyOn(telemetry, 'error');
    const spy = vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValueOnce(undefined as any);

    panel._simulateMessage({ type: 'addModelsFromDbt' });
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    await vi.waitFor(() => expect(feature).toHaveBeenCalledWith('addFromDbtCancelled'));
    expect(feature).toHaveBeenCalledWith('addFromDbtStarted');
    expect(error).not.toHaveBeenCalled();
  });

  it('rejects a payload that carries data', async () => {
    const { panel } = await openShowcase(root);
    panel._simulateMessage({ type: 'addModelsFromDbt', payload: { modelNames: ['fct_sale'] } });
    await waitForError(panel, /takes no payload/);
  });

  it('is refused on the physical stage', async () => {
    const { panel, file } = await openShowcase(root);
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    const before = fs.readFileSync(file, 'utf-8');
    const spy = vi.spyOn(vscode.window, 'showQuickPick');

    panel._simulateMessage({ type: 'addModelsFromDbt' });
    await waitForError(panel, new RegExp(PHYSICAL_READ_ONLY_MESSAGE.slice(0, 30)));
    expect(spy).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });
});

describe('addExistingModels (#160)', () => {
  const lib = () => path.join(root, '.erd-studio', 'logical-models');
  // Library models not yet in showcase.
  const TO_ADD = ['fct_sale', 'dim_location', 'fct_large_table'];

  it('adds every picked model in ONE edit, each at its own position', async () => {
    const { panel, doc } = await openShowcase(root);
    const before = JSON.parse(doc.getText());
    const edits = applyEditSpy.mock.calls.length;
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: TO_ADD } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(lastError(panel)).toBeUndefined();
    expect(applyEditSpy.mock.calls.length - edits).toBe(1); // one undo step
    const after = JSON.parse(doc.getText());
    expect(after.logical.models).toEqual([...before.logical.models, ...TO_ADD]);
    const spots = TO_ADD.map((n) => after.viewConfig.positions[n]);
    for (const p of spots) expect(p).toEqual({ x: expect.any(Number), y: expect.any(Number) });
    expect(new Set(spots.map((p) => `${p.x},${p.y}`)).size).toBe(TO_ADD.length);
  });

  it('is not held to the 15-model cap of Add models from dbt', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `picked_${String(i).padStart(2, '0')}`);
    for (const name of names) {
      fs.writeFileSync(path.join(lib(), `${name}.yml`), `name: ${name}\ncolumns:\n  - name: id\n    dataType: INT\n`);
    }
    const { panel, doc } = await openShowcase(root);
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: names } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(JSON.parse(doc.getText()).logical.models).toEqual(expect.arrayContaining(names));
    expect(lastError(panel)).toBeUndefined();
  });

  it('seeds a dbt-only pick into the library, as a single add does', async () => {
    fs.unlinkSync(path.join(lib(), 'fct_sale.yml'));
    const { panel, doc } = await openShowcase(root);
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: ['fct_sale', 'dim_location'] } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(JSON.parse(doc.getText()).logical.models).toEqual(expect.arrayContaining(['fct_sale', 'dim_location']));
    expect(fs.existsSync(path.join(lib(), 'fct_sale.yml'))).toBe(true);
  });

  it('adds a library model dbt has disabled, as a single add does', async () => {
    const manifestPath = path.join(root, 'target', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    manifest.disabled = { 'model.showcase.dim_location': [{ name: 'dim_location' }] };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const { panel, doc } = await openShowcase(root);
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: ['dim_location', 'fct_sale'] } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(JSON.parse(doc.getText()).logical.models).toEqual(expect.arrayContaining(['dim_location', 'fct_sale']));
  });

  it('names a pick already in the diagram under another case instead of dropping it silently', async () => {
    const { panel, doc } = await openShowcase(root);
    const already = JSON.parse(doc.getText()).logical.models[0] as string;
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: [already.toUpperCase(), 'fct_sale'] } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    const models = JSON.parse(doc.getText()).logical.models as string[];
    expect(models).toContain('fct_sale');
    expect(models).not.toContain(already.toUpperCase());
    // Named on the canvas, where the user is looking.
    await vi.waitFor(() => expect(panel._postedMessages).toContainEqual({
      type: 'canvasNotice', payload: { message: `Added 1 table. Already on this diagram: ${already.toUpperCase()}.` },
    }));
  });

  it('records the add as addModel, never as Add models from dbt', async () => {
    const feature = vi.spyOn(telemetry, 'feature');
    const { panel } = await openShowcase(root);
    const loads = types(panel).filter((t) => t === 'domainLoaded').length;

    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: TO_ADD } });
    await waitForType(panel, 'domainLoaded', loads + 1);

    expect(feature).toHaveBeenCalledWith('addModel');
    expect(feature).not.toHaveBeenCalledWith('addFromDbt');
  });

  it('refuses a v4 domain and leaves the file untouched', async () => {
    const file = path.join(root, '.erd-studio', 'silver', 'legacy.json');
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 4,
      domain: 'legacy',
      layer: 'silver',
      logical: { models: [{ name: 'dim_customer', columns: [] }], relationships: [] },
    }, null, 2) + '\n');
    const built = buildProvider(root);
    const doc = makeDoc(file);
    const panel = vscode.createMockWebviewPanel();
    await built.provider.resolveCustomTextEditor(
      doc as unknown as import('vscode').TextDocument,
      panel as unknown as import('vscode').WebviewPanel,
      {} as import('vscode').CancellationToken,
    );
    panel._simulateMessage({ type: 'ready' });
    await waitForType(panel, 'domainLoaded');
    const before = doc.getText();
    const edits = applyEditSpy.mock.calls.length;

    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: ['fct_sale', 'dim_location'] } });
    await waitForError(panel, /needs the central Table Library/);
    expect(applyEditSpy.mock.calls.length).toBe(edits);
    expect(doc.getText()).toBe(before);
  });

  it('rejects an unsafe name or an empty list before touching disk', async () => {
    const { panel, file } = await openShowcase(root);
    const before = fs.readFileSync(file, 'utf-8');
    const edits = applyEditSpy.mock.calls.length;

    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: ['fct_sale', '../evil'] } });
    await waitForError(panel, /^Failed to add tables: /);
    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: [] } });
    await waitForError(panel, /needs a list of table names/);

    expect(applyEditSpy.mock.calls.length).toBe(edits);
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    expect(fs.existsSync(path.join(root, '.erd-studio', 'evil.yml'))).toBe(false);
  });

  it('is refused on the physical stage', async () => {
    const { panel, file } = await openShowcase(root);
    panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await waitForType(panel, 'stageData');
    const before = fs.readFileSync(file, 'utf-8');

    panel._simulateMessage({ type: 'addExistingModels', payload: { modelNames: TO_ADD } });
    await waitForError(panel, new RegExp(PHYSICAL_READ_ONLY_MESSAGE.slice(0, 30)));
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });
});

describe('layoutFinished telemetry', () => {
  it('counts a failed layout as an error, and a failed first-open layout as both errors', async () => {
    const { panel } = await openShowcase(root);
    const error = vi.spyOn(telemetry, 'error');
    const feature = vi.spyOn(telemetry, 'feature');

    panel._simulateMessage({ type: 'layoutFinished', payload: { ms: 12, ok: false } });
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('layoutFailed'));
    expect(error).not.toHaveBeenCalledWith('firstLayoutFailed');
    expect(feature).toHaveBeenCalledWith('layoutFailed');

    error.mockClear();
    panel._simulateMessage({ type: 'layoutFinished', payload: { ms: 12, ok: false, firstOpen: true } });
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('firstLayoutFailed'));
    expect(error).toHaveBeenCalledWith('layoutFailed');

    error.mockClear();
    panel._simulateMessage({ type: 'layoutFinished', payload: { ms: 12, ok: true, firstOpen: true } });
    await new Promise((r) => setTimeout(r, 20));
    expect(error).not.toHaveBeenCalled();
  });
});

describe('describeSkippedDbtModels', () => {
  it('lists only the reasons worth telling the user', () => {
    expect(describeSkippedDbtModels([
      { name: 'a', reason: 'duplicate' },
      { name: 'b', reason: 'already-in-domain' },
    ])).toBe('');
    expect(describeSkippedDbtModels([
      { name: 'x', reason: 'not-found' },
      { name: 'y', reason: 'disabled' },
    ])).toBe('Left out: x (not found in dbt), y (disabled in dbt).');
  });

  it('words a missing pick without dbt in a folder without dbt (logical only)', () => {
    expect(describeSkippedDbtModels([{ name: 'x', reason: 'not-found' }], { logicalOnly: true }))
      .toBe('Left out: x (not in the Table Library).');
    expect(describeSkippedDbtModels([{ name: 'x', reason: 'not-found' }], { logicalOnly: false }))
      .toBe('Left out: x (not found in dbt).');
  });

  it('caps the list at five names', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ name: `m${i}`, reason: 'over-limit' as const }));
    expect(describeSkippedDbtModels(many)).toMatch(/and 2 more\.$/);
  });
});

// ---------------------------------------------------------------------------
// The onboarding guide (Show Me Around): phase B on a canvas
// ---------------------------------------------------------------------------

describe('the onboarding guide on a canvas', () => {
  afterEach(() => {
    vscode.window.tabGroups.activeTabGroup.activeTab = undefined;
  });

  function fakeGuide(start?: { dbml: boolean; semanticDir: string }) {
    return {
      takeCanvas: vi.fn(() => start),
      startOnCanvas: vi.fn(() => ({ dbml: true, semanticDir: '.erd-studio' })),
      onCanvasAction: vi.fn(),
    };
  }

  it('starts phase B once the diagram has loaded, when the host says it is due', async () => {
    const opened = await openShowcase(root, { sendReady: false });
    const guide = fakeGuide({ dbml: true, semanticDir: '.erd-studio' });
    opened.provider.setOnboardingGuide(guide);
    opened.panel._simulateMessage({ type: 'ready' });
    await waitForType(opened.panel, 'guideStart');
    const all = types(opened.panel);
    expect(all.indexOf('guideStart')).toBeGreaterThan(all.indexOf('domainLoaded'));
    expect(posted(opened.panel).find((m) => m.type === 'guideStart')?.payload).toEqual({ dbml: true, semanticDir: '.erd-studio' });
    expect(guide.takeCanvas).toHaveBeenCalledTimes(1);
  });

  it('posts nothing when the guide is not due', async () => {
    const opened = await openShowcase(root, { sendReady: false });
    opened.provider.setOnboardingGuide(fakeGuide(undefined));
    opened.panel._simulateMessage({ type: 'ready' });
    await waitForType(opened.panel, 'domainLoaded');
    await new Promise((r) => setTimeout(r, 20));
    expect(types(opened.panel)).not.toContain('guideStart');
  });

  it('hands each valid action to the host, on the physical stage too, and drops anything else', async () => {
    const opened = await openShowcase(root);
    const guide = fakeGuide(undefined);
    opened.provider.setOnboardingGuide(guide);
    opened.panel._simulateMessage({ type: 'guide', payload: { action: 'star' } });
    opened.panel._simulateMessage({ type: 'guide', payload: { action: 'step', step: 'canvasTable', extra: 'x' } });
    opened.panel._simulateMessage({ type: 'guide', payload: { action: 'openExternal', url: 'https://evil.example' } });
    opened.panel._simulateMessage({ type: 'guide' });
    await vi.waitFor(() => expect(guide.onCanvasAction).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(guide.onCanvasAction.mock.calls.map((c) => c[0])).toEqual([{ action: 'star' }, { action: 'step', step: 'canvasTable' }]);
    expect(lastError(opened.panel)).toBeUndefined();
  });

  it('is allowed while the canvas shows the physical stage', async () => {
    const opened = await openShowcase(root);
    const guide = fakeGuide(undefined);
    opened.provider.setOnboardingGuide(guide);
    opened.panel._simulateMessage({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await new Promise((r) => setTimeout(r, 50));
    opened.panel._simulateMessage({ type: 'guide', payload: { action: 'skip' } });
    await vi.waitFor(() => expect(guide.onCanvasAction).toHaveBeenCalledWith({ action: 'skip' }));
  });

  it('Show Me Around on the active canvas starts phase B there; with no canvas of ours active it says so', async () => {
    const opened = await openShowcase(root);
    const guide = fakeGuide(undefined);
    opened.provider.setOnboardingGuide(guide);
    vscode.window.tabGroups.activeTabGroup.activeTab = undefined;
    expect(opened.provider.startGuideOnActiveCanvas()).toBe(false);
    vscode.window.tabGroups.activeTabGroup.activeTab = { input: new vscode.TabInputCustom(opened.doc.uri, SUBJECT_AREA_EDITOR_VIEW_TYPE) };
    expect(opened.provider.startGuideOnActiveCanvas()).toBe(true);
    await waitForType(opened.panel, 'guideStart');
    expect(guide.startOnCanvas).toHaveBeenCalledTimes(1);
  });
});
