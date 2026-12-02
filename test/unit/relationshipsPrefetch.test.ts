/**
 * The Relationships view parses the files its build reads in the DBML parse
 * pool first (`RelationshipsTreeProvider.useParsePool` → `prefetchReadings`),
 * then builds from the caches as always:
 *
 * - with the pool, opening the view parses no relationships or table file in
 *   the host thread, and lists exactly what a build without the pool lists;
 * - without a pool, or with a worker that dies, the build parses here, as before;
 * - while the pool parses, the glass card says it is loading (and is busy).
 *
 * Counts only; the fake worker (`parseWorkerFakes.ts`) runs the real job
 * in-process, marked so its parses are not counted as the host thread's.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as DbmlParse from '@dbml/parse';

import { RelationshipsTreeProvider } from '../../src/providers/RelationshipsTreeProvider';
import { GlassSidebarProvider } from '../../src/providers/glassSidebar/GlassSidebarProvider';
import { _resetContextKeys, recordContextKey } from '../../src/providers/glassSidebar/contextKeys';
import type { Contributions } from '../../src/providers/glassSidebar/contributions';
import type { GlassHostMessage, GlassSection } from '../../src/providers/glassSidebar/protocol';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { tableHomesOf } from '../../src/services/tableHomes';
import { DbmlParsePool } from '../../src/services/dbmlParsePool';
import { FakeParseWorker, inFakeWorker } from './parseWorkerFakes';
import { asThePageSeesIt } from './helpers/glassPageState';
import { writeLargeLibrary, type LargeLibrary } from './helpers/largeLibraryFixture';

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8')) as { contributes: Contributions };

let base: string;
let lib: LargeLibrary;

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erd-rel-prefetch-')));
  // 400 entities × 15 Refs: 6,000 Refs, well past the size the pool is used for.
  lib = writeLargeLibrary(path.join(base, 'crm'), { tables: 400 });
}, 120_000);

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  FakeParseWorker.started = 0;
  FakeParseWorker.jobs = [];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetContextKeys();
});

function provider() {
  const layerService = new LayerService(lib.root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const library = new TableLibraryService(lib.root, '.erd-studio');
  subjectAreaService.setTableLibraryService(library);
  const tree = new RelationshipsTreeProvider(
    library, subjectAreaService, lib.root, '.erd-studio', undefined,
    () => tableHomesOf(library.listTableFiles()), () => layerService.getAllLayers(), (rel) => library.relationshipLocation(rel),
  );
  return { tree, library };
}

const pool = (mode: ConstructorParameters<typeof FakeParseWorker>[0] = 'ok') =>
  new DbmlParsePool({ workerPath: 'fake', size: 3, createWorker: () => new FakeParseWorker(mode) });

/** The texts parsed in the host thread while `fn` runs (not the fake worker's). */
async function hostParses<T>(fn: () => Promise<T>): Promise<{ result: T; tables: number; relationships: number }> {
  const proto = (DbmlParse as unknown as { MemoryProjectLayout: { prototype: { setSource(fp: unknown, text: string): unknown } } }).MemoryProjectLayout.prototype;
  const original = proto.setSource;
  const texts: string[] = [];
  proto.setSource = function setSource(this: unknown, fp: unknown, text: string) {
    if (!inFakeWorker.active) texts.push(text);
    return original.call(this, fp, text);
  };
  try {
    const result = await fn();
    return {
      result,
      tables: texts.filter((t) => /^\s*Table\s/m.test(t)).length,
      relationships: texts.filter((t) => t.startsWith('// ERD Studio relationships')).length,
    };
  } finally {
    proto.setSource = original;
  }
}

/** Every row's label, depth first, as the view lists them. */
async function everyRow(tree: RelationshipsTreeProvider): Promise<string[]> {
  const out: string[] = [];
  const walk = async (nodes: Awaited<ReturnType<RelationshipsTreeProvider['getChildren']>>): Promise<void> => {
    for (const node of nodes) {
      const item = tree.getTreeItem(node);
      out.push(`${typeof item.label === 'string' ? item.label : item.label?.label} ${item.description ?? ''}`);
      await walk(await tree.getChildren(node));
    }
  };
  await walk(await tree.getChildren());
  return out;
}

describe('the Relationships view with the parse pool', () => {
  it('parses no relationships or table file in the host thread, and lists what a build without the pool lists', async () => {
    const inline = provider();
    const without = await hostParses(() => everyRow(inline.tree));
    expect(without.relationships).toBe(1);
    expect(without.tables).toBe(lib.tables);
    expect(inline.tree.prefetches).toBe(0);

    const { tree } = provider();
    const parses = pool();
    tree.useParsePool(() => parses);
    const withPool = await hostParses(() => everyRow(tree));
    expect(withPool.relationships).toBe(0);
    expect(withPool.tables).toBe(0);
    expect(tree.prefetches).toBe(1);
    expect(FakeParseWorker.jobs.filter((j) => j.kind === 'relationships')).toHaveLength(1);
    expect(withPool.result).toEqual(without.result);
    expect(tree.lastOverview()!.entries).toHaveLength(lib.refs);

    // Listed again with nothing changed: nothing parsed anywhere, nothing sent to the pool.
    const jobs = FakeParseWorker.jobs.length;
    tree.refresh();
    const again = await hostParses(() => tree.getChildren());
    expect(again.relationships + again.tables).toBe(0);
    expect(FakeParseWorker.jobs.length).toBe(jobs);
    parses.dispose();
  }, 60_000);

  it('without a pool, or with a worker that dies, parses here as before and lists the same', async () => {
    const inline = provider();
    const expected = await everyRow(inline.tree);

    const none = provider();
    none.tree.useParsePool(() => null);
    const nothing = await hostParses(() => everyRow(none.tree));
    expect(nothing.relationships).toBe(1);
    expect(nothing.result).toEqual(expected);

    const dying = provider();
    const crashing = pool('crash');
    dying.tree.useParsePool(() => crashing);
    const crashed = await hostParses(() => everyRow(dying.tree));
    expect(crashed.relationships).toBe(1);
    expect(crashed.result).toEqual(expected);
    crashing.dispose();
  }, 60_000);

  it('the glass card says it is loading while the pool parses, then lists', async () => {
    _resetContextKeys();
    recordContextKey('erdStudio.hasProject', true);
    recordContextKey('erdStudio.hasLogicalModelsDir', true);
    recordContextKey('erdStudio.glassSidebar', true);
    vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    const { tree } = provider();
    let worker: FakeParseWorker | undefined;
    const held = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => (worker = new FakeParseWorker('held')) });
    tree.useParsePool(() => held);

    const glass = new GlassSidebarProvider(vscode.Uri.file('/ext') as vscode.Uri, pkg.contributes);
    let receive: (m: unknown) => void = () => {};
    const posted: GlassHostMessage[] = [];
    const record = asThePageSeesIt<GlassHostMessage>((m) => posted.push(m));
    glass.resolveWebviewView({
      visible: true, show: vi.fn(), onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }),
      webview: {
        options: {}, html: '', cspSource: 'https://webview.test',
        asWebviewUri: (u: { path: string }) => ({ toString: () => `https://webview.test${u.path}` }),
        postMessage: async (m: GlassHostMessage) => { record(m); return true; },
        onDidReceiveMessage: (fn: (m: unknown) => void) => { receive = fn; return { dispose() {} }; },
      },
    } as unknown as vscode.WebviewView);
    glass.setSource('relationships', tree, undefined, { onlyWhileShown: true });
    const card = (): GlassSection => (posted.filter((m) => m.type === 'state').at(-1) as { sections: GlassSection[] }).sections.find((s) => s.key === 'relationships')!;

    receive({ type: 'ready', folded: { relationships: false } });
    for (let i = 0; i < 50 && !worker; i++) await new Promise((r) => setTimeout(r, 10));
    expect(worker).toBeDefined();
    await new Promise((r) => setTimeout(r, 50));
    // The pool holds the parse: the card is busy and says what it is doing.
    expect(card().nodes).toEqual([]);
    expect(card().busy).toBe(true);
    expect(card().welcome[0].paragraphs[0].parts[0]).toMatchObject({ text: 'Loading relationships…' });
    expect(tree.builds).toBe(0);

    // Released one job at a time (one worker): the build runs once all are in, and the card lists.
    for (let i = 0; i < 2_000 && tree.builds === 0; i++) {
      worker!.release();
      await new Promise((r) => setTimeout(r, 1));
    }
    for (let i = 0; i < 200 && (card().nodes.length === 0 || card().busy); i++) await new Promise((r) => setTimeout(r, 10));
    expect(card().nodes.map((n) => n.label)).toEqual(['Core', 'CRM']);
    expect(card().busy).toBeFalsy();
    glass.dispose();
    held.dispose();
  }, 60_000);
});
