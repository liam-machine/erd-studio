/**
 * #487 and #482: a comparison or a table-file command that fails says whose
 * problem it is, with buttons, never the raw exception, and records the keys
 * the telemetry readout expects. The rest pin what else could go wrong in
 * the same states.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fail = vi.hoisted(() => ({ diff: undefined as Error | undefined, planner: undefined as Error | undefined }));

vi.mock('../../src/services/stageDiff', async (original) => {
  const actual = await original<typeof import('../../src/services/stageDiff')>();
  return { ...actual, computeSubjectAreaDiff: (...a: Parameters<typeof actual.computeSubjectAreaDiff>) => {
    // A fresh error each time: one error object is only ever counted once.
    if (fail.diff) throw new TypeError(fail.diff.message);
    return actual.computeSubjectAreaDiff(...a);
  } };
});
vi.mock('../../src/commands/dbmlLifecycle', async (original) => {
  const actual = await original<typeof import('../../src/commands/dbmlLifecycle')>();
  return {
    ...actual,
    planDbmlTableMoves: (...a: Parameters<typeof actual.planDbmlTableMoves>) => {
      if (fail.planner) throw fail.planner;
      return actual.planDbmlTableMoves(...a);
    },
    planDbmlDuplicateRename: (...a: Parameters<typeof actual.planDbmlDuplicateRename>) => {
      if (fail.planner) throw fail.planner;
      return actual.planDbmlDuplicateRename(...a);
    },
  };
});

import { createMockTextDocument, createMockWebviewPanel } from '../__mocks__/vscode';
import { activate, _resetFirstRunGuardForTests } from '../../src/extension';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SelectorsService } from '../../src/services/selectorsService';
import { OwnWriteTracker } from '../../src/services/ownWriteTracker';
import { YmlParserService } from '../../src/services/ymlParserService';
import { telemetry } from '../../src/services/telemetryService';
import { pressDeleteFiles, removalToast } from './helpers/removalToast';
import { SHOWCASE, compare, copyFixture } from './syncPlanApply.harness';

const REPO_ROOT = path.resolve(__dirname, '../..');
const NATIVE = path.join(REPO_ROOT, 'test', 'fixtures', 'dbml-native');
const RAW = "Cannot read properties of undefined (reading 'uri')";
const OURS = /problem in ERD Studio/;

type Posted = { type: string; payload?: any };
let errorKey: ReturnType<typeof vi.spyOn>;
let featureKey: ReturnType<typeof vi.spyOn>;
let toastSpy: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
let root: string;

const keys = () => ({ errors: errorKey.mock.calls.map((c) => String(c[0])), features: featureKey.mock.calls.map((c) => String(c[0])) });
/** The error toasts shown so far: the words, and the buttons (a modal's options object left out). */
const toasts = () => toastSpy.mock.calls.map((c) => ({ message: String(c[0]), buttons: (c as unknown[]).slice(1).filter((b): b is string => typeof b === 'string') }));
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

beforeEach(() => {
  fail.diff = undefined;
  fail.planner = undefined;
  vscode._resetMockWorkspace();
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  errorKey = vi.spyOn(telemetry, 'error');
  featureKey = vi.spyOn(telemetry, 'feature');
  toastSpy = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue(undefined as never);
  info = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined as never);
  warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined as never);
});

// ---------------------------------------------------------------------------
// #487
// ---------------------------------------------------------------------------

describe('#487: Compare with dbt that fails', () => {
  beforeEach(() => { root = copyFixture('dbml', fs.realpathSync(os.tmpdir())); });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const showcase = () => path.join(root, '.erd-studio', ...SHOWCASE.dbml.split('/'));
  const breakDiagram = () => fs.writeFileSync(showcase(), 'Project { {{\n');
  const TOGGLE = { type: 'toggleDiscrepancy', payload: { enabled: true, compareAgainst: 'physical' } };

  async function opened() {
    const { provider, panel } = await compare(root, SHOWCASE.dbml);
    const posted = () => panel._postedMessages as Posted[];
    const clear = () => { posted().length = 0; errorKey.mockClear(); featureKey.mockClear(); };
    clear();
    return {
      provider, panel, clear,
      send: (m: Posted) => panel._simulateMessage(m),
      errors: () => posted().filter((m) => m.type === 'error').map((m) => m.payload),
      reports: () => posted().filter((m) => m.type === 'discrepancyReport'),
    };
  }

  function expectTheirs(errors: any[]) {
    const told = errors.filter((e) => /compar/i.test(e.message));
    expect(told, 'a message about the comparison').toHaveLength(1);
    expect(told[0].message).toMatch(/showcase\.dbml.*line 2\b/);
    expect(told[0].openFile, 'Open File').toMatchObject({ file: expect.stringMatching(/showcase\.dbml$/), line: 2 });
    expect(told[0].feedback, 'no Send Feedback for a file of theirs').toBeUndefined();
    expect(told[0].message).toMatch(/^Can't compare with dbt: showcase\.dbml has a mistake on line 2, column \d+\. Fix it, then compare again\.$/);
  }
  function expectOurs(errors: any[]) {
    expect(errors, 'one message').toHaveLength(1);
    expect(errors[0].message).toMatch(OURS);
    expect(errors[0].message).not.toContain(RAW);
    expect(errors[0].feedback, 'Send Feedback').toBeTruthy();
    expect(errors[0]).toMatchObject({
      kind: 'compare',
      message: "Comparing with dbt hit a problem in ERD Studio while working out the differences, so there is nothing to show. This isn't something you did. Please send us a report.",
    });
  }

  it('the diagram file has a mistake: names file and line, with Open File', async () => {
    const c = await opened();
    breakDiagram();
    await c.send(TOGGLE);
    expect(keys().features).toContain('handlerFileProblem');
    expect(keys().errors).not.toContain('handlerFailedCompare');
    expect(c.reports().at(-1)).toEqual({ type: 'discrepancyReport', payload: null, failed: true });
    expectTheirs(c.errors());
  });

  it('ERD Studio throws while comparing: says it is ours, with Send Feedback', async () => {
    const c = await opened();
    fail.diff = new TypeError(RAW);
    await c.send(TOGGLE);
    expect(keys().errors).toContain('handlerFailedCompare');
    expect(keys().features).not.toContain('handlerFileProblem');
    expect(c.reports().at(-1)).toEqual({ type: 'discrepancyReport', payload: null, failed: true });
    expectOurs(c.errors());
  });

  it('fails on a redraw with the panel open: the same message', async () => {
    const c = await opened();
    fail.diff = new TypeError(RAW);
    await c.provider.refreshAllOpenSubjectAreas();
    expect(keys().errors).toContain('handlerFailedCompare');
    expectOurs(c.errors());
  });

  it('a file that breaks before a redraw: what the comparison says names the file, with Open File', async () => {
    const c = await opened();
    breakDiagram();
    await c.provider.refreshAllOpenSubjectAreas();
    expect(c.errors().some((e) => e.openFile || e.kind === 'domain-file'), 'something is said').toBe(true);
    expectTheirs(c.errors());
  });

  it('stopping a comparison shows no message', async () => {
    const c = await opened();
    await c.send({ type: 'toggleDiscrepancy', payload: { enabled: false } });
    expect(c.errors()).toEqual([]);
    expect(c.reports()).toEqual([{ type: 'discrepancyReport', payload: null }]);
  });

  it.each([
    ['deleted', () => fs.rmSync(showcase()), /was deleted or renamed/],
    ['in a merge conflict', () => fs.writeFileSync(showcase(), `<<<<<<< a\n${fs.readFileSync(showcase(), 'utf-8')}=======\n>>>>>>> b\n`), /there is a problem with showcase\.dbml: it has unresolved git merge conflicts/],
  ] as const)('a diagram file that is %s is said in its own words, with no absolute path', async (_what, spoil, words) => {
    const c = await opened();
    spoil();
    await c.send(TOGGLE);
    expect(c.errors()).toEqual([expect.objectContaining({ message: expect.stringMatching(words) })]);
    expect(c.errors()[0].message).not.toContain(root);
    expect(c.errors()[0].message).not.toMatch(/undefined/);
    expect(keys().errors).not.toContain('handlerFailedCompare');
  });

  it('on a redraw whose diagram file is gone, the "deleted" screen is the last word', async () => {
    const c = await opened();
    fs.rmSync(showcase());
    await c.provider.refreshAllOpenSubjectAreas();
    expect(c.errors().at(-1)).toMatchObject({ kind: 'domain-missing' });
    expect(c.reports().at(-1)).toMatchObject({ failed: true });
  });

  it('a page that opens on a broken file keeps its full error screen', async () => {
    const c = await opened();
    breakDiagram();
    await c.send({ type: 'ready' } as Posted);
    expect(c.errors().at(-1)).toMatchObject({ kind: 'domain-file', fileProblem: 'syntax' });
    expect(c.reports().at(-1)).toMatchObject({ failed: true });
  });

  it('a file caught mid-write is read again, and compared', async () => {
    const c = await opened();
    const text = fs.readFileSync(showcase(), 'utf-8');
    breakDiagram();
    setTimeout(() => fs.writeFileSync(showcase(), text), 60);
    await c.send(TOGGLE);
    expect(c.errors()).toEqual([]);
    expect(c.reports().at(-1)!.payload).toBeTruthy();
  });

  it('a late failure of an old request does not close the newer comparison', async () => {
    const c = await opened();
    let reject!: (e: Error) => void;
    const spy = vi.spyOn(YmlParserService.prototype, 'loadYmlData')
      .mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
    const old = c.send(TOGGLE);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    await c.send(TOGGLE);
    expect(c.reports().at(-1)!.payload).toBeTruthy();
    reject(new TypeError(RAW));
    await old;
    expect(c.reports().at(-1)!.payload, 'the last word is the newer report').toBeTruthy();
  });

  it('after a failure the host forgets the comparison, so later redraws neither fail again nor reopen it', async () => {
    const c = await opened();
    fail.diff = new TypeError(RAW);
    await c.send(TOGGLE);
    c.clear();
    await c.provider.refreshAllOpenSubjectAreas();
    await c.provider.refreshAllOpenSubjectAreas();
    fail.diff = undefined;
    await c.provider.refreshAllOpenSubjectAreas();
    expect({ failures: keys().errors.filter((k) => k === 'handlerFailedCompare').length, reopened: c.reports().filter((r) => r.payload).length })
      .toEqual({ failures: 0, reopened: 0 });
  });
});

// ---------------------------------------------------------------------------
// #482, the canvas
// ---------------------------------------------------------------------------

describe('#482: Delete File Too… that fails', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'erd-482-'));
    fs.cpSync(NATIVE, root, { recursive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const at = (...p: string[]) => path.join(root, '.erd-studio', ...p);
  const customers = () => at('gold', 'relationships', 'customers.dbml');

  function buildProvider(): SemanticEditorProvider {
    const layerService = new LayerService(root, '.erd-studio');
    const subjectAreas = new SubjectAreaService(layerService);
    const library = new TableLibraryService(root, '.erd-studio');
    subjectAreas.setTableLibraryService(library);
    const context = {
      extensionUri: vscode.Uri.file(path.join(root, 'no-extension')), globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
      extension: { packageJSON: { version: '0.0.0-test' } }, globalState: { get: () => true, update: async () => {} }, subscriptions: [],
    };
    const yml = () => ({ models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map(), disabledModels: new Set() });
    return new SemanticEditorProvider(context as never, subjectAreas, { loadManifest: async () => yml() } as never, { loadYmlData: async () => yml() } as never,
      { loadTemplates: () => [] } as never, layerService, root, new SelectorsService(subjectAreas, root, '.erd-studio'), library, new OwnWriteTracker());
  }

  /** Open a diagram, take `table` off it, and answer Delete Table File. */
  async function removed(table = 'dim_customer', diagram = at('gold', 'diagrams', 'sales.dbml')) {
    const doc = createMockTextDocument(diagram, fs.readFileSync(diagram, 'utf-8'), { persist: true });
    const provider = buildProvider();
    const panel = createMockWebviewPanel();
    await provider.resolveCustomTextEditor(doc as never, panel as never, {} as never);
    await panel._simulateMessage({ type: 'ready' });
    await panel._simulateMessage({ type: 'removeModels', payload: { modelNames: [table] } });
    expect(removalToast(panel)?.files).toBe(1);
    warn.mockImplementation((async (...args: unknown[]) => args.slice(2).find((b) => /^Delete/.test(String(b)))) as never);
    errorKey.mockClear(); featureKey.mockClear(); toastSpy.mockClear();
    return { provider, panel };
  }

  it('ERD Studio throws: ours, Send Feedback, handlerFailedModelRemove', async () => {
    const { panel } = await removed();
    vi.spyOn(vscode.workspace, 'applyEdit').mockRejectedValue(new TypeError(RAW));
    await pressDeleteFiles(panel);
    expect.soft(keys().errors).toEqual(expect.arrayContaining(['handlerFailed', 'handlerFailedModelRemove']));
    expect(toasts()).toEqual([{ message: expect.stringMatching(OURS), buttons: expect.arrayContaining(['Send Feedback']) }]);
    expect(toasts()).toEqual([{
      message: "Deleting the table file hit a problem in ERD Studio while making the change, so no table file was deleted. This isn't something you did. Please send us a report.",
      buttons: ['Send Feedback'],
    }]);
    expect(keys().errors.filter((k) => k === 'handlerFailed')).toHaveLength(1);
    expect(keys().errors).not.toContain('commandFailedOurs');
  });

  it('a relationships file has a mistake: names it, with Open File and Try Again, no failure counted', async () => {
    const { panel } = await removed();
    fs.appendFileSync(customers(), 'Ref: gold.dim_customer.(a, b > gold.dim_region.region_code\n');
    await pressDeleteFiles(panel);
    expect.soft(keys().errors).toEqual([]);
    expect(toasts()).toEqual([{ message: expect.stringMatching(/^dim_customer's file wasn't deleted: gold\/relationships\/customers\.dbml has a mistake on line \d+, and it may name dim_customer\. Fix it, then try again\.$/), buttons: ['Open File', 'Try Again'] }]);
  });

  it('a file it must change has unsaved changes: names it, with Show File and Try Again, no failure counted', async () => {
    const { panel } = await removed();
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(customers()));
    (doc as unknown as { _setText(t: string): void })._setText(`${doc.getText()}// typing\n`);
    (doc as unknown as { isDirty: boolean }).isDirty = true;
    await pressDeleteFiles(panel);
    expect.soft(keys().errors).toEqual([]);
    expect(toasts()).toEqual([{ message: "dim_customer's file wasn't deleted: .erd-studio/gold/relationships/customers.dbml has unsaved changes. Save or revert it, then try again.", buttons: ['Show File', 'Try Again'] }]);
  });

  it('Try Again deletes the file once the mistake is fixed, and does nothing once the file has gone', async () => {
    const { panel } = await removed();
    const file = at('gold', 'tables', 'gold', 'dim_customer.dbml');
    const good = fs.readFileSync(customers(), 'utf-8');
    fs.appendFileSync(customers(), 'Ref: gold.dim_customer.(a, b > gold.dim_region.region_code\n');
    let press!: (button: string) => void;
    toastSpy.mockImplementationOnce((() => new Promise((resolve) => { press = resolve; })) as never);
    await pressDeleteFiles(panel);
    fs.writeFileSync(customers(), good);
    press('Try Again');
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(false));
    expect(toasts()).toHaveLength(1);
  });

  it('a throw after the delete was made does not say the file could not be deleted', async () => {
    const { provider, panel } = await removed();
    vi.spyOn(provider as unknown as { primeWrittenRelationships(): Promise<void> }, 'primeWrittenRelationships').mockRejectedValue(new TypeError(RAW));
    await pressDeleteFiles(panel);
    expect(fs.existsSync(at('gold', 'tables', 'gold', 'dim_customer.dbml')), 'the file did go').toBe(false);
    expect(toasts()).toEqual([{
      message: "Deleting the table file hit a problem in ERD Studio while finishing the change, so the file was deleted, but the diagrams and relationships that used it may not be up to date. This isn't something you did. Please send us a report.",
      buttons: ['Send Feedback'],
    }]);
  });

  it('an edit that landed and then threw is not called "nothing deleted"', async () => {
    const { panel } = await removed();
    const real = vscode.workspace.applyEdit;
    vi.spyOn(vscode.workspace, 'applyEdit').mockImplementationOnce(async (edit) => { await real(edit); throw new TypeError(RAW); });
    await pressDeleteFiles(panel);
    const gone = !fs.existsSync(at('gold', 'tables', 'gold', 'dim_customer.dbml'));
    // Either every file is put back, or the words do not deny the delete.
    expect(gone && /could not delete|no table file was deleted|nothing was changed/i.test(toasts()[0].message), toasts()[0].message).toBe(false);
  });

  it('a YAML table\'s delete that throws names the action, not "That action"', async () => {
    fs.rmSync(root, { recursive: true, force: true });
    root = copyFixture('yaml', fs.realpathSync(os.tmpdir()));
    const { panel } = await removed('dim_customer', at('silver', 'showcase.json'));
    (panel._postedMessages as Posted[]).splice(0, Infinity, ...(panel._postedMessages as Posted[]).filter((m) => m.type === 'itemsRemoved'));
    vi.spyOn(vscode.workspace, 'applyEdit').mockRejectedValue(new TypeError(RAW));
    await pressDeleteFiles(panel);
    expect.soft(keys().errors).toEqual(expect.arrayContaining(['handlerFailed', 'handlerFailedModelRemove']));
    const said = [...toasts().map((t) => t.message), ...(panel._postedMessages as Posted[]).filter((m) => m.type === 'error').map((m) => m.payload.message)];
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(OURS);
    expect(said[0]).toMatch(/delet/i);
  });
});

// ---------------------------------------------------------------------------
// #482, the Table Library and its neighbours
// ---------------------------------------------------------------------------

describe('#482: the Table Library commands that fail', () => {
  let ws: string;
  let context: any;
  const erd = (...p: string[]) => path.join(ws, '.erd-studio', ...p);

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'erd-482-lib-'));
    ws = path.join(root, 'project');
    fs.cpSync(NATIVE, ws, { recursive: true });
    const memento = (seed: Array<[string, unknown]>) => { const m = new Map(seed); return { get: (k: string) => m.get(k), update: async (k: string, v: unknown) => { m.set(k, v); } }; };
    context = {
      subscriptions: [], extension: { packageJSON: JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8')) },
      extensionUri: vscode.Uri.file(REPO_ROOT), globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
      globalState: memento([['erdStudio.gettingStartedShown', true]]),
      workspaceState: memento([['erdStudio.harnessInstallPrompted', true], ['erdStudio.diagramsNudgeShown', true]]),
      secrets: vscode.createMockSecretStorage(),
    };
    vscode._resetRegisteredCommands();
    vscode._resetMockConfiguration();
    vscode._clearMockFileWatchers();
    vscode._resetMockWebviewPanels();
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(ws), name: 'project', index: 0 }];
    vscode.window.tabGroups.all = [];
    _resetFirstRunGuardForTests();
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    vi.useFakeTimers();
  });
  afterEach(async () => {
    for (const sub of [...context.subscriptions].reverse()) { try { await sub.dispose(); } catch { /* best effort */ } }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function run(command: string, ...args: unknown[]) {
    errorKey.mockClear(); featureKey.mockClear(); toastSpy.mockClear();
    await vscode.commands.executeCommand(command, ...args);
    await settle();
  }
  const row = (name: string, ...file: string[]) => ({ type: 'model', name, filePath: erd(...file) });
  const customer = () => row('dim_customer', 'gold', 'tables', 'gold', 'dim_customer.dbml');
  const deleting = async () => { await activate(context); warn.mockResolvedValue('Delete' as never); };
  function expectOurs(button = 'Send Feedback') {
    expect.soft(keys().errors, 'commandFailedOurs').toContain('commandFailedOurs');
    expect(toasts()).toEqual([{ message: expect.stringMatching(OURS), buttons: expect.arrayContaining([button]) }]);
    expect(toasts()[0].message).not.toContain(RAW);
  }

  it('Delete Table, a throw: ours, with Send Feedback', async () => {
    await deleting();
    vi.spyOn(vscode.workspace, 'applyEdit').mockRejectedValue(new TypeError(RAW));
    await run('erdStudio.deleteLogicalModel', customer());
    expectOurs();
  });

  it('Delete Table, a relationships file with a mistake: Open File and Try Again', async () => {
    await deleting();
    fs.appendFileSync(erd('gold', 'relationships', 'customers.dbml'), 'Ref: gold.dim_customer.(a, b > gold.dim_region.region_code\n');
    await run('erdStudio.deleteLogicalModel', customer());
    expect.soft(keys().errors).not.toContain('commandFailedOurs');
    expect(toasts()).toEqual([{ message: expect.stringMatching(/^dim_customer's file wasn't deleted: gold\/relationships\/customers\.dbml has a mistake on line \d+, and it may name dim_customer\. Fix it, then try again\.$/), buttons: ['Open File', 'Try Again'] }]);
  });

  it('Delete Table, VS Code did not apply the edit: the canvas\'s words, with Try Again', async () => {
    await deleting();
    vscode._mockWorkspaceState.applyEditPrefixes.push(0);
    await run('erdStudio.deleteLogicalModel', customer());
    expect.soft(keys().errors).not.toContain('commandFailedOurs');
    expect(toasts()).toEqual([{ message: expect.stringMatching(/couldn't delete .*dim_customer\.dbml, so no table file was deleted/), buttons: expect.arrayContaining(['Try Again']) }]);
  });

  /** Three YAML tables; dim_b's file cannot be deleted. */
  async function threeYaml() {
    fs.mkdirSync(erd('logical-models'), { recursive: true });
    const names = ['dim_a', 'dim_b', 'dim_c'];
    for (const n of names) fs.writeFileSync(erd('logical-models', `${n}.yml`), `name: ${n}\ncolumns: []\n`);
    await deleting();
    const real = TableLibraryService.prototype.deleteTable;
    vi.spyOn(TableLibraryService.prototype, 'deleteTable').mockImplementation(function (this: TableLibraryService, t) {
      if (t === 'dim_b') throw Object.assign(new Error(`EACCES: permission denied, unlink '${erd('logical-models', 'dim_b.yml')}'`), { code: 'EACCES' });
      real.call(this, t);
    });
    return names.map((n) => row(n, 'logical-models', `${n}.yml`));
  }

  it('Delete Table on three YAML tables, one refused: 2 of 3, which one, Try Again', async () => {
    const rows = await threeYaml();
    await run('erdStudio.deleteLogicalModel', rows[0], rows);
    expect.soft(rows.map((r) => fs.existsSync(r.filePath)), 'the others are deleted').toEqual([false, true, false]);
    expect.soft(keys().errors).not.toContain('commandFailedOurs');
    expect(toasts()).toEqual([{ message: "Deleted 2 of 3 table files. ERD Studio couldn't delete logical-models/dim_b.yml: another program may have it open, or the folder may be read-only.", buttons: ['Try Again'] }]);
    expect(toasts()[0].message).not.toMatch(/EACCES|unlink/);
  });

  it('Try Again pressed after the file has gone never deletes another file of that name', async () => {
    const rows = await threeYaml();
    fs.mkdirSync(erd('logical-models', 'silver'), { recursive: true });
    const namesake = erd('logical-models', 'silver', 'dim_b.yml');
    fs.writeFileSync(namesake, 'name: dim_b\ncolumns: []\n');
    let press!: (button: string) => void;
    toastSpy.mockImplementationOnce((() => new Promise((resolve) => { press = resolve; })) as never);
    await vscode.commands.executeCommand('erdStudio.deleteLogicalModel', rows[1]);
    await settle();
    expect(toasts().at(-1)).toEqual({ message: expect.stringMatching(/^ERD Studio couldn't delete logical-models\/dim_b\.yml, so no table file was deleted\./), buttons: ['Try Again'] });
    fs.rmSync(rows[1].filePath);
    const deletes = vi.mocked(TableLibraryService.prototype.deleteTable).mock.calls.length;
    press('Try Again');
    await settle();
    expect(vi.mocked(TableLibraryService.prototype.deleteTable).mock.calls).toHaveLength(deletes);
    expect(fs.existsSync(namesake)).toBe(true);
  });

  it('DBML and YAML tables together, the YAML one refused: says the DBML one went', async () => {
    const rows = await threeYaml();
    const region = row('dim_region', 'gold', 'tables', 'gold', 'dim_region.dbml');
    await run('erdStudio.deleteLogicalModel', region, [region, rows[1]]);
    expect(fs.existsSync(region.filePath), 'the DBML table went').toBe(false);
    expect(toasts()[0].message).toMatch(/1 of 2/);
  });

  /** dim_rate sits in gold and only the silver diagram shows it, so Organise moves it. */
  function seedRate() {
    fs.writeFileSync(erd('gold', 'tables', 'gold', 'dim_rate.dbml'), 'Table gold.dim_rate {\n  rate_key INT [pk]\n}\n');
    const staging = erd('silver', 'diagrams', 'staging.dbml');
    fs.writeFileSync(staging, `use { table gold.dim_rate } from '../../gold/tables/gold/dim_rate.dbml'\n${fs.readFileSync(staging, 'utf-8')}`);
  }
  function seedDuplicate() {
    fs.mkdirSync(erd('silver', 'tables', 'gold'), { recursive: true });
    fs.writeFileSync(erd('silver', 'tables', 'gold', 'dim_customer.dbml'), 'Table gold.dim_customer {\n  customer_key INT [pk]\n}\n');
    vi.spyOn(vscode.window, 'showInputBox').mockImplementation((async (o: { value?: string }) => o.value) as never);
    info.mockImplementation((async (...a: unknown[]) => (a.includes('Rename') ? 'Rename' : undefined)) as never);
  }
  const COPY = () => erd('silver', 'tables', 'gold', 'dim_customer.dbml');

  it('Organise, the planner throws: ours, nothing changed, Send Feedback and Try Again', async () => {
    seedRate();
    await activate(context);
    fail.planner = new TypeError(RAW);
    await run('erdStudio.organizeModelLibrary');
    expectOurs();
    expect(toasts()[0]).toEqual({ message: expect.stringMatching(/nothing was changed/i), buttons: ['Send Feedback', 'Try Again'] });
  });

  it('Give Duplicate, the planner throws: ours, nothing changed, Send Feedback and Try Again', async () => {
    seedDuplicate();
    await activate(context);
    fail.planner = new TypeError(RAW);
    await run('erdStudio.resolveDuplicateModel', COPY());
    expectOurs();
    expect(toasts()[0]).toEqual({ message: expect.stringMatching(/nothing was changed/i), buttons: ['Send Feedback', 'Try Again'] });
  });

  it('Give Duplicate, VS Code refuses the edit: moveRefusedMessage with Save All', async () => {
    seedDuplicate();
    await activate(context);
    vscode._mockWorkspaceState.applyEditPrefixes.push(0);
    await run('erdStudio.resolveDuplicateModel', COPY());
    expect.soft(keys().errors).not.toContain('commandFailedOurs');
    expect(toasts()).toEqual([{ message: expect.stringMatching(/VS Code refused the rename.*Nothing was changed/), buttons: ['Save All'] }]);
  });

  it.each(['Organise', 'Give Duplicate'])('%s, a throw while applying is said too, not left to reject the command', async (which) => {
    if (which === 'Organise') { seedRate(); info.mockImplementation((async (...a: unknown[]) => (a.includes('Move Files') ? 'Move Files' : undefined)) as never); } else seedDuplicate();
    await activate(context);
    vi.spyOn(vscode.workspace, 'applyEdit').mockRejectedValue(new TypeError(RAW));
    await run(which === 'Organise' ? 'erdStudio.organizeModelLibrary' : 'erdStudio.resolveDuplicateModel', ...(which === 'Organise' ? [] : [COPY()]));
    expectOurs();
  });
});
