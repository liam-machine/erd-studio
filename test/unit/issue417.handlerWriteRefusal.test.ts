/**
 * #417: a canvas edit whose write the environment refused (a folder ERD
 * Studio may not write, a read-only file, a full disk) is the user's folder
 * or disk, not a failure of ours: it counts only writeFailedPermission /
 * writeFailedDiskFull, as the helper files and the commands already did, and
 * is logged as a warning. And a model handler's failure names the handler
 * (handlerFailedModel<X>), from the message type only.
 *
 * Driven as semanticEditorProvider.handlerTelemetry.test.ts drives the
 * provider: the showcase fixture copied to a temporary folder.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { ManifestService } from '../../src/services/manifestService';
import { YmlParserService } from '../../src/services/ymlParserService';
import { TemplateService } from '../../src/services/templateService';
import { SelectorsService } from '../../src/services/selectorsService';
import { telemetry } from '../../src/services/telemetryService';
import { handlerFailureKeys, HANDLER_FAILED_MODEL, HANDLER_GROUP } from '../../src/services/runtimeTelemetry';
import { newEditCursor, tagEditFailure } from '../../src/services/editFailureStage';

const REPO_ROOT = path.resolve(__dirname, '../..');
const FIXTURE_ROOT = path.join(REPO_ROOT, 'test', 'fixtures', 'dbt-project');

type MockPanel = ReturnType<typeof vscode.createMockWebviewPanel>;
type Posted = { type: string; payload?: { message?: string } };

let root: string;

function buildProvider() {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const tableLibraryService = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(tableLibraryService);
  const context = {
    extensionUri: vscode.Uri.file(REPO_ROOT),
    globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
    extension: { packageJSON: { version: '0.0.0-test' } },
    globalState: { get: () => true, update: async () => {} },
    workspaceState: vscode.createMockMemento(),
    secrets: vscode.createMockSecretStorage(),
    subscriptions: [],
  } as unknown as import('vscode').ExtensionContext;
  return new SemanticEditorProvider(
    context, subjectAreaService, new ManifestService(), new YmlParserService(), new TemplateService(), layerService, root,
    new SelectorsService(subjectAreaService, root, '.erd-studio'), tableLibraryService,
  );
}

async function openShowcase(): Promise<{ provider: SemanticEditorProvider; panel: MockPanel }> {
  const file = path.join(root, '.erd-studio', 'silver', 'showcase.json');
  const text = fs.readFileSync(file, 'utf-8');
  const doc = {
    uri: vscode.Uri.file(file), isDirty: false, isClosed: false, getText: () => text,
    positionAt: (offset: number) => ({ offset }), save: vi.fn(async () => true),
  };
  const provider = buildProvider();
  const panel = vscode.createMockWebviewPanel();
  await provider.resolveCustomTextEditor(
    doc as unknown as import('vscode').TextDocument,
    panel as unknown as import('vscode').WebviewPanel,
    {} as import('vscode').CancellationToken,
  );
  panel._simulateMessage({ type: 'ready' });
  await waitForType(panel, 'domainLoaded');
  return { provider, panel };
}

const posted = (panel: MockPanel) => panel._postedMessages as Posted[];
async function waitForType(panel: MockPanel, type: string, count = 1) {
  await vi.waitFor(() => expect(posted(panel).filter((m) => m.type === type).length).toBeGreaterThanOrEqual(count), { timeout: 4000, interval: 10 });
}

let error: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
let feature: ReturnType<typeof vi.spyOn>;
/** The failure keys recorded since the canvas opened (errors as `!code`). */
const recorded = () => [
  ...error.mock.calls.map((c) => `!${String(c[0])}`),
  ...feature.mock.calls.map((c) => String(c[0])).filter((k) => k === 'editRefused' || k.startsWith('writeFailed')),
];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-handler-tel-'));
  fs.cpSync(FIXTURE_ROOT, root, { recursive: true });
  vscode._resetMockWorkspace();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Open the canvas, then start counting (opening records its own keys). */
async function opened() {
  const open = await openShowcase();
  error = vi.spyOn(telemetry, 'error');
  feature = vi.spyOn(telemetry, 'feature');
  return open;
}

const ADD_COLUMN = { type: 'addColumn', payload: { modelName: 'dim_customer', column: { name: 'tel_check', dataType: 'STRING', description: '' } } };


/** A Node fs error, as `fs.writeFile` throws it (the path is never counted). */
function fsError(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: operation not permitted, open '/home/someone/project/.erd-studio/tables/x.dbml'`) as NodeJS.ErrnoException;
  err.code = code;
  err.path = '/home/someone/project/.erd-studio/tables/x.dbml';
  return err;
}

const ADD_TABLE = { type: 'addModel', payload: { name: 'tel_check_417', columns: [{ name: 'id', dataType: 'INT' }] } };
const RENAME = { type: 'renameModel', payload: { oldName: 'dim_customer', newName: 'dim_client_417' } };

describe('#417: a refused write is the environment, not ours', () => {
  it('a permission refusal counts writeFailedPermission only, logged as a warning, and the toast says so', async () => {
    const { provider, panel } = await opened();
    vi.spyOn(provider as never, 'applyTableEdit' as never).mockRejectedValue(fsError('EACCES') as never);
    panel._simulateMessage(ADD_COLUMN);
    await waitForType(panel, 'error');
    expect(recorded()).toEqual(['writeFailedPermission']);
    expect(posted(panel).filter((m) => m.type === 'error').at(-1)?.payload?.message).toMatch(/isn't allowed to read or write/);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('Add column failed'))).toBe(true);
    expect((console.error as unknown as ReturnType<typeof vi.spyOn>).mock.calls.some((c) => String(c[0]).includes('Add column failed'))).toBe(false);
  });

  it('a full disk counts writeFailedDiskFull only, and a read-only mount counts as permission', async () => {
    const { provider, panel } = await opened();
    const spy = vi.spyOn(provider as never, 'applyTableEdit' as never).mockRejectedValue(fsError('ENOSPC') as never);
    panel._simulateMessage(ADD_COLUMN);
    await waitForType(panel, 'error');
    expect(recorded()).toEqual(['writeFailedDiskFull']);
    error.mockClear();
    feature.mockClear();
    spy.mockRejectedValue(fsError('EROFS') as never);
    panel._simulateMessage(ADD_COLUMN);
    await waitForType(panel, 'error', 2);
    expect(recorded()).toEqual(['writeFailedPermission']);
  });

  it('a refusal met after the edit was applied is still ours, as the toast treats it', async () => {
    const { provider, panel } = await opened();
    const err = fsError('EACCES');
    tagEditFailure(err, { ...newEditCursor(), stage: 'other', applied: true });
    vi.spyOn(provider as never, 'applyTableEdit' as never).mockRejectedValue(err as never);
    panel._simulateMessage(ADD_COLUMN);
    await waitForType(panel, 'error');
    expect(recorded()).toEqual(['!handlerFailed', '!handlerFailedColumn', '!handlerFailedAtOther']);
  });

  it('a relationship handler refused the same way records no relHandlerFailed', async () => {
    const { provider, panel } = await opened();
    vi.spyOn(provider as never, 'commitRelationshipWrite' as never).mockRejectedValue(fsError('EPERM') as never);
    panel._simulateMessage({
      type: 'updateRelationship',
      payload: { fromModel: 'fct_order', fromColumn: 'customer_id', toModel: 'dim_customer', toColumn: 'customer_id', cardinality: 'many-to-one' },
    });
    await waitForType(panel, 'error');
    expect(recorded()).toEqual(['writeFailedPermission']);
  });
});

describe('#417: a model handler names itself', () => {
  it('Add Table that fails records handlerFailedModelAdd beside handlerFailedModel', async () => {
    const { provider, panel } = await opened();
    vi.spyOn(provider as never, 'applySubjectAreaEdit' as never).mockRejectedValue(new Error('add broke') as never);
    panel._simulateMessage(ADD_TABLE);
    await waitForType(panel, 'error');
    expect(recorded()).toEqual(['!handlerFailed', '!handlerFailedModel', '!handlerFailedModelAdd', '!handlerFailedAtOther']);
  });

  it('Rename that fails records handlerFailedModelRename', async () => {
    const { provider, panel } = await opened();
    vi.spyOn(provider as never, 'applySubjectAreaEdit' as never).mockRejectedValue(new Error('rename broke') as never);
    panel._simulateMessage(RENAME);
    await waitForType(panel, 'error');
    expect(recorded()).toEqual(['!handlerFailed', '!handlerFailedModel', '!handlerFailedModelRename', '!handlerFailedAtOther']);
  });

  it('Move Table that throws through the boundary records handlerFailedModelMove', async () => {
    const { provider, panel } = await opened();
    vi.spyOn(provider as never, 'handleTableAction' as never).mockRejectedValue(new Error('move broke') as never);
    panel._simulateMessage({ type: 'moveTable', payload: { modelName: 'dim_customer' } });
    await waitForType(panel, 'error');
    expect(recorded()).toEqual(['!handlerFailed', '!handlerFailedModel', '!handlerFailedModelMove', '!handlerFailedAtOther']);
  });

  it('every model message type is named, and no other group is', () => {
    const model = Object.entries(HANDLER_GROUP).filter(([, g]) => g === 'model').map(([t]) => t).sort();
    expect(Object.keys(HANDLER_FAILED_MODEL).sort()).toEqual(model);
    expect(handlerFailureKeys('column', { explained: false, overlap: false, type: 'addColumn' }).errors)
      .toEqual(['handlerFailed', 'handlerFailedColumn', 'handlerFailedAtOther']);
    expect(handlerFailureKeys('model', { explained: false, overlap: false, type: 'dropTables', stage: 'storageWrite', storage: 'dbml' }).errors)
      .toEqual(['handlerFailed', 'handlerFailedModel', 'handlerFailedModelDrop', 'handlerFailedAtStorageWrite', 'handlerFailedDbml']);
    // A type this host does not know still counts the group alone.
    expect(handlerFailureKeys('model', { explained: false, overlap: false, type: 'fromANewerWebview' }).errors)
      .toEqual(['handlerFailed', 'handlerFailedModel', 'handlerFailedAtOther']);
  });

  it('the write class beats the group, never an explained refusal, a broken file or our own overlap', () => {
    expect(handlerFailureKeys('model', { explained: false, overlap: false, write: 'writeFailedPermission', type: 'addModel' }))
      .toEqual({ errors: [], features: ['writeFailedPermission'] });
    expect(handlerFailureKeys('model', { explained: true, overlap: false, write: 'writeFailedPermission' }))
      .toEqual({ errors: [], features: ['editRefused'] });
    expect(handlerFailureKeys('stage', { explained: false, overlap: false, userFile: true, write: 'writeFailedDiskFull' }))
      .toEqual({ errors: [], features: ['handlerFileProblem'] });
    expect(handlerFailureKeys('column', { explained: false, overlap: true, write: 'writeFailedPermission' }).errors)
      .toEqual(['dbmlWriteOverlap', 'handlerFailed', 'handlerFailedColumn', 'handlerFailedAtOther']);
  });
});
