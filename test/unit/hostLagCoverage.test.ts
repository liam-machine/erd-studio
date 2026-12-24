/**
 * The host-lag monitor names only work that is timed (a span or `timedSync`).
 * Each piece of extension-host work below used to run untimed, so a log could
 * say "no ERD Studio work was running" while it held the host. With a clock
 * that makes everything slow, each now leaves a sighting the monitor reads
 * (`spansDuring`); with a quick clock, a canvas message leaves none, so a run
 * of quick messages never pushes the work that held the host out of the
 * monitor's memory.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { _resetMockWorkspace, createMockWebviewPanel } from '../__mocks__/vscode';
import { resetSpans, spansDuring, startSpan, TIMED_QUIET_MS } from '../../src/services/trace';
import { YmlParserService } from '../../src/services/ymlParserService';
import { CatalogService } from '../../src/services/catalogService';
import { ManifestService } from '../../src/services/manifestService';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SelectorsService } from '../../src/services/selectorsService';
import { OwnWriteTracker } from '../../src/services/ownWriteTracker';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { GlassSidebarProvider } from '../../src/providers/glassSidebar/GlassSidebarProvider';
import { _resetContextKeys, recordContextKey } from '../../src/providers/glassSidebar/contextKeys';
import type { Contributions } from '../../src/providers/glassSidebar/contributions';
import type { TemplateService } from '../../src/services/templateService';
import type { UnifiedSubjectArea } from '../../src/types/semantic';
import type { YmlData } from '../../src/types/ymlData';

const DBT_PROJECT = path.resolve(__dirname, '..', 'fixtures', 'dbt-project');
const NATIVE = path.resolve(__dirname, '..', 'fixtures', 'dbml-native');
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8')) as { contributes: Contributions };

/** Every read of the clock is `step` ms after the one before. */
function clockStepping(step: number): void {
  let t = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => (t += step));
}

/** The names of every span the monitor would see, whenever it looked. */
function sighted(): string[] {
  return spansDuring(0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).map((s) => s.name);
}

const EMPTY_YML: YmlData = { models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map() } as unknown as YmlData;

beforeEach(() => {
  resetSpans();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSpans();
});

describe('spans with quietMs', () => {
  it('forgets a span quicker than quietMs, and remembers a slower one', () => {
    let t = 0;
    const quick = startSpan({ debug() {}, info() {}, warn() {}, error() {}, trace() {} } as never, 'quick', { quietMs: 100, now: () => t });
    t += 20;
    quick.end();
    const slow = startSpan({ debug() {}, info() {}, warn() {}, error() {}, trace() {} } as never, 'slow', { quietMs: 100, now: () => t });
    t += 250;
    slow.end();
    expect(sighted()).toEqual(['slow']);
  });

  it('remembers every span when quietMs is not given (as before)', () => {
    let t = 0;
    const span = startSpan({ debug() {}, info() {}, warn() {}, error() {}, trace() {} } as never, 'plain', { now: () => t });
    t += 1;
    span.end();
    expect(sighted()).toEqual(['plain']);
  });
});

describe('the dbt project\'s files', () => {
  it('reading every schema yml file is named', async () => {
    clockStepping(400);
    await new YmlParserService().loadYmlData(DBT_PROJECT);
    expect(sighted().some((n) => n.startsWith('Read the dbt project\'s schema yml files'))).toBe(true);
  });

  it('parsing catalog.json is named', async () => {
    clockStepping(400);
    const catalog = await new CatalogService().loadCatalog(DBT_PROJECT);
    expect(catalog).toBeDefined();
    expect(sighted().some((n) => n.startsWith('Parsed ') && n.endsWith('catalog.json'))).toBe(true);
  });

  it('parsing manifest.json on the extension host is named', async () => {
    clockStepping(400);
    const manifest = await new ManifestService({ parseInProcess: true }).loadManifest(DBT_PROJECT);
    expect(manifest.models.size).toBeGreaterThan(0);
    expect(sighted().some((n) => n.includes('manifest.json in the extension host'))).toBe(true);
  });

  it('building the Physical tab is named', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-lag-physical-'));
    try {
      const service = new SubjectAreaService(new LayerService(root, '.erd-studio'));
      const unified = {
        schemaVersion: 5, domain: 'sales', layer: 'gold', description: '',
        logical: { models: [], relationships: [] },
      } as unknown as UnifiedSubjectArea;
      clockStepping(400);
      service.buildPhysicalSubjectArea(unified, EMPTY_YML);
      expect(sighted()).toContain('Built the Physical tab of the diagram sales');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('canvas messages', () => {
  let root: string;

  function buildProvider(): SemanticEditorProvider {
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
    const provider = new SemanticEditorProvider(
      context,
      subjectAreaService,
      { loadManifest: async () => ({ models: new Map() }), getManifestPath: () => path.join(root, 'target', 'manifest.json') } as never,
      { loadYmlData: async () => EMPTY_YML } as never,
      { loadTemplates: () => [] } as unknown as TemplateService,
      layerService,
      root,
      new SelectorsService(subjectAreaService, root, '.erd-studio'),
      tableLibraryService,
      new OwnWriteTracker(),
    );
    provider.setLogicalOnly(true);
    return provider;
  }

  type Boundary = (webview: unknown, listener: (m: unknown) => Promise<void>) => (m: unknown) => Promise<void>;
  const boundaryOf = (provider: SemanticEditorProvider): Boundary =>
    (provider as unknown as { withMessageErrorBoundary: Boundary }).withMessageErrorBoundary.bind(provider);

  beforeEach(() => {
    _resetMockWorkspace();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-lag-canvas-'));
    fs.cpSync(NATIVE, root, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a slow message is named by its type, also when its handler fails', async () => {
    const handle = boundaryOf(buildProvider())(createMockWebviewPanel().webview, async (m) => {
      if ((m as { type: string }).type === 'requestDbtChanges') throw new Error('boom');
    });
    clockStepping(400);
    await handle({ type: 'switchStage', payload: { stage: 'physical' } });
    await handle({ type: 'requestDbtChanges', payload: {} });
    expect(sighted()).toEqual(expect.arrayContaining(['Canvas message "switchStage"', 'Canvas message "requestDbtChanges"']));
  });

  it('a quick message leaves nothing for the monitor', async () => {
    const handle = boundaryOf(buildProvider())(createMockWebviewPanel().webview, async () => {});
    clockStepping(TIMED_QUIET_MS / 10);
    await handle({ type: 'canvasFrame', payload: {} });
    expect(sighted()).toEqual([]);
  });
});

describe('the glass side panel', () => {
  beforeEach(() => {
    _resetContextKeys();
    recordContextKey('erdStudio.hasProject', true);
    recordContextKey('erdStudio.glassSidebar', true);
    vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
  });

  afterEach(() => _resetContextKeys());

  it('building its state is named', async () => {
    let handler: ((m: unknown) => void) | undefined;
    const view = {
      visible: true,
      show: vi.fn(),
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      webview: {
        options: {},
        html: '',
        cspSource: 'https://webview.test',
        asWebviewUri: (u: { path: string }) => ({ toString: () => `https://webview.test${u.path}` }),
        postMessage: async () => true,
        onDidReceiveMessage: (fn: (m: unknown) => void) => { handler = fn; return { dispose() {} }; },
      },
    };
    const provider = new GlassSidebarProvider(vscode.Uri.file('/ext') as vscode.Uri, pkg.contributes);
    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    clockStepping(400);
    handler!({ type: 'ready' });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(sighted()).toContain('Built the side panel\'s state');
  });
});
