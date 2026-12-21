/**
 * Issue #450: a dbt project with an up-to-date selectors.yml and no diagram
 * open. A change to dbt's files must not make ERD Studio read every diagram,
 * nor say that graphs were refreshed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { activate, _resetFirstRunGuardForTests } from '../../src/extension';
import { SubjectAreaService } from '../../src/services/domainService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SelectorsService, type CheckResult } from '../../src/services/selectorsService';

const REPO_ROOT = path.resolve(__dirname, '../..');
const FIXTURE = path.join(REPO_ROOT, 'test', 'fixtures', 'dbt-project');
const packageJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8'));
/** The watcher's debounce (300 ms) + the check's (250 ms), with room; on fake timers. */
const settle = async (ms = 1500): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };

let ws: string;
let context: vscode.ExtensionContext;
let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
let reads: ReturnType<typeof vi.spyOn>;
let checks: ReturnType<typeof vi.spyOn>;

function makeContext(root: string): vscode.ExtensionContext {
  const state = (entries: [string, unknown][]) => {
    const map = new Map(entries);
    return { get: (k: string) => map.get(k), update: async (k: string, v: unknown) => { map.set(k, v); }, keys: () => [...map.keys()] };
  };
  return {
    subscriptions: [],
    extension: { packageJSON: packageJson },
    extensionUri: vscode.Uri.file(REPO_ROOT),
    globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
    globalState: state([['erdStudio.gettingStartedShown', true]]),
    workspaceState: state([
      ['erdStudio.harnessInstallPrompted', true],
      ['erdStudio.diagramsNudgeShown', true],
      ['erdStudio.startSuggestion', { shown: 1, answered: true }],
    ]),
    secrets: vscode.createMockSecretStorage(),
  } as unknown as vscode.ExtensionContext;
}

function watcher(match: (pattern: string) => boolean) {
  const found = vscode._mockFileWatchers.filter((w) => match(String((w._pattern as { pattern?: string } | undefined)?.pattern)));
  expect(found).toHaveLength(1);
  return found[0];
}
const manifestUri = () => vscode.Uri.file(path.join(ws, 'target', 'manifest.json'));
const manifestWatcher = () => watcher((p) => p.includes('manifest.json'));
const dbtSourceWatcher = () => watcher((p) => p.endsWith('*.{yml,yaml,sql,py,csv}'));
const readNames = (): string[] => reads.mock.calls.map((c) => path.basename(String(c[0])));
const messages = (): string[] => [...info.mock.calls, ...warn.mock.calls].map((c) => String(c[0]));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-idle-450-'));
  fs.cpSync(FIXTURE, ws, { recursive: true, preserveTimestamps: true });
  context = makeContext(ws);
  vscode._resetRegisteredCommands();
  vscode._resetMockConfiguration();
  vscode._resetMockWorkspace();
  vscode._clearMockFileWatchers();
  vscode._resetMockWebviewPanels();
  _resetFirstRunGuardForTests();
  vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(ws), name: path.basename(ws), index: 0 }];
  vi.stubEnv('HOME', ws);
  vi.stubEnv('USERPROFILE', ws);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  info = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
  warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined);
  reads = vi.spyOn(SubjectAreaService.prototype, 'getSubjectArea');
  checks = vi.spyOn(SelectorsService.prototype, 'check');
  await activate(context);
  // The project opted in, and its selectors.yml is current.
  await vscode.commands.executeCommand('erdStudio.syncDomainTags');
  await settle();
  checks.mockClear();
  await watcher((p) => p === 'selectors.yml')._simulateChange(vscode.Uri.file(path.join(ws, 'selectors.yml')));
  await settle();
  expect((checks.mock.results.at(-1)!.value as CheckResult).status).toBe('current');
  await settle(300);
  expect(vscode.window._webviewPanels).toHaveLength(0);
  reads.mockClear(); checks.mockClear(); info.mockClear(); warn.mockClear();
}, 30_000);

afterEach(async () => {
  for (const sub of [...context.subscriptions].reverse()) {
    try { await (sub as { dispose(): unknown }).dispose(); } catch { /* best effort */ }
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(ws, { recursive: true, force: true });
});

describe('dbt files change with no diagram open (#450)', () => {
  it('a manifest.json change reads no diagram', async () => {
    manifestWatcher()._simulateChange(manifestUri());
    await settle();
    expect(readNames()).toEqual([]);
  });

  it('a schema .yml change reads no diagram', async () => {
    dbtSourceWatcher()._simulateChange(vscode.Uri.file(path.join(ws, 'models', 'silver', 'schema.yml')));
    await settle();
    expect(readNames()).toEqual([]);
  });

  it('a dbt file change checks again once two schema folders share a name, however it came to (a new table writes no watcher event)', async () => {
    vi.spyOn(TableLibraryService.prototype, 'hasSharedNames').mockReturnValue(true);
    manifestWatcher()._simulateChange(manifestUri());
    await settle();
    expect(checks).toHaveBeenCalledTimes(1);
  });

  it('a dbt file change checks again while a diagram could not be read, since it may need dbt\'s names', async () => {
    const look = vi.spyOn(SubjectAreaService.prototype, 'anyDiagramNeedsDbtNames').mockReturnValue(undefined);
    const diagram = vscode.Uri.file(path.join(ws, '.erd-studio', 'silver', 'showcase.json'));
    watcher((p) => p === '.erd-studio/**/*.{json,dbml}')._simulateChange(diagram);
    await settle();
    checks.mockClear();
    manifestWatcher()._simulateChange(manifestUri());
    await settle();
    expect(checks).toHaveBeenCalledTimes(1);
    // Read at last, and it needs none: the next dbt run is quiet again.
    look.mockReturnValue(false);
    watcher((p) => p === '.erd-studio/**/*.{json,dbml}')._simulateChange(diagram);
    await settle();
    checks.mockClear();
    manifestWatcher()._simulateChange(manifestUri());
    await settle();
    expect(checks).not.toHaveBeenCalled();
  });

  it('a dbt file change right after a diagram change leaves that change\'s check in place', async () => {
    watcher((p) => p === '.erd-studio/**/*.{json,dbml}')._simulateChange(vscode.Uri.file(path.join(ws, '.erd-studio', 'silver', 'showcase.json')));
    manifestWatcher()._simulateChange(manifestUri());
    await settle();
    expect(checks).toHaveBeenCalledTimes(1);
  });

  it('control: a diagram changed on disk is still checked', async () => {
    const file = path.join(ws, '.erd-studio', 'silver', 'showcase.json');
    watcher((p) => p === '.erd-studio/**/*.{json,dbml}')._simulateChange(vscode.Uri.file(file));
    await settle();
    expect(checks).toHaveBeenCalled();
  });

  it('a manifest.json change does not claim graphs were refreshed', async () => {
    manifestWatcher()._simulateChange(manifestUri());
    await settle();
    expect(messages().filter((m) => /graphs refreshed/i.test(m))).toEqual([]);
  });

  it('a deleted manifest.json (dbt clean) is not announced as updated', async () => {
    fs.rmSync(manifestUri().fsPath);
    manifestWatcher()._simulateDelete(manifestUri());
    await settle();
    expect(messages().filter((m) => /manifest updated/i.test(m))).toEqual([]);
  });

  it('a half-written manifest.json is not announced as updated', async () => {
    fs.writeFileSync(manifestUri().fsPath, '{"nodes": {');
    manifestWatcher()._simulateChange(manifestUri());
    await settle();
    expect(messages().filter((m) => /manifest updated/i.test(m))).toEqual([]);
  });

  it('three manifest writes a second apart do not repeat the read or the message', async () => {
    for (let i = 0; i < 3; i++) {
      manifestWatcher()._simulateChange(manifestUri());
      await settle(1000);
    }
    await settle();
    expect({ diagramReads: reads.mock.calls.length, messages: messages().length }).toEqual({ diagramReads: 0, messages: 0 });
  });
});
