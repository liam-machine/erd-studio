/**
 * **Import from dbt…** (`erdStudio.drawFromDbt`) — the no-AI route to a first
 * diagram. It reads the dbt project's schema yml and manifest, asks which
 * models to draw (a folder, a connected cluster or a hand-picked list), and
 * writes a LOGICAL draft: one `logical-models/*.yml` per model the library
 * does not have yet, copied from dbt the way the canvas's Add Existing Model
 * copies one, plus a new domain file with `viewConfig: {}` so the canvas lays
 * it out on first open. The physical stage stays derived; nothing here
 * persists it — the draft is a starting point the user asked for and edits.
 *
 * **Draft-first** (`docs/dev/draft-first.md` §5.2): with a preview
 * (`deps.draft`) nothing is asked up front. The folder drawn is the top-ranked
 * models folder (`dbtDraftScopes`), the layer the one it names (else New
 * Diagram's default), the name the folder's, made free; the draft (a
 * read-only diagram, written only on Keep) carries a **Folder** switcher and
 * **Change options…**, which runs the picker, layer pick and name box as
 * before and ends in a draft again. Keep runs the same write step.
 *
 * The scopes and the draft come from the pure `src/services/dbtDraft.ts`;
 * the picker is `src/providers/dbtDraftPicker.ts`; the files are written, all
 * or nothing, by `writeNewSubjectArea` (`src/services/newSubjectAreaWriter.ts`),
 * which Import DBML shares. Every service is injected
 * so `activate()` wires the real ones and the refreshes stay in extension.ts.
 */

import { slugFromName, validateTypedDiagramName } from './diagramName';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { afterScope, dbtDraftFingerprint, dbtDraftLogLines, dbtDraftScopes, draftFromDbt as buildDbtDraftView, DRAFT_REDRAWN_NOTICE, YAML_TABLE_IN_DBML_DIAGRAM } from '../services/draftModel';
import { ADD_EXISTING_TABLES_PATH } from '../types/canvasLabels';
import type { Draft, DraftKeepOutcome, DraftPreview, DraftTarget, DraftTrigger } from '../types/draft';
import {
  buildDbtDraft,
  dbtModelSchemaFolder,
  dbtModelTableOfSharedName,
  buildDraftSubjectAreaDocument,
  listDraftModels,
  listDraftScopes,
  modelsWithoutColumns,
  serializeDraftSubjectAreaDocument,
  suggestSubjectAreaName,
  type DbtDraft,
  type DraftSkipped,
} from '../services/dbtDraft';
import {
  catalogColumnsNotice,
  nothingToDraw,
  nothingToDrawMessage,
  withCatalogColumns,
  type DbtNothingToDraw,
} from '../services/dbtNoColumns';
import { MORE_STARTS_LABEL, OTHER_STARTS_ARG, START_COMMAND } from '../types/startActions';
import { pickDraftScope, type DraftScopePick } from '../providers/dbtDraftPicker';
import { refusalActions } from './openModelFile';
import { dirtyFiles, openOrDiskText } from '../providers/dirtyDocuments';
import { describeUnstoredRelationships, drawnDiagramCopies, routeToLibrary, usesLibraryRelationships } from '../services/libraryRelationships';
import { readSubjectAreaRelationships } from './moveRelationshipsToLibrary';
import {
  ADD_LAYER_BUTTON,
  CHOOSE_ANOTHER_NAME_BUTTON,
  NO_LAYERS_MESSAGE,
  OPEN_FILE_BUTTON,
  OPEN_IT_BUTTON,
  SEND_FEEDBACK_BUTTON,
  SHOW_FILE_BUTTON,
  TRY_AGAIN_BUTTON,
  diagramNameTakenMessage,
  feedbackPrefill,
  oursMessage,
  showErrorWithActions as showErrorWith,
  type ErrorActions,
} from '../services/commandErrors';
import { SUBJECT_AREA_EDITOR_VIEW_TYPE } from '../services/recoveryService';
import { telemetry } from '../services/telemetryService';
import { IMPORT_STOP_FEATURES, dropQuietly, recordWriteFailure, type DraftDropReason } from '../services/importTelemetry';
import { recordImportOutcome, type ImportOutcomeReport } from '../services/importOutcomeTelemetry';
import type { SubjectAreaService } from '../services/domainService';
import type { LayerService } from '../services/layerService';
import type { TableLibraryService } from '../services/logicalModelService';
import {
  environmentWriteProblem,
  isRefusedWrite,
  refusalLocation,
  writeNewSubjectArea,
  writeOutcome,
  UnsavedFilesRefused,
  type RefusedWrite,
} from '../services/newSubjectAreaWriter';
import { diagramFilePath, qualifiedRef, type TableId } from '@erd-studio/core';
import type { SemanticTable } from '../types/semantic';
import { DbmlEditRefused } from '@erd-studio/core/dbml';
import type { CatalogData } from '../types/catalog';
import type { ManifestData } from '../types/manifest';
import type { YmlData } from '../types/ymlData';
import { log } from '../services/logger';
import { WHICH_LAYER_FOR_DIAGRAM, defaultDiagramLayer } from '../services/layerWording';
import { countLinks } from '../services/dbmlImport';
import { createLedger, ledgerLogLines, type LedgerEntry } from '../services/importLedger';
import { SHOW_IMPORT_REPORT_COMMAND, SHOW_IMPORT_REPORT_LABEL } from '../services/importReport';
import { recordImportReport, updateImportReport } from '../services/importReportStore';

export const DRAW_FROM_DBT_COMMAND = 'erdStudio.drawFromDbt';

const TITLE = 'Import from dbt';

/**
 * Draws the models that list no columns with the ones catalog.json has. The labels are
 * short because VS Code cuts them off when three do not fit side by side.
 */
export const DRAW_FROM_CATALOG_BUTTON = 'Draw from catalog';
/** Opens the section of the dbt guide that shows a `columns:` block. */
export const DBT_GUIDE_BUTTON = 'dbt Guide';
export const DBT_COLUMNS_GUIDE_URL = 'https://github.com/liam-machine/erd-studio/blob/main/docs/dbt.md#models-that-list-no-columns';

/**
 * Say why no dbt model can be drawn (`nothingToDrawMessage`), each case with a
 * way on (#449). `listDraftModels` takes a model's columns from its schema yml,
 * else the manifest, which is a compiled copy of the same yml, so running dbt
 * adds none. Only catalog.json has columns no file lists, and it is used only
 * when the user picks `drawFromCatalog`. Shared with the canvas's Add Tables
 * from dbt. Never awaited: the caller ends while the message is still up.
 */
export function showNothingToDraw(found: DbtNothingToDraw, drawFromCatalog: () => unknown): void {
  const actions: ErrorActions = {
    ...(found.inCatalog > 0 ? { [DRAW_FROM_CATALOG_BUTTON]: drawFromCatalog } : {}),
    ...(found.models > 0 ? { [DBT_GUIDE_BUTTON]: () => vscode.env.openExternal(vscode.Uri.parse(DBT_COLUMNS_GUIDE_URL)) } : {}),
    [MORE_STARTS_LABEL]: () => vscode.commands.executeCommand(START_COMMAND, OTHER_STARTS_ARG),
  };
  showErrorWith((m, ...items) => vscode.window.showInformationMessage(m, ...items), nothingToDrawMessage(found), actions, onActionFailed);
}

export interface DrawFromDbtDeps {
  workspaceRoot: string;
  semanticDir: string;
  /** `model-paths` from dbt_project.yml. */
  modelPaths: readonly string[];
  layerService: Pick<LayerService, 'getValidLayerIds' | 'getCreatableLayers' | 'getAllLayers' | 'saveConfig'>;
  subjectAreaService: Pick<SubjectAreaService, 'listSubjectAreas' | 'countSubjectAreaFileRelationships'>;
  tableLibraryService: Pick<
    TableLibraryService,
    'tableExists' | 'saveTable' | 'serializeTable' | 'groupsByFolder' | 'deleteTable' | 'listTables' | 'getTable' | 'hasUnreadableRelationships' | 'tablePath' | 'getTablesDir' | 'writesTableNaming'
  > & Partial<Pick<TableLibraryService, 'hasDbmlLibrary' | 'planTableWrites' | 'writesDbml' | 'tableStorage' | 'invalidateCache'
    | 'tableTakingName' | 'tablesNamed' | 'dbmlHomeOf'>>;
  /** Schema yml, manifest and catalog; each may be undefined (no yml, never compiled, no `dbt docs generate`). */
  loadDbt: () => Promise<{ ymlData?: YmlData; manifest?: ManifestData; catalog?: CatalogData }>;
  /** `createDomain`'s rule for a new domain slug in `layer` (undefined = valid). */
  validateDomainName: (value: string, layer: string) => string | undefined;
  /**
   * Every file is written; refresh the tree, Table Library, context keys and
   * selectors. `modelNames` are the new tables; `changedModelNames` the
   * existing library tables that gained a relationship.
   */
  onWritten: (written: { domainPath: string; modelNames: string[]; changedModelNames: string[] }) => void;
  /** The draft preview (§5.2). Absent: the picker, layer pick and name box, then the write, as before. */
  draft?: DbtDraftOptions;
  /**
   * The user chose to draw with the catalog's columns, because no model lists
   * its own (`withCatalogColumns`). Kept in the deps, not the resume, so every
   * way back into the flow (the folder switcher, Change options…, Try Again, a
   * Keep after the files changed) stays with that choice.
   */
  columnsFromCatalog?: boolean;
  /** The dbt project has a selectors.yml (Keep updates it; without one, the banner names the command that creates it). */
  selectorsFileExists?: () => boolean;
}

/** How Import from dbt shows its draft (`docs/dev/draft-first.md` §5.2). */
export interface DbtDraftOptions {
  preview: DraftPreview;
  /** What opened it. `changeOptions`: the picker, layer pick and name box run as before, then the draft. */
  trigger: DraftTrigger;
  /** The automatic draft: nothing asked or shown before the draft; an early end counts nothing here. */
  quiet?: boolean;
  /** Bumped by the semantic-dir watchers for changes that are not ERD Studio's own. */
  generation?(): number;
  /** A quiet run ended before its draft showed: why (the host counts it beside `draftUnavailable`). */
  quietDrop?(reason: DraftDropReason): void;
}

/**
 * Where Try Again and Choose Another Name re-enter the flow (#189): at the
 * name step, with the models and layer the user already chose, so a failed
 * draw never costs them their selection. With a draft: the switcher's folder
 * (`scopeId`), or a Keep that found the files changed (`redraw`).
 */
export interface DrawFromDbtResume {
  pick?: DraftScopePick;
  layer?: string;
  /** The name to offer again (Try Again); the suggested one when absent. */
  name?: string;
  /** The draft's Folder switcher: draw this folder scope (`listDraftScopes` id). */
  scopeId?: string;
  /**
   * A Keep after the project's files changed: write at once when the
   * fingerprint is the same (§5.1). `draft` is the draft that Keep answered,
   * asked again when this write does not land.
   */
  redraw?: { fingerprint: string; settle(outcome: DraftKeepOutcome): void; draft?: Draft };
}

export { ADD_LAYER_BUTTON, CHOOSE_ANOTHER_NAME_BUTTON, NO_LAYERS_MESSAGE, OPEN_FILE_BUTTON, OPEN_IT_BUTTON, SHOW_FILE_BUTTON, TRY_AGAIN_BUTTON };

export interface DrawFromDbtResult {
  domainPath: string;
  draft: DbtDraft;
}

/**
 * Run the flow. Resolves undefined when the user cancels, when there is
 * nothing to draw, or when a write fails (each case has already said so).
 * Anything that throws is counted and rethrown.
 */
export async function drawFromDbt(deps: DrawFromDbtDeps, resume?: DrawFromDbtResume): Promise<DrawFromDbtResult | undefined> {
  telemetry.feature('drawStarted');
  // A redraw re-plans a draft whose outcome is already counted: nothing it meets is counted again.
  const run: DrawRun = { outcomeCounted: resume?.redraw !== undefined };
  try {
    return await runDrawFromDbt(deps, resume, run);
  } catch (err) {
    telemetry.error('drawFromDbtFailed');
    // Before the import had an outcome, the throw is its outcome (never on the automatic draft).
    if (deps.draft?.quiet !== true) countDbtOutcome(run, { outcome: 'failed' });
    throw err;
  }
}

/** One run's bookkeeping: its import outcome is counted at most once. */
interface DrawRun {
  outcomeCounted: boolean;
}

/** Count how the run's import ended (`importOutcomeTelemetry.ts`), once per run, off the onboarding trail. */
function countDbtOutcome(run: DrawRun, report: Omit<ImportOutcomeReport, 'importer'>): void {
  if (run.outcomeCounted) return;
  run.outcomeCounted = true;
  recordImportOutcome((key) => telemetry.featureQuiet(key), { importer: 'dbt', ...report });
}

/**
 * Show an error with its buttons, and run the one the user picks. Never
 * awaited: the command resolves while the toast is still up.
 */
function showErrorWithActions(message: string, actions: ErrorActions): void {
  // A button that fails (a re-run whose dbt read throws) still says so, rather than seeming to do nothing.
  showErrorWith((m, ...items) => vscode.window.showErrorMessage(m, ...items), message, actions, onActionFailed);
}

function onActionFailed(choice: string, err: unknown): void {
  log.error(`[ERD Studio] ${TITLE}: "${choice}" failed:`, err);
  telemetry.error('loggedErrorAtFailureAction');
  const doing = `while running ${choice}`;
  showErrorWithActions(oursMessage(TITLE, doing, 'nothing was changed'), { [SEND_FEEDBACK_BUTTON]: sendFeedback(doing, err) });
}

/** Send Feedback, prefilled with the redacted failure: for a failure that is ours. */
function sendFeedback(doing: string, err: unknown): () => unknown {
  return () => vscode.commands.executeCommand('erdStudio.reportBug', feedbackPrefill(TITLE, doing, err));
}

async function runDrawFromDbt(deps: DrawFromDbtDeps, resume: DrawFromDbtResume | undefined, run: DrawRun): Promise<DrawFromDbtResult | undefined> {
  const { workspaceRoot, semanticDir, layerService, subjectAreaService, tableLibraryService } = deps;
  const draftOptions = deps.draft;
  /** The automatic draft: nothing asked or shown before it (the Diagrams view shows the progress). */
  const quiet = draftOptions?.quiet === true;
  /**
   * Asked as before: no draft, Change options…, or a Try Again with the user's
   * own pick. Never for the switcher's folder (`scopeId`), even on a Change
   * options… draft: that choice is the answer.
   */
  const asks = !draftOptions
    || ((draftOptions.trigger === 'changeOptions' || resume?.pick !== undefined) && resume?.scopeId === undefined);

  const read = quiet
    ? await deps.loadDbt()
    : await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Reading your dbt project…' },
      () => deps.loadDbt(),
    );
  const { manifest, catalog } = read;
  const ymlData = deps.columnsFromCatalog ? withCatalogColumns({ ...read, modelPaths: deps.modelPaths }) : read.ymlData;
  // #113: no manifest (never compiled, or removed) — `loadDbt` passes undefined then.
  if (!manifest) { telemetry.featureOnce('manifestMissingDraw'); }

  const layerIds = layerService.getValidLayerIds();
  const source = { ymlData, manifest, projectRoot: workspaceRoot, modelPaths: deps.modelPaths, layerIds };
  const models = listDraftModels(source);
  if (models.length === 0) {
    dropQuietly(draftOptions, 'nothingFound');
    const found = nothingToDraw({ ymlData, manifest, catalog, modelPaths: deps.modelPaths });
    if (quiet) {
      log.info(`[ERD Studio] ${TITLE} (automatic draft, not shown): ${nothingToDrawMessage(found)}`);
      return undefined;
    }
    telemetry.feature('drawNoModels');
    telemetry.feature(found.models > 0 ? 'drawNoModelsNoColumns' : 'drawNoModelsEmpty');
    if (found.inCatalog > 0) telemetry.feature('drawNoModelsCatalogHasColumns');
    countDbtOutcome(run, { outcome: 'failed' });
    showNothingToDraw(found, () => drawFromDbt({ ...deps, columnsFromCatalog: true }));
    return undefined;
  }
  const allScopes = listDraftScopes(source);
  let pick = resume?.pick;
  if (!pick && !asks) {
    // The draft: the switcher's folder, else the top-ranked one; no picker.
    const ranked = dbtDraftScopes(allScopes);
    const scope = (resume?.scopeId !== undefined ? allScopes.find((s) => s.id === resume.scopeId) : undefined) ?? ranked.defaultScope;
    if (scope) pick = { scope, modelNames: scope.modelNames };
    else if (quiet) {
      log.info(`[ERD Studio] ${TITLE}: no models folder to draft (automatic draft dropped).`);
      dropQuietly(draftOptions, 'nothingFound');
      return undefined;
    }
  }
  if (!pick) pick = await pickDraftScope(allScopes, { models, title: TITLE });
  if (!pick) { telemetry.feature('drawCancelScope'); return undefined; }

  // Layer: the one the dbt folder names (marts → gold, …) when it is a layer
  // here; otherwise ask, unless there is only one to choose (a draft takes
  // New Diagram's default instead of asking).
  const creatable = layerService.getCreatableLayers();
  if (creatable.length === 0) {
    telemetry.feature(IMPORT_STOP_FEATURES.noLayers);
    if (quiet) {
      log.info(`[ERD Studio] ${TITLE}: ${NO_LAYERS_MESSAGE}`);
      dropQuietly(draftOptions, 'noLayer');
      return undefined;
    }
    telemetry.feature('drawNoLayers');
    showErrorWithActions(NO_LAYERS_MESSAGE, {
      [ADD_LAYER_BUTTON]: () => vscode.commands.executeCommand('erdStudio.addLayer'),
    });
    return undefined;
  }
  const existingDomains = subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir);
  let layer = creatable.find((l) => l.id === resume?.layer)?.id
    ?? creatable.find((l) => l.id === pick.scope.suggestedLayer)?.id;
  if (!layer && creatable.length === 1) { layer = creatable[0].id; }
  if (!layer && !asks) layer = defaultDiagramLayer(creatable.map((l) => l.id), existingDomains.length);
  if (!layer) {
    const choice = await vscode.window.showQuickPick(
      creatable.map((l) => ({ label: l.label, description: l.id === l.label.toLowerCase() ? undefined : l.id, id: l.id })),
      { title: TITLE, placeHolder: WHICH_LAYER_FOR_DIAGRAM, ignoreFocusOut: true },
    );
    if (!choice) { telemetry.feature('drawCancelLayer'); return undefined; }
    layer = choice.id;
  }
  const layerLabel = creatable.find((l) => l.id === layer)?.label ?? layer;

  const suggested = suggestSubjectAreaName(pick.scope, existingDomains.filter((d) => d.layer === layer).map((d) => d.domain));
  const chosenLayer = layer;
  const offered = resume?.name ?? suggested;
  // A draft (or its redraw) takes the folder's name when it is valid; the box only when it is not.
  const takenAsIs = (!asks || resume?.redraw !== undefined) && deps.validateDomainName(slugFromName(offered), chosenLayer) === undefined;
  if (!takenAsIs && quiet) {
    log.info(`[ERD Studio] ${TITLE}: the folder's name is not a valid diagram name (automatic draft dropped).`);
    dropQuietly(draftOptions, 'badName');
    return undefined;
  }
  const name = takenAsIs ? offered : await vscode.window.showInputBox({
    title: TITLE,
    prompt: `Name the diagram. It is saved in the ${layerLabel} layer.`,
    value: offered,
    ignoreFocusOut: true,
    // As New Diagram takes it: "Sales" is saved as sales.
    validateInput: (value: string) => validateTypedDiagramName(value, (slug) => deps.validateDomainName(slug, chosenLayer)),
  });
  if (!name) { telemetry.feature('drawCancelName'); return undefined; }
  const slug = slugFromName(name);

  // A project that writes DBML (§3.2) gets a `.dbml` diagram, whose members are DBML tables (D20).
  const dbml = tableLibraryService.writesDbml?.() ?? false;
  // A dbt model is the library's table of its name, as always, while one table has the name. Where
  // tables in two or more schema folders have it (owner decision H), it is the one in the schema folder
  // its table goes to (its dbt custom schema, else the layer's own), or a YAML table of its name; when
  // none of them is there, nothing says which, and it is a new table beside them.
  const homeSchema = tableLibraryService.dbmlHomeOf?.(chosenLayer).schema ?? chosenLayer;
  const schemaFor = (n: string): string => dbtModelSchemaFolder(n, homeSchema, ymlData, manifest);
  const libraryTableOf = (n: string): TableId | string | undefined => {
    if (!dbml || !tableLibraryService.tableTakingName || (tableLibraryService.tablesNamed?.(n).length ?? 0) < 2) {
      return tableLibraryService.tableExists(n) ? n : undefined;
    }
    const taken = dbtModelTableOfSharedName(n, homeSchema, { tableTakingName: (name, schema) => tableLibraryService.tableTakingName!(name, schema) }, ymlData, manifest);
    if (taken === undefined) return undefined;
    return taken.storage === 'dbml' && taken.id !== undefined ? taken.id : taken.name;
  };
  const draft = buildDbtDraft({
    modelNames: pick.modelNames,
    ymlData,
    manifest,
    catalog,
    libraryHas: (n) => libraryTableOf(n) !== undefined,
    ...(dbml ? { dbml: { tableStorage: (n: string) => tableLibraryService.tableStorage?.(n) } } : {}),
  });
  if (draft.modelNames.length === 0) {
    if (quiet) {
      log.info(`[ERD Studio] ${TITLE}: none of the folder's models could be drawn (automatic draft dropped).`);
      dropQuietly(draftOptions, 'nothingDrawable');
      return undefined;
    }
    telemetry.feature('drawNothingDrawable');
    countDbtOutcome(run, { outcome: 'failed', ledger: draft.ledger });
    // The report says why each model was left out (the message names the first few), and the log has the same lines.
    const failedLedger = dbtReportLedger(draft);
    const failedReportId = recordImportReport({ source: 'dbt', title: TITLE, from: `from ${pick.scope.label}`, status: 'failed', ledger: failedLedger });
    for (const line of ledgerLogLines(failedLedger, TITLE, { everySkipped: true })) log.info(`[ERD Studio] ${line}`);
    void Promise.resolve(vscode.window.showWarningMessage(`${TITLE}: none of the chosen models could be drawn. ${describeSkipped(draft.skipped)}`, SHOW_IMPORT_REPORT_LABEL))
      .then((choice) => (choice === SHOW_IMPORT_REPORT_LABEL ? vscode.commands.executeCommand(SHOW_IMPORT_REPORT_COMMAND, failedReportId) : undefined))
      .then(undefined, (err: unknown) => {
        log.error(`[ERD Studio] ${TITLE}: "${SHOW_IMPORT_REPORT_LABEL}" failed:`, err);
        telemetry.error('loggedErrorAtFailureAction');
      });
    return undefined;
  }

  const layerDir = path.join(workspaceRoot, semanticDir, chosenLayer);
  // A DBML diagram is `<layer>/diagrams/<slug>.dbml` (§1.1); a JSON one `<layer>/<slug>.json`.
  const dbmlDiagramPath = path.join(workspaceRoot, semanticDir, ...diagramFilePath(chosenLayer, slug).split('/'));
  const domainPath = dbml ? dbmlDiagramPath : path.join(layerDir, `${slug}.json`);
  const again: DrawFromDbtResume = { pick, layer: chosenLayer, name: slug };
  // A retry the user asked for is never quiet (it may ask and say why).
  const loudDeps: DrawFromDbtDeps = draftOptions?.quiet ? { ...deps, draft: { ...draftOptions, quiet: false } } : deps;
  const tryAgain = (): unknown => drawFromDbt(loudDeps, again);
  // The name box already refuses a name in use; this is a diagram that
  // appeared since (another window, git), so the choices are kept.
  const nameTaken = (): void => showErrorWithActions(diagramNameTakenMessage(slug, layerLabel), {
    [OPEN_IT_BUTTON]: () => vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(domainPath), SUBJECT_AREA_EDITOR_VIEW_TYPE),
    [CHOOSE_ANOTHER_NAME_BUTTON]: () => drawFromDbt(loudDeps, { pick, layer: chosenLayer }),
  });
  // A name is taken in either format: `<slug>.json` and `diagrams/<slug>.dbml` would be one diagram's name twice.
  if (fs.existsSync(path.join(layerDir, `${slug}.json`)) || fs.existsSync(dbmlDiagramPath)) {
    telemetry.feature(IMPORT_STOP_FEATURES.nameTaken);
    nameTaken();
    return undefined;
  }

  // Decided once, before the first file lands: an empty library would
  // otherwise read as "flat" after one top-level write. A flat library stays
  // flat; one already grouped by layer gets this layer's folder.
  // Relationships go to their from-models' library files when the project
  // keeps them there (#126) — decided, like the folder, before any write.
  // A model file it would write that is open with unsaved edits stops the
  // draw before anything is written, as a canvas edit does.
  let folder: string | undefined;
  let routed: { kept: DbtDraft['relationships']; changed: DbtDraft['newModels'] };
  /** A changed library table whose name another schema folder's table has: saved as its own file. */
  const changedIds = new Map<SemanticTable, TableId>();
  const changedSave = (model: SemanticTable): { model: SemanticTable; from?: TableId } => {
    const from = changedIds.get(model);
    return from !== undefined ? { model, from } : { model };
  };
  let dirty: string[];
  // Relationships a DBML diagram cannot store (their many-side table's file could not be read): named in the notice.
  let unstored: DbtDraft['relationships'] = [];
  // The project's files as this plan saw them: a Keep after a change re-plans (§5.1).
  const planGeneration = draftOptions?.generation?.();
  try {
    // A DBML table always goes to the chosen layer's folder: groupsByFolder speaks for YAML libraries only.
    folder = dbml || tableLibraryService.groupsByFolder(new Set(layerService.getValidLayerIds())) ? chosenLayer : undefined;
    // A DBML diagram holds no relationships (D5): every one goes to the library,
    // none stays behind as a diagram copy.
    routed = dbml
      ? routeToLibrary(draft.relationships, draft.newModels, (n) => {
        const table = libraryTableOf(n);
        if (table === undefined) return null;
        const model = tableLibraryService.getTable(table);
        if (model && typeof table !== 'string') changedIds.set(model, table);
        return model;
      })
      : usesLibraryRelationships(
        tableLibraryService.listTables(),
        subjectAreaService.countSubjectAreaFileRelationships(workspaceRoot, semanticDir),
        tableLibraryService.hasUnreadableRelationships(),
        // A DBML table's relationships can only live in the library (D5, §5.1).
        tableLibraryService.hasDbmlLibrary?.() ?? false,
      )
        ? routeToLibrary(draft.relationships, draft.newModels, (n) => tableLibraryService.getTable(n),
          drawnDiagramCopies(readSubjectAreaRelationships(subjectAreaService, workspaceRoot, semanticDir)))
        : { kept: draft.relationships, changed: [] };
    if (dbml && routed.kept.length > 0) {
      unstored = routed.kept;
      routed = { kept: [], changed: routed.changed };
    }
    // A new table whose name another schema folder's table has is named `<schema>.<name>` where a
    // relationship points at it, so the library planner never takes it for that other table.
    if (dbml) qualifyNewNamesakes([...draft.newModels, ...routed.changed], draft.newModels, (n) => tableLibraryService.tablesNamed?.(n).length ?? 0, schemaFor);
    const planned = dbml && tableLibraryService.planTableWrites
      // Every file the DBML save writes (relationships files too); a refusal surfaces here, before any write.
      // New tables and changed library tables are told apart (D-4): a new one is never an edit of a namesake.
      ? tableLibraryService.planTableWrites({ save: [...draft.newModels.map((model) => ({ model, create: true })), ...routed.changed.map((model) => changedSave(model))] }, folder, { dbml: true })
        .writes.map((w) => w.path)
      : [];
    dirty = dirtyFiles([
      ...draft.newModels.map((m) => tableLibraryService.tablePath(m.name, folder)),
      ...routed.changed.map((m) => tableLibraryService.tablePath(m.name)),
      ...planned,
    ]);
    // Throws DuplicateKeyWriteRefused for a library file that is read but may
    // not be written (#164), or RelationshipsRewriteRefused, before the diagram
    // is on disk rather than after. (A DBML plan above already checked its files.)
    if (!dbml) for (const model of routed.changed) tableLibraryService.serializeTable(model);
  } catch (err) {
    if (isRefusedWrite(err)) {
      telemetry.feature(IMPORT_STOP_FEATURES.refusedWrite);
      showRefusal(err, 'Nothing was changed.', path.join(workspaceRoot, semanticDir));
      return undefined;
    }
    telemetry.error('drawFromDbtFailed');
    if (!quiet) countDbtOutcome(run, { outcome: 'failed' });
    const doing = 'while reading your Table Library';
    showErrorWithActions(oursMessage(TITLE, doing, 'nothing was changed'), {
      [SEND_FEEDBACK_BUTTON]: sendFeedback(doing, err),
      [TRY_AGAIN_BUTTON]: tryAgain,
    });
    return undefined;
  }
  const showUnsaved = (dirtyPath: string): void => {
    const file = path.relative(path.dirname(tableLibraryService.getTablesDir()), dirtyPath).split(path.sep).join('/');
    showErrorWithActions(`${TITLE}: ${file} has unsaved changes. Save or revert it, then try again. Nothing was changed.`, {
      [SHOW_FILE_BUTTON]: () => vscode.window.showTextDocument(vscode.Uri.file(dirtyPath)),
    });
  };
  if (dirty.length > 0) {
    telemetry.feature(IMPORT_STOP_FEATURES.unsaved);
    showUnsaved(dirty[0]);
    return undefined;
  }
  // The import has its result (the draft, about to show): how the reading went and the
  // ledger's cause classes. Never again on a redraw of it.
  countDbtOutcome(run, { ledger: draft.ledger });

  // The report of this draw (Show Import Report): the draft's ledger and the models it left out, in memory only.
  const reportLedger = dbtReportLedger(draft);
  const reportId = recordImportReport({
    source: 'dbt',
    title: TITLE,
    from: `from ${pick.scope.label}`,
    status: 'draft',
    imported: { tables: draft.modelNames.length, relationships: countLinks(draft.relationships) },
    ledger: reportLedger,
  });
  // Every line of the report in the log too (its page says Show Logs has them, the models over the cap included).
  for (const line of ledgerLogLines(reportLedger, TITLE, { everySkipped: true })) log.info(`[ERD Studio] ${line}`);
  const notKept = (): void => { updateImportReport(reportId, { status: 'notKept' }); };

  // The draft (§5.2): the diagram as Keep writes it, read-only, before any write.
  let settleKeep: (outcome: DraftKeepOutcome) => void = () => {};
  /** The draft the viewer answers: asked again after a Keep that did not save, or a switcher choice that drew nothing. */
  let shown: Draft | undefined;
  /** A redraw of the same plan: its Keep is already answered, so the first pass writes at once. */
  let answered = false;
  const diagramFile = path.relative(workspaceRoot, domainPath).split(path.sep).join('/');
  const fingerprint = dbtDraftFingerprint(draft, draft.relationships, diagramFile);
  if (draftOptions) {
    const redraw = resume?.redraw;
    if (redraw && redraw.fingerprint === fingerprint) {
      settleKeep = redraw.settle;
      shown = redraw.draft;
      answered = true;
    } else {
      if (redraw) {
        redraw.settle({ kept: false });
        telemetry.feature('draftRefreshed');
      }
      const notice = [
        redraw ? DRAFT_REDRAWN_NOTICE : '',
        deps.columnsFromCatalog ? catalogColumnsNotice(catalog?.generatedAt ?? null) : '',
      ].filter(Boolean).join(' ');
      const target: DraftTarget = { layer: chosenLayer, layerLabel, name: slug, diagramFile };
      try {
        shown = buildDbtDraftView({
          draft,
          relationships: draft.relationships,
          scope: pick.scope,
          scopes: allScopes,
          trigger: draftOptions.trigger,
          target,
          libraryTable: (n) => tableLibraryService.getTable(n) ?? undefined,
          layers: layerService.getAllLayers(),
          changedTables: routed.changed,
          modelsWithoutColumns: modelsWithoutColumns(source),
          selectorsFileExists: deps.selectorsFileExists?.() ?? false,
          ...(notice ? { notice } : {}),
          importReportId: reportId,
        });
        // What the draft could not keep, each with its file and line: Not drawn points here for the rest.
        for (const line of dbtDraftLogLines(draft, TITLE)) log.info(`[ERD Studio] ${line}`);
      } catch (err) {
        telemetry.error('draftBuildFailed');
        log.error(`[ERD Studio] ${TITLE}: could not build the draft:`, err);
        if (!quiet) {
          const doing = 'while drawing the draft';
          showErrorWithActions(oursMessage(TITLE, doing, 'nothing was changed'), { [SEND_FEEDBACK_BUTTON]: sendFeedback(doing, err) });
        }
        return undefined;
      }
    }
  }

  for (;;) {
    if (draftOptions && shown && !answered) {
      const asked: Draft = shown;
      const answer = await draftOptions.preview.ask(asked);
      switch (answer.kind) {
        case 'keep': {
          if (planGeneration !== undefined && draftOptions.generation?.() !== planGeneration) {
            let settled = false;
            const settle = (outcome: DraftKeepOutcome): void => {
              if (settled) return;
              settled = true;
              answer.settle(outcome);
            };
            try {
              return await drawFromDbt(loudDeps, {
                pick,
                layer: chosenLayer,
                name: slug,
                ...(pick.scope.kind === 'folder' ? { scopeId: pick.scope.id } : {}),
                redraw: { fingerprint, settle, draft: asked },
              });
            } finally {
              settle({ kept: false });
            }
          }
          settleKeep = answer.settle;
          break;
        }
        case 'scope': {
          // The switcher: the same preview, another folder (its own layer and name), never quiet (the user chose it).
          const next = await afterScope(draftOptions.preview, asked, () => drawFromDbt(loudDeps, { scopeId: answer.scopeId }));
          if (!next) return undefined;
          shown = next;
          continue;
        }
        case 'changeOptions':
          notKept();
          // The picker, layer pick and name box, as before, ending in a draft.
          void Promise.resolve().then(() => drawFromDbt({ ...deps, draft: { ...draftOptions, quiet: false, trigger: 'changeOptions' } }));
          return undefined;
        case 'discard':
        case 'closed':
          notKept();
          if (!quiet) telemetry.feature('drawCancelScope');
          return undefined;
        case 'otherStart':
        case 'superseded':
          notKept();
          return undefined;
      }
    }
    answered = false;

    // Writes start here: every file, or none (`writeNewSubjectArea`). A project
    // with no ERD folder yet gets the default layers.json first, exactly as Set
    // Up Semantic Domains Directory writes it.
    const outcome = await writeNewSubjectArea({
      workspaceRoot,
      semanticDir,
      domainPath,
      newTables: draft.newModels,
      folder,
      changedTables: routed.changed,
      ...(changedIds.size > 0 ? { changedTableIds: changedIds } : {}),
      documentText: (tableNaming) => serializeDraftSubjectAreaDocument(buildDraftSubjectAreaDocument({
        domain: slug,
        layer: chosenLayer,
        description: `Drawn from dbt: ${pick.scope.label}.`,
        modelNames: draft.modelNames,
        relationships: routed.kept,
      }), tableNaming),
      document: () => buildDraftSubjectAreaDocument({
        domain: slug,
        layer: chosenLayer,
        description: `Drawn from dbt: ${pick.scope.label}.`,
        modelNames: draft.modelNames,
        relationships: [],
      }) as unknown as Record<string, unknown>,
    }, { layerService, tableLibraryService, readText: openOrDiskText, dirtyFiles });
    if (!outcome.ok) {
      reportWriteFailure(outcome);
      // After its own message: the draft's buttons come back, and answer again.
      settleKeep({ kept: false });
      settleKeep = () => {};
      if (shown) continue;
      return undefined;
    }
    const written = outcome.written;

    deps.onWritten({ domainPath, modelNames: written, changedModelNames: outcome.changed });
    telemetry.feature('drawFromDbt');
    updateImportReport(reportId, { status: 'kept', diagram: `${chosenLayer}/${slug}` });
    settleKeep({ kept: true });

    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(domainPath), SUBJECT_AREA_EDITOR_VIEW_TYPE);

    const notice = [describeDraftNotice(draft), describeUnstoredRelationships(unstored)].filter(Boolean).join(' ');
    if (notice) {
      // What was left out, with the report that lists every one.
      void Promise.resolve(vscode.window.showInformationMessage(notice, SHOW_IMPORT_REPORT_LABEL))
        .then((choice) => (choice === SHOW_IMPORT_REPORT_LABEL ? vscode.commands.executeCommand(SHOW_IMPORT_REPORT_COMMAND, reportId) : undefined))
        .then(undefined, (err: unknown) => {
          log.error(`[ERD Studio] ${TITLE}: "${SHOW_IMPORT_REPORT_LABEL}" failed:`, err);
          telemetry.error('loggedErrorAtFailureAction');
        });
    }
    return { domainPath, draft };
  }

  /** Say why the write did not land (each case its own message). */
  function reportWriteFailure(outcome: Extract<Awaited<ReturnType<typeof writeNewSubjectArea>>, { ok: false }>): void {
    const { error: err, undone } = outcome;
    if (outcome.nameTaken) {
      telemetry.feature(IMPORT_STOP_FEATURES.nameTaken);
      nameTaken();
      return;
    }
    // A file the write would change (another diagram it re-renders, §5.7) has unsaved edits.
    if (err instanceof UnsavedFilesRefused) {
      telemetry.feature(IMPORT_STOP_FEATURES.unsaved);
      showUnsaved(err.filePaths[0]);
      return;
    }
    const result = writeOutcome(undone, semanticDir);
    // A refusal is explained, not a failure, so it is not counted (as on the canvas).
    if (isRefusedWrite(err)) {
      telemetry.feature(IMPORT_STOP_FEATURES.refusedWrite);
      showRefusal(err, result, path.join(workspaceRoot, semanticDir));
      return;
    }
    telemetry.error('drawWriteFailed');
    // Its class: the user's permissions or disk, or ours.
    recordWriteFailure(err, telemetry);
    const why = environmentWriteProblem(err, workspaceRoot, `${semanticDir}/${chosenLayer}`);
    if (!why) {
      const doing = 'while saving the diagram';
      const ours = undone ? 'nothing was changed' : `some files in ${semanticDir}/ may already have changed`;
      showErrorWithActions(oursMessage(TITLE, doing, ours), {
        [SEND_FEEDBACK_BUTTON]: sendFeedback(doing, err),
        [TRY_AGAIN_BUTTON]: tryAgain,
      });
      return;
    }
    showErrorWithActions(`${TITLE} couldn't save the diagram: ${why} ${result}`, { [TRY_AGAIN_BUTTON]: tryAgain });
  }
}

/** The refusal's own sentence, with Open File when it knows the file. */
function showRefusal(err: RefusedWrite, outcome: string, semanticRoot?: string): void {
  const location = semanticRoot === undefined ? (err instanceof DbmlEditRefused ? undefined : err.location) : refusalLocation(err, semanticRoot);
  showErrorWithActions(`${TITLE}: ${err.message} ${outcome}`, refusalActions(TITLE, err, location));
}

/** The one-line note after drawing — only when something was left out. */
export function describeDraftNotice(draft: Pick<DbtDraft, 'modelNames' | 'skipped' | 'truncated'>): string | undefined {
  const overLimit = draft.skipped.filter((s) => s.reason === 'over-limit').length;
  const other = draft.skipped.filter((s) => SKIP_REASONS_WORTH_NAMING.has(s.reason));
  const parts: string[] = [];
  if (draft.truncated && overLimit > 0) {
    parts.push(
      `Drew the ${draft.modelNames.length} best-connected tables and left ${overLimit} out to keep the diagram readable. ` +
        'Add more from the canvas.',
    );
  }
  if (other.length > 0) { parts.push(describeSkipped(other)); }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

/** Why a model the draw left out was left out, as the import report says it (a repeat or one already drawn is not worth a line). */
const DBT_SKIP_REPORT: Partial<Record<DraftSkipped['reason'], { cause: 'capped' | 'notDesign' | 'notInFiles' | 'other'; detail: string }>> = {
  'invalid-name': { cause: 'other', detail: 'not drawn: a name ERD Studio cannot use' },
  'not-found': { cause: 'notInFiles', detail: 'not drawn: not found in the project, or it has no columns' },
  disabled: { cause: 'notDesign', detail: 'not drawn: disabled in dbt' },
  'over-limit': { cause: 'capped', detail: `not drawn, to keep the diagram readable (${ADD_EXISTING_TABLES_PATH} adds it)` },
  'yaml-table': { cause: 'other', detail: "not drawn: a YAML table can't join a DBML diagram" },
};

/** The draw's report ledger: the draft's own (`DbtDraft.ledger`), then each model it left out. */
export function dbtReportLedger(draft: Pick<DbtDraft, 'ledger' | 'skipped'>): LedgerEntry[] {
  const ledger = createLedger(draft.ledger ?? []);
  for (const s of draft.skipped) {
    const why = DBT_SKIP_REPORT[s.reason];
    if (!why) continue;
    const add = s.reason === 'over-limit' ? ledger.skipped : ledger.lost;
    add('table', why.cause, 'dbt model', { table: s.name }, why.detail);
  }
  return [...ledger.entries];
}

/** A repeated pick or the cap is not worth a sentence; these are. */
const SKIP_REASONS_WORTH_NAMING = new Set<DraftSkipped['reason']>(['invalid-name', 'not-found', 'disabled', 'yaml-table']);

/** The reasons a DBML diagram adds (§5.7), each with its own sentence. */
const DBML_SKIP_REASONS: Partial<Record<DraftSkipped['reason'], string>> = {
  'yaml-table': YAML_TABLE_IN_DBML_DIAGRAM,
};

function describeSkipped(skipped: readonly DraftSkipped[]): string {
  const relevant = skipped.filter((s) => SKIP_REASONS_WORTH_NAMING.has(s.reason));
  if (relevant.length === 0) { return ''; }
  const parts: string[] = [];
  const general = relevant.filter((s) => DBML_SKIP_REASONS[s.reason] === undefined);
  if (general.length > 0) {
    const names = general.slice(0, 3).map((s) => s.name).join(', ');
    const more = general.length > 3 ? ` and ${general.length - 3} more` : '';
    parts.push(`Skipped ${names}${more}: disabled in dbt, missing columns, or a name ERD Studio cannot use.`);
  }
  for (const [reason, why] of Object.entries(DBML_SKIP_REASONS)) {
    const names = relevant.filter((s) => s.reason === reason).map((s) => s.name);
    if (names.length > 0) parts.push(`Skipped ${names.join(', ')}: ${why}.`);
  }
  return parts.join(' ');
}

/**
 * Name each of `newModels` whose name other library tables have (`othersNamed`:
 * how many; they are in other schema folders, or it would not be new) by its
 * `<schema>.<name>` (`schemaOf`: the folder it goes to) wherever a
 * relationship of `models` points at it, in place: a new table of a name the
 * library already has is told from that table only so. The table itself is
 * saved under its own name.
 */
export function qualifyNewNamesakes(
  models: readonly SemanticTable[],
  newModels: readonly SemanticTable[],
  othersNamed: (name: string) => number,
  schemaOf: (name: string) => string,
): void {
  const qualified = new Map<string, string>();
  for (const model of newModels) {
    if (othersNamed(model.name) > 0) qualified.set(model.name.toLowerCase(), qualifiedRef(schemaOf(model.name), model.name));
  }
  if (qualified.size === 0) return;
  for (const model of models) {
    if (!model.relationships?.some((r) => qualified.has(r.toModel.toLowerCase()))) continue;
    model.relationships = model.relationships.map((r) => (qualified.has(r.toModel.toLowerCase()) ? { ...r, toModel: qualified.get(r.toModel.toLowerCase())! } : r));
  }
}
