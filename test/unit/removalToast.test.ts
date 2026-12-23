/**
 * Removing something from the canvas happens at once: the provider writes the
 * edit, then tells the canvas what went (`itemsRemoved`), and answers the
 * toast's Undo and Delete File Too…. The delete itself is covered by
 * `semanticEditorProvider.{batching,deleteAfterRemoveUndo,dbmlRead,sameName}`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import {
  _fireDidChangeTextDocument,
  _resetMockWorkspace,
  createMockTextDocument,
  createMockWebviewPanel,
} from '../__mocks__/vscode';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { validateRemovalId, validateRemoveItemsPayload } from '../../src/providers/payloadValidation';
import { REMOVAL_UNDO_GONE, deleteFilesQuestion, removedMessage } from '../../src/providers/removalWording';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SelectorsService } from '../../src/services/selectorsService';
import { OwnWriteTracker } from '../../src/services/ownWriteTracker';
import type { ManifestService } from '../../src/services/manifestService';
import type { YmlParserService } from '../../src/services/ymlParserService';
import type { TemplateService } from '../../src/services/templateService';
import { pressUndo, removalToast } from './helpers/removalToast';

const NATIVE = path.join(path.resolve(__dirname, '../..'), 'test', 'fixtures', 'dbml-native');
const NOTE = '3f2b6c1e-8a4d-4f7e-9c1b-2d5e6f7a8b9c';

let root: string;
const at = (rel: string): string => path.join(root, '.erd-studio', rel);

async function openSales() {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const tableLibraryService = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(tableLibraryService);
  const empty = { models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map(), disabledModels: new Set() };
  const provider = new SemanticEditorProvider(
    {
      extensionUri: vscode.Uri.file(path.join(root, 'no-extension')),
      globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
      extension: { packageJSON: { version: '0.0.0-test' } },
      globalState: { get: () => true, update: async () => {} },
      subscriptions: [],
    } as unknown as vscode.ExtensionContext,
    subjectAreaService,
    { loadManifest: async () => empty } as unknown as ManifestService,
    { loadYmlData: async () => empty } as unknown as YmlParserService,
    { loadTemplates: () => [] } as unknown as TemplateService,
    layerService,
    root,
    new SelectorsService(subjectAreaService, root, '.erd-studio'),
    tableLibraryService,
    new OwnWriteTracker(),
  );
  const file = at('gold/diagrams/sales.dbml');
  const document = createMockTextDocument(file, fs.readFileSync(file, 'utf-8'), { persist: true });
  const panel = createMockWebviewPanel();
  await provider.resolveCustomTextEditor(document as unknown as vscode.TextDocument, panel as unknown as vscode.WebviewPanel, {} as vscode.CancellationToken);
  await panel._simulateMessage({ type: 'ready' });
  const command = vi.spyOn(vscode.commands, 'executeCommand');
  const undos = () => command.mock.calls.filter(([id]) => id === 'undo').length;
  const notices = () => (panel._postedMessages as Array<{ type: string; payload?: { message?: string } }>)
    .filter((m) => m.type === 'canvasNotice').map((m) => m.payload?.message);
  return { file, document, panel, undos, notices };
}

beforeEach(() => {
  _resetMockWorkspace();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-removal-'));
  fs.cpSync(NATIVE, root, { recursive: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the removal toast', () => {
  it('a table goes at once, with no question, and Undo is one undo', async () => {
    const question = vi.spyOn(vscode.window, 'showInformationMessage');
    const { file, panel, undos } = await openSales();
    await panel._simulateMessage({ type: 'removeModel', payload: { modelName: 'dim_region' } });
    expect(fs.readFileSync(file, 'utf-8')).not.toContain('dim_region');
    expect(fs.existsSync(at('gold/tables/gold/dim_region.dbml'))).toBe(true);
    // (The mock's build is older than its own version, so its reload hint is let through.)
    expect(question.mock.calls.filter(([text]) => /delete|remove/i.test(String(text)))).toEqual([]);
    expect(removalToast(panel)).toMatchObject({ message: 'Removed dim_region from this diagram.', files: 1 });
    await pressUndo(panel);
    expect(undos()).toBe(1);
  });

  it('a mixed selection is one toast, and its Undo takes back every part of it', async () => {
    const { file, panel, undos } = await openSales();
    await panel._simulateMessage({
      type: 'removeItems',
      payload: { modelNames: ['bridge_empty'], annotationIds: [NOTE], relationships: [] },
    });
    const text = fs.readFileSync(file, 'utf-8');
    expect(text).not.toContain('bridge_empty');
    expect(text).not.toContain(NOTE);
    expect(removalToast(panel)).toMatchObject({ message: 'Removed 1 table and 1 note.', files: 1 });
    await pressUndo(panel);
    expect(undos()).toBe(2);
  });

  it('a note alone offers no file to delete', async () => {
    const { panel } = await openSales();
    await panel._simulateMessage({ type: 'removeAnnotation', payload: { id: NOTE } });
    expect(removalToast(panel)).toMatchObject({ message: 'Removed the note.', files: 0 });
  });

  it('a relationship is named by its two tables', async () => {
    const { panel } = await openSales();
    await panel._simulateMessage({
      type: 'removeRelationship',
      payload: { fromModel: 'fct_order', fromColumn: 'customer_key', toModel: 'dim_customer', toColumn: 'customer_key' },
    });
    expect(removalToast(panel)).toMatchObject({ message: 'Removed the relationship between fct_order and dim_customer.', files: 0 });
  });

  it('a later change to the diagram takes the offer away, and a press that crosses it undoes nothing', async () => {
    const { document, panel, undos, notices } = await openSales();
    await panel._simulateMessage({ type: 'removeModel', payload: { modelName: 'dim_region' } });
    const { id } = removalToast(panel)!;
    document._setText(document.getText().replace('Sales star schema', 'Sales'));
    await _fireDidChangeTextDocument(document);
    expect(removalToast(panel)).toBeNull();
    await panel._simulateMessage({ type: 'undoRemoval', payload: { id } });
    expect(undos()).toBe(0);
    expect(notices()).toEqual([REMOVAL_UNDO_GONE]);
  });

  it('an edit to a table after the removal takes the offer away too: Undo would have undone that edit', async () => {
    const { panel } = await openSales();
    await panel._simulateMessage({ type: 'removeModel', payload: { modelName: 'dim_region' } });
    await panel._simulateMessage({ type: 'updateColumn', payload: { modelName: 'dim_customer', oldColumnName: 'segment', column: { name: 'segment', dataType: 'TEXT', isPrimaryKey: false, isForeignKey: false, isNaturalKey: false } } });
    expect(fs.readFileSync(at('gold/tables/gold/dim_customer.dbml'), 'utf-8')).toContain('segment TEXT');
    expect(removalToast(panel)).toBeNull();
  });

  it('removing something the diagram does not hold says nothing', async () => {
    const { panel } = await openSales();
    await panel._simulateMessage({ type: 'removeModel', payload: { modelName: 'dim_nowhere' } });
    expect(removalToast(panel)).toBeNull();
  });
});

describe('its words', () => {
  const none = { tables: [], relationships: [], notes: 0 };
  it.each([
    [{ ...none, tables: ['a'] }, 'Removed a from this diagram.'],
    [{ ...none, tables: ['a', 'b'] }, 'Removed 2 tables from this diagram.'],
    [{ ...none, tables: ['a'], withTables: 1 }, 'Removed a and its 1 relationship from this diagram.'],
    [{ ...none, relationships: [{ fromModel: 'a', toModel: 'a' }] }, 'Removed the relationship from a to itself.'],
    [{ ...none, relationships: [{ fromModel: 'a', toModel: 'b' }, { fromModel: 'b', toModel: 'c' }] }, 'Removed 2 relationships.'],
    [{ tables: ['a', 'b'], relationships: [{ fromModel: 'b', toModel: 'c' }], notes: 2 }, 'Removed 2 tables, 1 relationship and 2 notes.'],
  ])('%j', (items, message) => {
    expect(removedMessage(items)).toBe(message);
  });

  it('the question before a file is deleted says the table is already off the diagram', () => {
    expect(deleteFilesQuestion(['a', 'b'], ' More.')).toEqual({
      message: 'Delete the files of 2 tables?',
      detail: 'The tables are off this diagram already. Their files are still in the Table Library for other diagrams. More.',
      confirm: 'Delete Table Files',
    });
  });
});

describe('its payloads', () => {
  it('a mixed removal needs its three lists, each of the right shape', () => {
    const relationship = { fromModel: 'a', fromColumn: 'x', toModel: 'b', toColumn: 'y' };
    expect(validateRemoveItemsPayload({ modelNames: ['a'], annotationIds: [], relationships: [relationship] })).toBeNull();
    for (const bad of [undefined, null, {}, { modelNames: [1], annotationIds: [], relationships: [] },
      { modelNames: [], annotationIds: 'n1', relationships: [] }, { modelNames: [], annotationIds: [], relationships: [null] },
      { modelNames: [], annotationIds: [], relationships: [{ ...relationship, toColumn: 3 }] }]) {
      expect(validateRemoveItemsPayload(bad), JSON.stringify(bad)).not.toBeNull();
    }
  });

  it('a press names its removal by a whole number', () => {
    expect(validateRemovalId({ id: 3 })).toBe(true);
    for (const bad of [undefined, null, {}, { id: '3' }, { id: 1.5 }]) expect(validateRemovalId(bad)).toBe(false);
  });
});
