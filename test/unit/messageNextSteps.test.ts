/**
 * #409 — five messages that named a control that no longer exists, or stopped
 * short of whose problem it is and what to do next:
 *
 *  1. a dbt draft's Not drawn line for a link to a model the draft left out
 *     names the canvas's own control (`ADD_EXISTING_TABLES_PATH`), after
 *     Keep, and Import from dbt's report says the same;
 *  2. a YAML table left out of a DBML diagram names the command that converts
 *     the project (the draft's line and Import from dbt's notice);
 *  3. a catalog export whose rows never give both a table and a column names
 *     the file and the headings read, and says what to do;
 *  4/5. the sample-rows safety net (core's `reason: 'sampleRows'`) says it is
 *     a bug in ERD Studio and how to make the edit by hand, and the canvas
 *     toast offers Send Feedback and Open File (an `openNotedFile` the host
 *     accepts), counted as a failure of ours. No cell value in any of it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { DEFAULT_LAYERS } from '@erd-studio/core';
import { DbmlEditRefused, editTableDbml as coreEditTableDbml } from '@erd-studio/core/dbml';
import { KEEP_AS_DIAGRAM, draftFromDbt } from '../../src/services/draftModel';
import type { DbtDraft, DraftScope } from '../../src/services/dbtDraft';
import { describeDraftNotice, dbtReportLedger } from '../../src/commands/drawFromDbt';
import { catalogCsvToDbml } from '../../src/services/catalogCsvImport';
import { readsAsDbml } from '../../src/services/sqlImportEngine';
import { handlerFailureMessage } from '../../src/services/commandErrors';
import { isSampleRowsRefusal } from '../../src/services/newSubjectAreaWriter';
import { refusalActions } from '../../src/commands/openModelFile';
import { validateOpenNotedFilePayload } from '../../src/providers/payloadValidation';
import { telemetry } from '../../src/services/telemetryService';
import { ADD_EXISTING_TABLES_LABEL, ADD_EXISTING_TABLES_PATH } from '../../src/types/canvasLabels';
import { clone, readTable } from '../../packages/core/test/dbmlWriterSupport';
import { recordsCutCrossedLineMessage } from '../../packages/core/src/dbml/records';

import { _appliedEdits, _resetMockWorkspace, createMockTextDocument, createMockWebviewPanel } from '../__mocks__/vscode';
import { SemanticEditorProvider } from '../../src/providers/SemanticEditorProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { SelectorsService } from '../../src/services/selectorsService';
import { OwnWriteTracker } from '../../src/services/ownWriteTracker';
import type { ManifestService } from '../../src/services/manifestService';
import type { YmlParserService } from '../../src/services/ymlParserService';
import type { TemplateService } from '../../src/services/templateService';

/** A cell value that must never appear in a message. */
const SENTINEL = 'zqSENTX7';

// Items 4 and 5 at provider level: no real file trips the read-back net or the cut guard (both are nets for
// writer bugs; the leading-comma row that used to trip the guard is cut since #414), so a hook does.
const hook = vi.hoisted(() => ({ outOfStep: false, cutGuard: false }));
vi.mock('../../src/services/dbmlWriters', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/dbmlWriters')>();
  const { DbmlEditRefused: Refused } = await import('@erd-studio/core/dbml');
  const { recordsCutCrossedLineMessage, recordsOutOfStepMessage } = await import('../../packages/core/src/dbml/records');
  return {
    ...real,
    editTableDbml: (...args: Parameters<typeof real.editTableDbml>) => {
      if (hook.outOfStep && args[0].includes('records')) {
        const file = args[2]?.file ?? 'table.dbml';
        throw new Refused(file, recordsOutOfStepMessage(file, 9), 9, 'sampleRows');
      }
      if (hook.cutGuard && args[0].includes('records')) {
        const file = args[2]?.file ?? 'table.dbml';
        throw new Refused(file, recordsCutCrossedLineMessage(file, 9), 9, 'sampleRows');
      }
      return real.editTableDbml(...args);
    },
  };
});

// ---------------------------------------------------------------------------
// 1 and 2: the dbt draft's Not drawn lines, and Import from dbt's twins
// ---------------------------------------------------------------------------

const scope: DraftScope = { id: 'folder:gold', kind: 'folder', label: 'gold', description: '1 model', detail: 'a', modelNames: ['a'], count: 1, folder: 'gold' };
const baseDraft = (over: Partial<DbtDraft>): DbtDraft => ({
  modelNames: ['a'], newModels: [{ name: 'a', columns: [{ name: 'b_id', dataType: 'INT', description: '' }] } as never],
  reusedModels: [], relationships: [], skipped: [], truncated: false, ledger: [], ...over,
});
function notDrawn(over: Partial<DbtDraft>): string[] {
  const d = draftFromDbt({
    draft: baseDraft(over), relationships: [], scope, scopes: [scope], trigger: 'prompt',
    target: { layer: 'gold', layerLabel: 'Gold', name: 'gold', diagramFile: '.erd-studio/gold/diagrams/gold.dbml' },
    libraryTable: () => undefined, layers: DEFAULT_LAYERS,
  });
  return d.details.find((s) => s.id === 'leftOut')!.items.map((i) => i.text);
}

describe('#409 item 1: a link to a model the draft left out names the control that adds it', () => {
  it('says to keep the draft, then use + Add → Add Existing Tables (the canvas\'s own label)', () => {
    const [line] = notDrawn({ undrawnLinks: [{ fromModel: 'a', fromColumn: 'b_id', toModel: 'b', toColumn: 'id', why: 'addable' }] });
    expect(line).toBe('Drawn when you add b: click Keep as Diagram, then use + Add → Add Existing Tables on the canvas.');
    // Built from the labels the canvas and the draft's button show, never a copy of them.
    expect(line).toContain(KEEP_AS_DIAGRAM);
    expect(line).toContain(ADD_EXISTING_TABLES_PATH);
    expect(line).not.toContain('Add Existing Model');
  });

  it("Import from dbt's report says the same for a model left out over the cap", () => {
    const ledger = dbtReportLedger({ ledger: [], skipped: [{ name: 'fct_big', reason: 'over-limit' }] });
    expect(ledger.map((e) => e.detail)).toEqual([`not drawn, to keep the diagram readable (${ADD_EXISTING_TABLES_PATH} adds it)`]);
  });
});

describe('#409 item 2: a YAML table left out of a DBML diagram names the command that converts the project', () => {
  const COMMAND = 'ERD Studio: Convert Project to DBML';

  it('in the draft', () => {
    const [line] = notDrawn({ skipped: [{ name: 'dim_yaml', reason: 'yaml-table' }] });
    expect(line).toBe("A YAML table can't join a DBML diagram. Convert the project to DBML first (ERD Studio: Convert Project to DBML), then run ERD Studio: Import from dbt… again.");
    expect(line).toContain(COMMAND);
  });

  it("in Import from dbt's notice, ending in one full stop", () => {
    const notice = describeDraftNotice({ modelNames: ['a'], skipped: [{ name: 'dim_yaml', reason: 'yaml-table' }], truncated: false });
    expect(notice).toBe("Skipped dim_yaml: a YAML table can't join a DBML diagram. Convert the project to DBML first (ERD Studio: Convert Project to DBML), then run ERD Studio: Import from dbt… again.");
  });

  it('names only commands the extension contributes', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf-8')) as { contributes: { commands: Array<{ title: string; category?: string }> } };
    const titles = new Set(pkg.contributes.commands.map((c) => `${c.category ? `${c.category}: ` : ''}${c.title}`));
    const [line] = notDrawn({ skipped: [{ name: 'dim_yaml', reason: 'yaml-table' }] });
    const named = [COMMAND, 'ERD Studio: Import from dbt…'];
    for (const title of named) {
      expect(line).toContain(title);
      expect(titles, title).toContain(title);
    }
    // And no other command.
    expect(line.match(/ERD Studio: /g)).toHaveLength(named.length);
  });
});

// ---------------------------------------------------------------------------
// 3: a catalog export whose table and column cells are all blank
// ---------------------------------------------------------------------------

describe('#409 item 3: nothing to import names the file, the headings read, and what to do', () => {
  const CSV = `table_schema,TABLE_NAME,column_name,data_type\nsales,,id,int\nsales,orders,,${SENTINEL}\n`;

  it('one file', () => {
    const r = catalogCsvToDbml([{ name: 'export.csv', text: CSV }], readsAsDbml);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('nothingToImport');
    expect(r.problems[0].message).toBe(
      'No row of export.csv names both a table and a column, so there is nothing to draw: its TABLE_NAME or column_name column is blank on every row. '
        + 'Export the catalog again with them filled in, and import that file.',
    );
    expect(r.problems[0].message).not.toContain(SENTINEL);
  });

  it('several files: counted, not named after the first alone', () => {
    const r = catalogCsvToDbml([{ name: 'a.csv', text: CSV }, { name: 'b.csv', text: CSV }], readsAsDbml);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems[0].message).toBe(
      'No row of the 2 files names both a table and a column, so there is nothing to draw: the table name or the column name is blank on every row. '
        + 'Export the catalog again with them filled in, and import that file.',
    );
  });
});

// ---------------------------------------------------------------------------
// 4 and 5: the sample-rows safety net
// ---------------------------------------------------------------------------

const HEAD = 'Table gold.t {\n  id int\n  name varchar\n  amount decimal\n\n';
const FILE = 'gold/tables/gold/t.dbml';
function write(text: string, keep: string[]): string {
  const desired = clone(readTable(text, 't').table);
  desired.columns = desired.columns!.filter((c) => keep.includes(c.name));
  return coreEditTableDbml(text, desired, { fileStem: 't', file: FILE });
}
function thrown(fn: () => unknown): Error {
  try { fn(); } catch (err) { return err as Error; }
  throw new Error('expected a refusal');
}
const WAY_OUT = `This is a bug in ERD Studio, not something in your file. To make the edit now, change the records block in ${FILE} by hand, or remove it (its sample rows go with it).`;

describe('#409 items 4/5: the toast for a refusal that is ours', () => {
  it('item 5 is a sampleRows refusal, and its toast keeps its words with Send Feedback and Open File', () => {
    // The cut guard's refusal, as core throws it (no real row reaches it since #414).
    const err: Error = new DbmlEditRefused(FILE, recordsCutCrossedLineMessage(FILE, 7), 7, 'sampleRows');
    expect(isSampleRowsRefusal(err)).toBe(true);
    const toast = handlerFailureMessage(err, { label: 'Failed to remove column', title: 'Removing the column' }, {
      explained: true, stage: 'storageWrite', applied: false, ownRefusal: { openFile: { file: `.erd-studio/${FILE}`, line: 7 } },
    });
    expect(toast.message).toBe(`Failed to remove column: ERD Studio stopped this edit: it could not change the sample data (records, line 7) of ${FILE} safely. Nothing was changed. ${WAY_OUT}`);
    expect(toast.feedback).toEqual({ kind: 'bug', title: 'Removing the column failed', description: expect.stringContaining(FILE) });
    expect(toast.openFile).toEqual({ file: `.erd-studio/${FILE}`, line: 7 });
    expect(JSON.stringify(toast)).not.toContain(SENTINEL);
    // A handler's note for the report (the canvas message it was answering) stays in Send Feedback's prefill.
    const noted = handlerFailureMessage(err, { label: 'x', title: 'Removing the column', reportNote: 'Canvas message: removeColumn' }, { explained: true, ownRefusal: {} });
    expect(noted.feedback?.description).toContain('Canvas message: removeColumn');
    expect(noted.openFile).toBeUndefined();
  });

  it('a refusal in the user\'s own rows (a value that would start with a sign) is not ours: no buttons', () => {
    const NEGATIVE = `${HEAD}  records (id, amount, name) {\n    1, -1.5, '${SENTINEL}'\n    2, -2.5, 'b'\n  }\n}\n`;
    const err = thrown(() => write(NEGATIVE, ['amount', 'name']));
    expect(err).toBeInstanceOf(DbmlEditRefused);
    expect(isSampleRowsRefusal(err)).toBe(false);
    const toast = handlerFailureMessage(err, { label: 'Failed to remove column', title: 'Removing the column' }, { explained: true });
    expect(toast.feedback).toBeUndefined();
    expect(toast.openFile).toBeUndefined();
  });
});

describe("#409 items 4/5 in a command's refused-write message (Move Table, New Table, Import from dbt, …)", () => {
  it('a sampleRows refusal offers Send Feedback, prefilled, then Open File; any other refusal only Open File', async () => {
    const at = { filePath: '/p/.erd-studio/gold/tables/gold/t.dbml', line: 7 };
    const ours = new DbmlEditRefused(FILE, 'ERD Studio stopped this edit: …', 7, 'sampleRows');
    const counted = vi.spyOn(telemetry, 'error');
    const actions = refusalActions('Move Table', ours, at);
    expect(Object.keys(actions)).toEqual(['Send Feedback', 'Open File']);
    // Ours in usage telemetry, as any command failure of ours.
    expect(counted.mock.calls.map(([code]) => code)).toEqual(['commandFailedOurs']);
    const run = vi.spyOn(vscode.commands, 'executeCommand');
    await actions['Send Feedback']();
    expect(run).toHaveBeenCalledWith('erdStudio.reportBug', expect.objectContaining({ kind: 'bug', title: 'Move Table failed' }));
    expect(Object.keys(refusalActions('Move Table', new DbmlEditRefused(FILE, 'x does not read; fix it first.'), at))).toEqual(['Open File']);
    expect(Object.keys(refusalActions('Move Table', new DbmlEditRefused(FILE, 'overlap', undefined, 'overlap'), undefined))).toEqual([]);
    expect(counted).toHaveBeenCalledTimes(1);
    run.mockRestore();
    counted.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Through the real provider: a canvas Remove Column on a table with sample rows
// ---------------------------------------------------------------------------

const NATIVE = path.resolve(__dirname, '../fixtures/dbml-native');
let root: string;
const at = (rel: string): string => path.join(root, '.erd-studio', rel);

function provider(): SemanticEditorProvider {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const tables = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(tables);
  const context = {
    extensionUri: vscode.Uri.file(path.join(root, 'no-extension')),
    globalStorageUri: vscode.Uri.file(path.join(root, '.global-storage')),
    extension: { packageJSON: { version: '0.0.0-test' } },
    globalState: { get: () => true, update: async () => {} },
    workspaceState: { get: () => true, update: async () => {} },
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
  const empty = { models: new Map(), relationshipTests: [], uniqueColumns: new Map(), compositeUniqueGroups: new Map(), disabledModels: new Set() };
  const selectors = new SelectorsService(subjectAreaService, root, '.erd-studio');
  vi.spyOn(selectors, 'scheduleRegenerate').mockImplementation(() => undefined);
  return new SemanticEditorProvider(context, subjectAreaService,
    { loadManifest: async () => empty, getRelationshipTests: () => [] } as unknown as ManifestService,
    { loadYmlData: async () => empty } as unknown as YmlParserService,
    { loadTemplates: () => [] } as unknown as TemplateService,
    layerService, root, selectors, tables, new OwnWriteTracker());
}

async function openCanvas() {
  const p = provider();
  const diagram = at('gold/diagrams/sales.dbml');
  const document = createMockTextDocument(diagram, fs.readFileSync(diagram, 'utf-8'), { persist: true });
  (vscode.workspace.textDocuments as unknown[]).push(document);
  const panel = createMockWebviewPanel();
  await p.resolveCustomTextEditor(document as unknown as vscode.TextDocument, panel as unknown as vscode.WebviewPanel, {} as vscode.CancellationToken);
  _appliedEdits.length = 0;
  panel._postedMessages.length = 0;
  return panel;
}
const errorsOf = (panel: Awaited<ReturnType<typeof openCanvas>>) => panel._postedMessages
  .filter((m) => (m as { type: string }).type === 'error').map((m) => (m as { payload: Record<string, unknown> }).payload);

describe('#409 items 4/5 through the real provider (canvas Remove Column on a table with sample rows)', () => {
  const REGION = 'Table gold.dim_region [role: \'dimension\'] {\n  region_code VARCHAR\n  country_code VARCHAR\n  region_name VARCHAR [note: \'Display name\']\n  indexes {\n    (region_code, country_code) [pk]\n  }\n\n'
    + `  records (region_name, region_code, country_code) {\n    '${SENTINEL}'\n    , 'NSW', 'AU'\n  }\n}\n`;
  const REL = 'gold/tables/gold/dim_region.dbml';
  beforeEach(() => {
    _resetMockWorkspace();
    hook.outOfStep = false;
    hook.cutGuard = false;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-409-'));
    fs.cpSync(NATIVE, root, { recursive: true });
    fs.writeFileSync(at(REL), REGION);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

  it('#414: a row whose comma leads the next line loses its first value, on one line, with no error', async () => {
    const panel = await openCanvas();
    await panel._simulateMessage({ type: 'removeColumn', payload: { modelName: 'dim_region', columnName: 'region_name' } });
    expect(errorsOf(panel)).toEqual([]);
    expect(fs.readFileSync(at(REL), 'utf-8')).toContain("  records (region_code, country_code) {\n    'NSW', 'AU'\n  }\n");
  });

  it('item 5 (the cut guard, hooked): its own words, Send Feedback, an Open File the host accepts, counted as ours', async () => {
    hook.cutGuard = true;
    const error = vi.spyOn(telemetry, 'error');
    const panel = await openCanvas();
    await panel._simulateMessage({ type: 'removeColumn', payload: { modelName: 'dim_region', columnName: 'region_name' } });
    const errors = errorsOf(panel);
    expect(errors).toHaveLength(1);
    expect(fs.readFileSync(at(REL), 'utf-8')).toBe(REGION);
    expect(String(errors[0].message)).toMatch(/could not change the sample data \(records, line \d+\) of gold\/tables\/gold\/dim_region\.dbml safely\. Nothing was changed\. This is a bug in ERD Studio/);
    expect(errors[0].feedback).toMatchObject({ kind: 'bug' });
    expect(errors[0].openFile).toEqual({ file: `.erd-studio/${REL}`, line: expect.any(Number) });
    expect(JSON.stringify(errors[0])).not.toContain(SENTINEL);
    // A failure of ours in usage telemetry, under the usual codes.
    expect(error.mock.calls.map(([code]) => code)).toContain('handlerFailed');

    // The toast's Open File: the payload passes the host's own check and opens the file, with no error toast.
    expect(validateOpenNotedFilePayload(errors[0].openFile)).toBeNull();
    const opened = vi.spyOn(vscode.commands, 'executeCommand');
    panel._postedMessages.length = 0;
    await panel._simulateMessage({ type: 'openNotedFile', payload: errors[0].openFile });
    expect(errorsOf(panel)).toEqual([]);
    expect(opened.mock.calls.find(([command]) => command === 'vscode.openWith')?.[1]).toMatchObject({ fsPath: at(REL) });
  });

  it('item 4 (the read-back net, hooked): the same buttons and words', async () => {
    hook.outOfStep = true;
    const panel = await openCanvas();
    await panel._simulateMessage({ type: 'removeColumn', payload: { modelName: 'dim_region', columnName: 'region_name' } });
    const errors = errorsOf(panel);
    expect(errors).toHaveLength(1);
    expect(String(errors[0].message)).toContain(`it would not keep the sample data (records, line 9) of ${REL} in step with its columns. Nothing was changed. This is a bug in ERD Studio, not something in your file.`);
    expect(errors[0].feedback).toMatchObject({ kind: 'bug' });
    expect(errors[0].openFile).toEqual({ file: `.erd-studio/${REL}`, line: 9 });
  });
});

describe('the label the messages use is the canvas\'s own', () => {
  it('is spelled as the canvas shows it', () => {
    expect(ADD_EXISTING_TABLES_LABEL).toBe('Add Existing Tables');
    expect(ADD_EXISTING_TABLES_PATH).toBe('+ Add → Add Existing Tables');
  });
});
