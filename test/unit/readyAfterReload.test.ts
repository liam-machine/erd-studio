/**
 * #442: the page the user's Reload makes after a tab never said ready is
 * watched too. The rule, for a canvas and the draft preview:
 *
 *  - after the notice's (or the crash screen's) Reload, the new page gets 30 s
 *    of its own: a ready counts `noReadyReloadReady`; none counts the error
 *    `noReadyAfterReload` and asks once more, with Reload Window; a close
 *    counts `noReadyReloadClosed`;
 *  - never a third notice, and nothing counted twice under the first page's keys;
 *  - a crash-screen Reload before the first 30 s restarts them for the new page;
 *  - the static "ERD Studio was updated" page is not a failed open: no watch,
 *    no "didn't open" notice, `canvasUpdatedPage`, and Reload Window offered,
 *    also when it is the page a Reload made.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { _resetMockWebviewPanels } from 'vscode';

import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { DraftPreviewPanel } from '../../src/providers/DraftPreviewPanel';
import { draftPreviewEvents } from '../../src/providers/draftWiring';
import {
  NO_READY_RELOAD_BUTTON,
  noReadyAgainMessage,
  noReadyMessage,
  RELOAD_WINDOW_COMMAND,
  UPDATED_PAGE_MESSAGE,
} from '../../src/providers/noReadyRecovery';
import { noReadyFeedbackPrefill } from '../../src/services/commandErrors';
import { READY_TIMEOUT_MS } from '../../src/services/readyWatch';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { ManifestService } from '../../src/services/manifestService';
import { YmlParserService } from '../../src/services/ymlParserService';
import { TemplateService } from '../../src/services/templateService';
import { SelectorsService } from '../../src/services/selectorsService';
import { SUBJECT_AREA_EDITOR_VIEW_TYPE } from '../../src/services/recoveryService';
import { telemetry } from '../../src/services/telemetryService';
import type { Draft, DraftView } from '../../src/types/draft';
import { dbtFixtureRoot, diagramPath } from './helpers/dbtFixtures';

const REPO_ROOT = path.resolve(__dirname, '../..');
type MockPanel = ReturnType<typeof vscode.createMockWebviewPanel>;
type Posted = { type: string; payload?: any };

let root: string;
let extensionRoot: string;
let feature: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
let executeCommand: ReturnType<typeof vi.spyOn>;
const featureKeys = () => feature.mock.calls.map(([k]) => k as string);
const errorKeys = () => error.mock.calls.map(([k]) => k as string);

/** A notification that stays up until the test presses a button. */
function pendingNotification() {
  let press!: (button: string | undefined) => void;
  const shown = new Promise<string | undefined>((resolve) => { press = resolve; });
  const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockReturnValue(shown as never);
  return { warn, press: async (button: string | undefined) => { press(button); await vi.advanceTimersByTimeAsync(0); } };
}

function buildProvider() {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const tableLibraryService = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(tableLibraryService);
  const context = {
    extensionUri: vscode.Uri.file(extensionRoot),
    globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
    extension: { packageJSON: { version: '0.0.0-test' } },
    globalState: { get: () => true, update: async () => {} },
    workspaceState: vscode.createMockMemento(),
    secrets: vscode.createMockSecretStorage(),
    subscriptions: [],
  } as unknown as import('vscode').ExtensionContext;
  return new SemanticEditorProvider(
    context, subjectAreaService, new ManifestService(), new YmlParserService(), new TemplateService(),
    layerService, root, new SelectorsService(subjectAreaService, root, '.erd-studio'), tableLibraryService,
  );
}

async function openCanvasNotReady() {
  const file = diagramPath(root, 'yaml', 'silver', 'showcase');
  const doc = {
    uri: vscode.Uri.file(file), isDirty: false, isClosed: false,
    getText: () => fs.readFileSync(file, 'utf-8'), positionAt: (offset: number) => ({ offset }), save: vi.fn(async () => true),
  };
  const provider = buildProvider();
  const panel = vscode.createMockWebviewPanel();
  await provider.resolveCustomTextEditor(
    doc as unknown as import('vscode').TextDocument,
    panel as unknown as import('vscode').WebviewPanel,
    {} as import('vscode').CancellationToken,
  );
  vscode.window.tabGroups.activeTabGroup.activeTab = { input: new vscode.TabInputCustom(doc.uri, SUBJECT_AREA_EDITOR_VIEW_TYPE) };
  return { provider, panel };
}

beforeEach(() => {
  vscode._resetMockWorkspace();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  feature = vi.spyOn(telemetry, 'feature');
  error = vi.spyOn(telemetry, 'error');
  executeCommand = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-442-'));
  fs.cpSync(dbtFixtureRoot('dbt-project'), root, { recursive: true });
  extensionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-442-ext-'));
  fs.mkdirSync(path.join(extensionRoot, 'dist'));
  fs.writeFileSync(path.join(extensionRoot, 'dist', 'webview.js'), '');
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vscode.window.tabGroups.activeTabGroup.activeTab = undefined;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(extensionRoot, { recursive: true, force: true });
});



function showDraft(events: Parameters<typeof DraftPreviewPanel.show>[2]) {
  DraftPreviewPanel.close();
  _resetMockWebviewPanels();
  const draft = {
    ...(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'test/fixtures/draft/large.json'), 'utf8')) as DraftView),
    keep: { writer: 'none' }, trigger: 'start',
  } as Draft;
  void DraftPreviewPanel.show(vscode.Uri.file('/ext'), draft, events);
  const all = (vscode.window as unknown as { _webviewPanels: MockPanel[] })._webviewPanels;
  return all[all.length - 1];
}

const reportBugCalls = () => executeCommand.mock.calls.filter(([c]) => c === 'erdStudio.reportBug');
const reloadWindowCalls = () => executeCommand.mock.calls.filter(([c]) => c === RELOAD_WINDOW_COMMAND);

describe('#442 canvas: the page the notice\'s Reload made', () => {
  it('stays blank too: one error, a second notice with Reload Window, and never a third', async () => {
    const warn = vi.spyOn(vscode.window, 'showWarningMessage')
      .mockResolvedValueOnce(NO_READY_RELOAD_BUTTON as never)
      .mockResolvedValueOnce('Reload Window' as never)
      .mockResolvedValue(NO_READY_RELOAD_BUTTON as never);
    const { panel } = await openCanvasNotReady();
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    expect(warn).toHaveBeenNthCalledWith(1, noReadyMessage('canvas'), 'Reload', 'Send Feedback');
    expect(featureKeys()).toContain('crashFallbackReload');
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    expect(errorKeys()).toEqual(['webviewNoReadyCanvas', 'noReadyAfterReload']);
    expect(warn).toHaveBeenNthCalledWith(2, noReadyAgainMessage('canvas'), 'Reload Window', 'Send Feedback');
    expect(noReadyAgainMessage('canvas')).toBe(
      'This diagram still didn\'t open. This is a problem in ERD Studio, not in your files. Reloading the window usually fixes it.',
    );
    expect(reloadWindowCalls()).toHaveLength(1);
    // A further Reload (the crash screen's) is not watched again: no third notice, nothing more counted.
    await panel._simulateMessage({ type: 'crashFallback', payload: { action: 'reload' } });
    await vi.advanceTimersByTimeAsync(5 * READY_TIMEOUT_MS);
    panel.dispose();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(errorKeys()).toEqual(['webviewNoReadyCanvas', 'noReadyAfterReload']);
    for (const key of ['noReadyReloadReady', 'noReadyReloadClosed', 'readyAfterNoReady', 'noReadyClosed30to60s', 'noReadyClosedOver60s']) {
      expect(featureKeys()).not.toContain(key);
    }
  });

  it('opens: counted as Reload working, with no late ready and no second notice', async () => {
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(NO_READY_RELOAD_BUTTON as never);
    const { panel } = await openCanvasNotReady();
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(10_000);
    await panel._simulateMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(3 * READY_TIMEOUT_MS);
    expect(featureKeys().filter((k) => k === 'noReadyReloadReady')).toHaveLength(1);
    expect(featureKeys()).not.toContain('readyAfterNoReady');
    expect(errorKeys()).toEqual(['webviewNoReadyCanvas']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('is closed before it opens or times out: counted as closed after Reload, not as closed blank', async () => {
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(NO_READY_RELOAD_BUTTON as never);
    const { panel } = await openCanvasNotReady();
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS + 5_000);
    panel.dispose();
    await vi.advanceTimersByTimeAsync(3 * READY_TIMEOUT_MS);
    expect(featureKeys()).toContain('noReadyReloadClosed');
    expect(featureKeys()).not.toContain('noReadyClosed30to60s');
    expect(errorKeys()).toEqual(['webviewNoReadyCanvas']);
  });

  it('is hidden and shown again: its 30 s start from the show, and it is still judged', async () => {
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValueOnce(NO_READY_RELOAD_BUTTON as never).mockResolvedValue(undefined as never);
    const { panel } = await openCanvasNotReady();
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    panel._simulateViewStateChange(false);
    await vi.advanceTimersByTimeAsync(5 * READY_TIMEOUT_MS);
    expect(errorKeys()).toEqual(['webviewNoReadyCanvas']);
    panel._simulateViewStateChange(true);
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    expect(errorKeys()).toEqual(['webviewNoReadyCanvas', 'noReadyAfterReload']);
  });

  it('second notice\'s Send Feedback: the canvas-less report, saying Reload did not help', async () => {
    vi.spyOn(vscode.window, 'showWarningMessage')
      .mockResolvedValueOnce(NO_READY_RELOAD_BUTTON as never)
      .mockResolvedValue('Send Feedback' as never);
    await openCanvasNotReady();
    await vi.advanceTimersByTimeAsync(2 * READY_TIMEOUT_MS);
    expect(reportBugCalls()).toEqual([['erdStudio.reportBug', noReadyFeedbackPrefill('canvas', true)]]);
    expect(featureKeys()).toContain('crashFallbackFeedback');
    expect(reloadWindowCalls()).toHaveLength(0);
  });
});

describe('#442 canvas: the crash screen\'s Reload', () => {
  it('after the timeout (notice dismissed): the new page is watched', async () => {
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined as never);
    const { panel } = await openCanvasNotReady();
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    await panel._simulateMessage({ type: 'crashFallback', payload: { action: 'reload' } });
    await vi.advanceTimersByTimeAsync(3 * READY_TIMEOUT_MS);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(errorKeys()).toEqual(['webviewNoReadyCanvas', 'noReadyAfterReload']);
  });

  it('before the timeout: the new page gets a full 30 s, not what was left of the old one\'s', async () => {
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined as never);
    const { panel } = await openCanvasNotReady();
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS - 1_000);
    await panel._simulateMessage({ type: 'crashFallback', payload: { action: 'reload' } });
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS - 1);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(warn).toHaveBeenCalledWith(noReadyMessage('canvas'), 'Reload', 'Send Feedback');
    expect(errorKeys()).toEqual(['webviewNoReadyCanvas']);
  });
});

describe('#442 the "ERD Studio was updated" page (dist/webview.js missing)', () => {
  it('when a Reload draws it: the second watch stops, and Reload Window is offered instead', async () => {
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(NO_READY_RELOAD_BUTTON as never);
    const info = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined as never);
    const { panel } = await openCanvasNotReady();
    // The update removes the running version's files while the tab is blank.
    fs.rmSync(path.join(extensionRoot, 'dist', 'webview.js'));
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
    expect(panel.webview.html).toContain('ERD Studio was updated');
    expect(featureKeys()).toContain('canvasUpdatedPage');
    expect(info).toHaveBeenCalledWith(UPDATED_PAGE_MESSAGE, 'Reload Window');
    await vi.advanceTimersByTimeAsync(3 * READY_TIMEOUT_MS);
    panel.dispose();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(errorKeys()).toEqual(['webviewNoReadyCanvas']);
    expect(featureKeys()).not.toContain('noReadyReloadClosed');
  });
});

describe('#442 draft preview: the page the notice\'s Reload made', () => {
  it('stays blank too: one error, a second notice with Reload Window, and never a third', async () => {
    const warn = vi.spyOn(vscode.window, 'showWarningMessage')
      .mockResolvedValueOnce(NO_READY_RELOAD_BUTTON as never)
      .mockResolvedValueOnce('Reload Window' as never)
      .mockResolvedValue(NO_READY_RELOAD_BUTTON as never);
    const errors: string[] = [];
    const features: string[] = [];
    const panel = showDraft(draftPreviewEvents((k) => features.push(k), (c) => errors.push(c)));
    try {
      await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
      expect(errors).toEqual(['webviewNoReadyDraft', 'noReadyAfterReload']);
      expect(warn).toHaveBeenNthCalledWith(2, noReadyAgainMessage('draft'), 'Reload Window', 'Send Feedback');
      expect(reloadWindowCalls()).toHaveLength(1);
      await panel._simulateMessage({ type: 'crashFallback', action: 'reload' });
      await vi.advanceTimersByTimeAsync(5 * READY_TIMEOUT_MS);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(errors).toEqual(['webviewNoReadyDraft', 'noReadyAfterReload']);
    } finally {
      DraftPreviewPanel.close();
    }
  });

  it('opens: counted as Reload working', async () => {
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(NO_READY_RELOAD_BUTTON as never);
    const errors: string[] = [];
    const features: string[] = [];
    const panel = showDraft(draftPreviewEvents((k) => features.push(k), (c) => errors.push(c)));
    try {
      await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS);
      await panel._simulateMessage({ type: 'ready' });
      await vi.advanceTimersByTimeAsync(3 * READY_TIMEOUT_MS);
      expect(features).toContain('noReadyReloadReady');
      expect(errors).toEqual(['webviewNoReadyDraft']);
    } finally {
      DraftPreviewPanel.close();
    }
  });
});
