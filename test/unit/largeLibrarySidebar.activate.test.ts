/**
 * The sidebar on a large library, through the real activate(): work that
 * reads the whole library is done only for someone looking at its result.
 *
 * The library is the shape an imported CRM has (helpers/largeLibraryFixture:
 * 2,006 tables of mixed widths, hub tables, ONE relationships file of 30,000
 * Refs). The glass sidebar is the default UI, and its Relationships card
 * starts folded. These tests count work, not time (counts do not flake):
 *
 * - activation, the background read and the sidebar's first listing parse no
 *   relationships file, attach nothing and read no table for the
 *   Relationships view while its card is folded;
 * - unfolding it works the relationships out once, and a refold, a table
 *   change while folded, the filter or a row expanded do not again;
 * - a table change while it shows works them out once, and a burst of
 *   hundreds of changes (a checkout) once;
 * - no state the page is sent is larger than it needs to be: a few KB while
 *   the card is folded, under 1 MB the once it first lists 2,000 tables.
 *
 * Wall-clock stalls are the secondary guard, in largeLibrarySidebar.stalls.test.ts.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire, syncBuiltinESMExports } from 'module';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import { activate, _resetFirstRunGuardForTests } from '../../src/extension';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { LibraryWarmUp } from '../../src/services/libraryWarmUp';
import type { RelationshipsTreeProvider } from '../../src/providers/RelationshipsTreeProvider';
import type { GlassHostMessage, GlassSection, SerialisedNode } from '../../src/providers/glassSidebar/protocol';
import { ROW_PAGE, SHOW_MORE_CONTEXT } from '../../src/providers/glassSidebar/GlassSidebarProvider';
import { asThePageSeesIt } from './helpers/glassPageState';
import { writeLargeLibrary, type LargeLibrary } from './helpers/largeLibraryFixture';

const REPO_ROOT = path.resolve(__dirname, '../..');
const packageJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8'));
/** Taken before any test fakes the timers: a wait on the real event loop (the background read's slices yield there). */
const realSetTimeout = globalThis.setTimeout;
const realTurn = (): Promise<void> => new Promise((resolve) => { realSetTimeout(resolve, 0); });
/**
 * The module the library reads files through (`import * as fs` in a bundle-free test resolves to it once
 * `syncBuiltinESMExports` runs): its reads of the relationships file are the parses of it.
 */
const cjsFs = createRequire(__filename)('fs') as typeof fs;
const realReadFileSync = cjsFs.readFileSync;

/** The largest state sent while the Relationships card is folded. */
const FOLDED_STATE_MAX_BYTES = 64 * 1024;
/** The largest state sent at all: the one that first lists the Relationships card's 2,000 table rows. */
const STATE_MAX_BYTES = 1024 * 1024;

function makeContext(root: string): vscode.ExtensionContext {
  const globalState = new Map<string, unknown>([['erdStudio.gettingStartedShown', true]]);
  const workspaceState = new Map<string, unknown>([
    ['erdStudio.harnessInstallPrompted', true],
    ['erdStudio.diagramsNudgeShown', true],
    ['erdStudio.startSuggestion', { shown: 1, answered: true }],
  ]);
  return {
    subscriptions: [],
    extension: { packageJSON: packageJson },
    extensionUri: vscode.Uri.file(REPO_ROOT),
    globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
    globalState: { get: (k: string) => globalState.get(k), update: async (k: string, v: unknown) => { globalState.set(k, v); } },
    workspaceState: {
      get: (k: string) => workspaceState.get(k),
      update: async (k: string, v: unknown) => { workspaceState.set(k, v); },
      keys: () => [...workspaceState.keys()],
    },
    secrets: vscode.createMockSecretStorage(),
  } as unknown as vscode.ExtensionContext;
}

describe('the sidebar on a 2,000-table library with one 30,000-Ref relationships file', () => {
  let root: string;
  let lib: LargeLibrary;
  let context: vscode.ExtensionContext;
  let reads: { attach: ReturnType<typeof vi.spyOn>; tableAt: ReturnType<typeof vi.spyOn>; table: ReturnType<typeof vi.spyOn>; location: ReturnType<typeof vi.spyOn> };
  /** How many times the big relationships file was read from disk: each read is a parse (a cached reading reads nothing). */
  let relationshipsFileParses = 0;
  /** How many times a table file was read from disk (each read is a parse; a cached reading reads nothing). */
  let tableFileParses = 0;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erd-large-sidebar-')));
    lib = writeLargeLibrary(path.join(root, 'crm-project'));
    context = makeContext(root);
    vscode._resetRegisteredCommands();
    vscode._resetMockConfiguration();
    vscode._resetMockWorkspace();
    vscode._clearMockFileWatchers();
    vscode._resetMockWebviewPanels();
    vscode._setMockExtensions([]);
    _resetFirstRunGuardForTests();
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined);
    vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    // What the Relationships view reads (and the background read could): counted, never changed.
    relationshipsFileParses = 0;
    tableFileParses = 0;
    (cjsFs as { readFileSync: unknown }).readFileSync = function (this: unknown, ...args: unknown[]) {
      const read = path.resolve(String(args[0]));
      if (lib && read === lib.relationshipsFile) relationshipsFileParses++;
      else if (/[\\/]tables[\\/][^\\/]+[\\/][^\\/]+\.dbml$/.test(read)) tableFileParses++;
      return (realReadFileSync as (...a: unknown[]) => unknown).apply(this, args);
    };
    syncBuiltinESMExports();
    // No worker pool, built or not: these tests drive the timers by hand, and a worker answers on the real event loop.
    // What is counted here is the in-thread path; the pool's is relationshipsPrefetch.test.ts's.
    vi.spyOn(SemanticEditorProvider.prototype, 'dbmlParsePool').mockReturnValue(null);
    reads = {
      attach: vi.spyOn(TableLibraryService.prototype, 'libraryAttachment'),
      tableAt: vi.spyOn(TableLibraryService.prototype, 'getTableAt'),
      table: vi.spyOn(TableLibraryService.prototype, 'getTable'),
      location: vi.spyOn(TableLibraryService.prototype, 'relationshipLocation'),
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });

  afterEach(async () => {
    for (const sub of [...context.subscriptions].reverse()) {
      try { await (sub as { dispose(): unknown }).dispose(); } catch { /* best effort */ }
    }
    vscode._resetMockWebviewPanels();
    cjsFs.readFileSync = realReadFileSync;
    syncBuiltinESMExports();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Activation, the background read run to its end, and the glass page loaded with its default folds. */
  async function start(options: { warmUp?: boolean } = {}) {
    const register = vi.spyOn(vscode.window, 'registerWebviewViewProvider');
    const createTreeView = vi.spyOn(vscode.window, 'createTreeView');
    const warmUpStart = vi.spyOn(LibraryWarmUp.prototype, 'start');
    if (options.warmUp === false) warmUpStart.mockResolvedValue('cancelled');
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(lib.root), name: 'crm-project', index: 0 }];
    await activate(context);
    // The background read: its delay and quiet waits are timers, its slices yield on the real event loop.
    const warmUp = warmUpStart.mock.instances[0] as unknown as LibraryWarmUp<unknown>;
    let finished = false;
    void (warmUpStart.mock.results[0].value as Promise<unknown>).then(() => { finished = true; });
    for (let i = 0; i < 20_000 && !finished; i++) {
      await vi.advanceTimersByTimeAsync(20);
      await realTurn();
    }
    expect(finished).toBe(true);

    const provider = register.mock.calls.find((c) => c[0] === 'erdStudio.glassSidebar')![1] as vscode.WebviewViewProvider;
    let receive: (m: unknown) => void = () => {};
    const posted: GlassHostMessage[] = [];
    const sizes: number[] = [];
    const record = asThePageSeesIt<GlassHostMessage>((m) => posted.push(m));
    const view = {
      visible: true,
      show: () => {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      webview: {
        options: {}, html: '', cspSource: 'https://webview.test',
        asWebviewUri: (u: { path: string }) => ({ toString: () => `https://webview.test${u.path}` }),
        postMessage: async (m: GlassHostMessage) => {
          if (m.type === 'state') sizes.push(JSON.stringify(m).length);
          record(JSON.parse(JSON.stringify(m)) as GlassHostMessage);
          return true;
        },
        onDidReceiveMessage: (fn: (m: unknown) => void) => { receive = fn; return { dispose() {} }; },
      },
    };
    provider.resolveWebviewView(view as unknown as vscode.WebviewView, {} as vscode.WebviewViewResolveContext, {} as vscode.CancellationToken);
    const states = () => posted.filter((m): m is Extract<GlassHostMessage, { type: 'state' }> & { sections: GlassSection[] } => m.type === 'state');
    const relationshipsTree = (createTreeView.mock.calls.find((c) => c[0] === 'erdStudio.relationships')![1] as { treeDataProvider: RelationshipsTreeProvider }).treeDataProvider;
    const page = {
      send: (m: unknown) => receive(m),
      posted: () => posted,
      states,
      sizes,
      section: (key: string) => states().at(-1)!.sections.find((s) => s.key === key)!,
      /** What the page reports after drawing: the cards it shows open. */
      show: (open: string[]) => receive({ type: 'sectionsShown', open }),
    };
    // The background read is done (or never ran); from here, what is read is the sidebar's.
    tableFileParses = 0;
    // The page loads with no saved folds: Diagrams and the Table Library open, Relationships and Help folded.
    page.send({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(500);
    page.show(['diagrams', 'tables']);
    await vi.advanceTimersByTimeAsync(2_000);
    return { page, relationshipsTree, warmUp };
  }

  /** Run the timers until the Relationships card has rows (its listing is sliced over many turns). */
  async function untilRelationshipsListed(page: Awaited<ReturnType<typeof start>>['page']): Promise<void> {
    for (let i = 0; i < 5_000 && (page.section('relationships').nodes.length === 0 || page.section('relationships').busy); i++) {
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(page.section('relationships').nodes.length).toBeGreaterThan(0);
  }

  /** A table file changed on disk, as a pull or an assistant changes it, and the watchers told. */
  function changeTable(i: number): void {
    const file = lib.tableFile(i);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/\n}\n$/, `\n  added_${Date.now() % 100_000} INT\n}\n`));
    const later = new Date(Date.now() + 10_000 + i);
    fs.utimesSync(file, later, later);
    for (const watcher of vscode._mockFileWatchers) watcher._simulateChange(vscode.Uri.file(file));
  }

  const relationshipsWork = () => ({
    relationshipsFile: relationshipsFileParses,
    attach: reads.attach.mock.calls.length,
    tables: reads.tableAt.mock.calls.length + reads.table.mock.calls.length,
  });

  it('with the Relationships card folded, activation and the background read parse no relationships file and read nothing for the view', { timeout: 120_000 }, async () => {
    const { page, relationshipsTree, warmUp } = await start();
    expect(lib.refs).toBeGreaterThanOrEqual(30_000);
    expect(relationshipsWork()).toEqual({ relationshipsFile: 0, attach: 0, tables: 0 });
    expect(relationshipsTree.builds).toBe(0);
    // The background read left the 30,000-Ref file (and the attach that would parse it) to the first read that needs it.
    expect(warmUp.relationshipsFilesLeft).toEqual([lib.relationshipsFile]);
    expect(warmUp.filesRead).toBe(lib.tables);
    // The folded card says "Loading…" (never "No relationships yet") until it is opened and listed.
    const folded = page.section('relationships');
    expect(folded.nodes).toEqual([]);
    expect(folded.welcome).toHaveLength(1);
    expect(folded.welcome[0].paragraphs[0].parts[0]).toMatchObject({ kind: 'text', text: 'Loading relationships…' });
    // The Table Library's thousands of tables wait under their folded layer rows: a few KB a state.
    expect(page.section('tables').nodes.length).toBeLessThan(20);
    expect(Math.max(...page.sizes)).toBeLessThan(FOLDED_STATE_MAX_BYTES);
  });

  it('opening the card works the relationships out once; folding, a change while folded, the filter and an expand never again', { timeout: 120_000 }, async () => {
    const { page, relationshipsTree } = await start();
    const posted = page.posted;
    page.show(['diagrams', 'tables', 'relationships']);
    await untilRelationshipsListed(page);
    expect(relationshipsTree.builds).toBe(1);
    // One parse of the one relationships file.
    expect(relationshipsWork().relationshipsFile).toBe(1);
    const layers = page.section('relationships').nodes.map((n) => n.label);
    expect(layers).toEqual(['Core', 'CRM']);
    expect(page.section('relationships').count).toBe(`${lib.refs} relationships · by table`);
    // The first listing of 2,000 table rows is the largest state, and the only one that carries them.
    expect(Math.max(...page.sizes)).toBeLessThan(STATE_MAX_BYTES);
    const sentBefore = page.sizes.length;
    // No row's tooltip was built to list them (a relationship's looks up where it is written)...
    expect(reads.location.mock.calls.length).toBe(0);
    const listedRows: SerialisedNode[] = [];
    const walkRows = (nodes: readonly SerialisedNode[]) => { for (const n of nodes) { listedRows.push(n); if (n.children) walkRows(n.children); } };
    walkRows(page.section('relationships').nodes);
    const relationshipRow = listedRows.find((n) => n.contextValue === 'relationship')!;
    expect(relationshipRow.lazyTooltip).toBe(true);
    expect(relationshipRow.tooltip).toBeUndefined();
    // ...only the one the pointer rests on, when the page asks.
    page.send({ type: 'tooltip', section: 'relationships', id: relationshipRow.id });
    await vi.advanceTimersByTimeAsync(100);
    expect(reads.location.mock.calls.length).toBe(1);
    const answer = posted().filter((m) => m.type === 'tooltip').at(-1) as Extract<GlassHostMessage, { type: 'tooltip' }>;
    expect(answer).toMatchObject({ section: 'relationships', id: relationshipRow.id });
    expect(answer.tooltip).toMatch(/^entity_\d{4}\.ref_\d+ → (core\.)?\w+\.id\n/);
    expect(answer.tooltip).toMatch(/Stored in \S*crm\/relationships\/crm\.dbml \(line \d+\)/);

    // A table row expanded: its relationships listed from the overview already worked out.
    const crm = page.section('relationships').nodes.find((n) => n.label === 'CRM')!;
    // The first few table rows are listed ahead of an expand; the rest wait for one.
    const row = crm.children!.filter((n) => n.contextValue !== SHOW_MORE_CONTEXT).at(-1)!;
    expect(row.childrenLoaded).toBe(false);
    page.send({ type: 'expand', section: 'relationships', id: row.id });
    await vi.advanceTimersByTimeAsync(2_000);
    const expanded = page.section('relationships').nodes.find((n) => n.label === 'CRM')!.children!.find((n) => n.id === row.id)!;
    expect(expanded.childrenLoaded).toBe(true);
    expect(expanded.children!.length).toBeGreaterThan(0);
    expect(relationshipsTree.builds).toBe(1);
    // The filter (the search field's): matched from the same overview.
    page.send({ type: 'search', text: 'entity_0007', seq: 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    page.send({ type: 'search', text: '', seq: 2 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(relationshipsTree.builds).toBe(1);
    // States after the first listing never carry the 2,000 rows again unless they changed.
    expect(Math.max(...page.sizes.slice(sentBefore))).toBeLessThan(STATE_MAX_BYTES);

    // Folded again, then a table changes: nothing is worked out for a card nobody sees.
    page.show(['diagrams', 'tables']);
    await vi.advanceTimersByTimeAsync(500);
    const before = relationshipsWork();
    changeTable(3);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(relationshipsTree.builds).toBe(1);
    expect(relationshipsWork()).toEqual(before);

    // Opened again: worked out once, with the change.
    page.show(['diagrams', 'tables', 'relationships']);
    await vi.advanceTimersByTimeAsync(20);
    await untilRelationshipsListed(page);
    expect(relationshipsTree.builds).toBe(2);
    // The relationships file did not change: it is not parsed again.
    expect(relationshipsWork().relationshipsFile).toBe(1);
  });

  it('while the card shows, one table change works the relationships out once, and a burst of 300 changes once', { timeout: 180_000 }, async () => {
    const { page, relationshipsTree } = await start();
    page.show(['diagrams', 'tables', 'relationships']);
    await untilRelationshipsListed(page);
    expect(relationshipsTree.builds).toBe(1);

    changeTable(5);
    for (let i = 0; i < 5_000 && relationshipsTree.builds < 2; i++) await vi.advanceTimersByTimeAsync(20);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(relationshipsTree.builds).toBe(2);

    // A checkout: 300 table files change at once. The watcher holds a bulk change until the files have been
    // quiet for its debounce by the clock (not a timer): let that much real time pass, then run the timers.
    for (let i = 100; i < 400; i++) changeTable(i);
    await new Promise((resolve) => { realSetTimeout(resolve, 400); });
    for (let i = 0; i < 5_000 && relationshipsTree.builds < 3; i++) await vi.advanceTimersByTimeAsync(20);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(relationshipsTree.builds).toBe(3);
    // Still the one parse of the relationships file: only the changed tables were read again.
    expect(relationshipsWork().relationshipsFile).toBe(1);
  });

  it('draws a page of rows at a time: a 2,000-table layer lists 500 and a Show more row, and only the rows drawn are read', { timeout: 120_000 }, async () => {
    // The background read never runs here, so the table files are still unread when the page asks.
    const { page } = await start({ warmUp: false });
    const rows = (key: string): SerialisedNode[] => {
      const out: SerialisedNode[] = [];
      const walk = (nodes: readonly SerialisedNode[]) => { for (const n of nodes) { out.push(n); if (n.children) walk(n.children); } };
      walk(page.section(key).nodes);
      return out;
    };
    // At first: the layer rows, and the six hubs listed ahead of an expand. Only those six rows' files are read.
    const tables = page.section('tables').nodes;
    expect(tables.map((n) => n.label)).toEqual(['Core', 'CRM']);
    const crm = tables.find((n) => n.label === 'CRM')!;
    expect(crm.childrenLoaded).toBe(false);
    for (let i = 0; i < 200; i++) await vi.advanceTimersByTimeAsync(20);
    expect(tableFileParses).toBeLessThanOrEqual(6);

    // Opened: the first 500 tables and Show more; those rows' files read in the background, none of the rest.
    page.send({ type: 'expand', section: 'tables', id: crm.id });
    for (let i = 0; i < 400; i++) await vi.advanceTimersByTimeAsync(20);
    const listed = page.section('tables').nodes.find((n) => n.label === 'CRM')!.children!;
    expect(listed).toHaveLength(ROW_PAGE + 1);
    const more = listed.at(-1)!;
    expect(more).toMatchObject({ contextValue: SHOW_MORE_CONTEXT, label: 'Show 500 more', description: '1,500 not shown', hasCommand: true });
    // (a row the listing draws again after a refresh may be asked twice; the other 1,500 never are)
    expect(tableFileParses).toBeLessThan(ROW_PAGE + 50);
    expect(rows('tables').length).toBeLessThan(ROW_PAGE + 20);
    expect(Math.max(...page.sizes)).toBeLessThan(STATE_MAX_BYTES);

    // Show more: the next 500.
    page.send({ type: 'activate', section: 'tables', id: more.id });
    for (let i = 0; i < 400; i++) await vi.advanceTimersByTimeAsync(20);
    const twoPages = page.section('tables').nodes.find((n) => n.label === 'CRM')!.children!;
    expect(twoPages).toHaveLength(2 * ROW_PAGE + 1);
    expect(twoPages.at(-1)).toMatchObject({ contextValue: SHOW_MORE_CONTEXT, description: '1,000 not shown' });
    expect(tableFileParses).toBeLessThan(2 * ROW_PAGE + 50);

    // Select All (Cmd/Ctrl+A) means all 2,000: the page asks for the rest (showAll), and they are listed whole.
    page.send({ type: 'showAll', section: 'tables', ids: [twoPages.at(-1)!.id] });
    for (let i = 0; i < 400 && !page.posted().some((m) => m.type === 'shownAll'); i++) await vi.advanceTimersByTimeAsync(20);
    const whole = page.section('tables').nodes.find((n) => n.label === 'CRM')!.children!;
    expect(whole).toHaveLength(2_000);
    expect(whole.some((n) => n.contextValue === SHOW_MORE_CONTEXT)).toBe(false);
    expect(page.posted().filter((m) => m.type === 'shownAll')).toEqual([{ type: 'shownAll', section: 'tables' }]);

    // The Relationships card, opened: its CRM layer shows 500 of its 2,000 table rows, and Show more.
    page.show(['diagrams', 'tables', 'relationships']);
    await untilRelationshipsListed(page);
    const relCrm = page.section('relationships').nodes.find((n) => n.label === 'CRM')!;
    expect(relCrm.children).toHaveLength(ROW_PAGE + 1);
    expect(relCrm.children!.at(-1)!.contextValue).toBe(SHOW_MORE_CONTEXT);
    expect(rows('relationships').length).toBeLessThan(2 * ROW_PAGE);
  });
});
