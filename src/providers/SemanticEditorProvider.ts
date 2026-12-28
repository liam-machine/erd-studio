/**
 * SemanticEditorProvider — CustomTextEditorProvider for semantic domain JSON files.
 *
 * Opens domain files (`{semanticDir}/{layer}/{domain}.json`, v5 central model
 * store) in a React webview instead of the default JSON editor. Model bodies
 * live in `{semanticDir}/logical-models/{name}.yml` and are resolved through
 * TableLibraryService; the domain file holds model names, relationships and
 * the shared viewConfig (positions, annotations).
 *
 * Message protocol (src/types/messages.ts — every type there has a live
 * sender and a `case` below; unknown types are logged, never dropped):
 *   Webview → Extension:  ready, switchStage, refreshManifest, undo/redo,
 *                         schema mutations (addModel … removeRelationships),
 *                         canvas metadata (updatePositions, *Annotation*),
 *                         Compare (toggleDiscrepancy, applyCompareChanges,
 *                         requestDbtChanges, runDbtCompile, runDbtParse),
 *                         feedback (requestFeedbackContext, analyzeFeedback,
 *                         submitFeedback, copyFeedbackReport,
 *                         openFeedbackLink),
 *                         viewFile, requestReload,
 *                         dismissManifestHint, openGettingStarted, showLogs,
 *                         exportDiagram, closeEditor, openAnotherDomain, newDiagram,
 *                         requestExistingTables
 *   Extension → Webview:  loading (first answer to ready), domainLoaded,
 *                         existingTables, stageData (echoes switchStage
 *                         requestId), discrepancyReport, manifestStaleness,
 *                         dbtRequest, openFeedback, feedbackContext,
 *                         feedbackAnalysis, feedbackSubmitted, error
 *
 * Writes and save semantics:
 *   Every domain-file write goes through `applySubjectAreaEdit` — the ONLY place a
 *   domain WorkspaceEdit is built (parse → mutate → replace → applyEdit →
 *   document.save() → refresh). logical-models/*.yml changes ride in the same
 *   WorkspaceEdit (`applyTableEdit` / `addTableFileEdits`) so a model edit and
 *   its domain change are atomic and one undo step. Edits are saved
 *   immediately after applying — the custom editor never sits dirty. Multi-
 *   select messages (removeModels, removeRelationships, removeAnnotations,
 *   updatePositions with annotations) are one edit, one save, one domainLoaded.
 *
 * Guards:
 *   - Payloads are validated at the boundary (providers/payloadValidation.ts)
 *     before anything reaches disk.
 *   - While a panel shows the physical stage only NON_MUTATION_TYPES (see
 *     resolveCustomTextEditor) are accepted — positions, annotations and
 *     every feedback message are allowed (the first two write only to the
 *     shared viewConfig, feedback writes nothing at all);
 *     schema mutations and undo/redo are answered with
 *     PHYSICAL_READ_ONLY_MESSAGE.
 *   - `withMessageErrorBoundary` turns a throwing/rejecting handler into an
 *     `error` message instead of an unhandled rejection.
 *   - Opening a diagram and every refresh path (watchers, external edits,
 *     stage switches, a webview reload) never write. Positions a canvas draws
 *     for tables its diagram stores none for are held per panel
 *     (`unstoredPositions`) and saved with the first user edit that writes
 *     the layout ({@link foldUnstoredPositions}).
 *
 * Update loop prevention:
 *   `pendingUpdates` is held for the whole applySubjectAreaEdit / undo / redo so the
 *   onDidChangeTextDocument listener does not save and re-send on its own.
 *   External edits (guard not held) are saved if dirty and re-sent. VS Code's
 *   own undo/redo (Cmd+Z on the canvas) is flushed exactly as the toolbar's is.
 */

import * as crypto from 'crypto';
import { getErdStudioSetting } from '../services/configService';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import {
  SubjectAreaFileError,
  SubjectAreaService,
  isSubjectAreaFilePath,
  notADiagramMessage,
  subjectAreaTableNames,
} from '../services/domainService';
import { computeSubjectAreaDiff } from '../services/stageDiff';
import { buildDbtCommand, selectorNameGaps, type DbtCommandTable } from '../services/dbtCommand';
import { buildSyncPlan, countSyncPlanActions, syncPlanLibraryLookups } from '../services/syncPlanBuilder';
import { findVenvDir } from '../services/dbtEnv';
import { compareEditMessage, compareEditOf, planCompareEdit, type CompareEditCounts } from '../services/compareEdit';
import { buildCompareRequest } from '../services/compareRequest';
import { assistantInfo, isAiAssistantId, type AiAssistantId } from '../types/aiAssistants';
import { claudeTerminalLaunch, detectAiAssistants, openCopilotChatWith } from './GettingStartedPanel';
import { runDbtParse } from '../commands/runDbtParse';
import { runDbtCompile } from '../commands/runDbtCompile';
import { nothingToDraw, withCatalogColumns } from '../services/dbtNoColumns';
import { showNothingToDraw } from '../commands/drawFromDbt';
import { IMPORT_DBML_COMMAND } from '../commands/importDbml';
import { EXPORT_DIAGRAM_COMMAND } from '../commands/exportDiagram';
import { SEND_FEEDBACK_BUTTON, TRY_AGAIN_BUTTON, compareFileProblem, crashFeedbackPrefill, noReadyFeedbackPrefill, describeDbmlMistake, describeDiagramFileProblem, describeJsonMistake, feedbackPrefill, handlerFailureMessage, oursMessage, projectRelative, reportNotOpenedMessage, showErrorWithActions, type FeedbackPrefill, type HandlerFailureWords } from '../services/commandErrors';
import { diagramLayerProblemMessage, folderCanBecomeLayer, type ProjectLayers } from '../services/layerProblems';
import { isCrashFallbackAction, type CrashFallbackAction } from '../types/webviewError';
import { askNoReadyAgain, askNoReadyRecovery, offerUpdatedPageReload, reloadWindow } from './noReadyRecovery';
import { ManifestService } from '../services/manifestService';
import { YmlParserService } from '../services/ymlParserService';
import { TemplateService } from '../services/templateService';
import { LayerService } from '../services/layerService';
import { SelectorsService } from '../services/selectorsService';
import { computeNewTablePositions, findOpenPosition } from '../services/positionService';
import {
  ERD_LAYOUT_NOTE_PREFIX,
  FIELDS_FILE_NAME,
  classifySemanticFile,
  computeMissingPositions,
  diagramPathOf,
  isErdLayoutName,
  subjectAreaStorageOf,
  SubjectAreaValidationError,
  EMPTY_DBT_KEY_INDEX,
  backwardsRelationshipNote,
  foreignKeyEnd,
  linkKey,
  normaliseSubjectAreaDocument,
  sameLink,
  tableLoadErrorOf,
  builtInField,
  setMetaEntry,
  toDisplaySubjectArea,
  TableDbmlError,
} from '@erd-studio/core';
import type { DbtKeyIndex, FieldList, MetaValue } from '@erd-studio/core';
import { FieldsService } from '../services/fieldsService';
import { CUSTOMISE_FIELDS_COMMAND } from '../commands/customiseFields';
import { dbtKeyIndexOf, withDbtKeyHints } from '../services/stageDisplay';
import { rewriteJsonScalars } from '../services/minimalEdits';
import { checkManifestStaleness } from '../services/stalenessService';
import { saveAllAndReload } from '../services/recoveryService';
import {
  GITHUB_REPO,
  buildFeedbackContext,
  copyFeedbackReport,
  hostErrorLog,
  submitFeedback,
} from '../services/feedbackService';
import {
  analysisNeedsPriming,
  analysisProviderChoice,
  analysisProviderLabel,
  analyzeFeedback,
  listAnalysisOptions,
  resolveAnalysisTier,
  setAnalysisProviderChoice,
  describeProviderWriteFailure,
} from '../services/feedbackAnalysisService';
import type { ReportTrackingService } from '../services/reportTrackingService';
import type { CatalogService } from '../services/catalogService';
import type { CatalogData } from '../types/catalog';
import { OwnWriteTracker, ownWrites } from '../services/ownWriteTracker';
import { ADD_FROM_DBT_NEEDS_DBT_MESSAGE, DBT_COMMAND_NEEDS_DBT_MESSAGE, findOwningDbtProject, hasDbtProjectFile, samePath } from '../services/projectDiscovery';
import type {
  AddModelMessage,
  AddRelationshipMessage,
  RemoveColumnsMessage,
  UpdateColumnsMessage,
  AnalyzeFeedbackMessage,
  CopyFeedbackReportMessage,
  EditRelationshipMessage,
  ErrorMessage,
  NewRelationshipFileChoice,
  OpenFeedbackLinkMessage,
  OpenModelFileMessage,
  ViewFileMessage,
  SetFeedbackProviderMessage,
  SetLineStyleMessage,
  SetTableSubtitleMessage,
  OpenFeedbackMessage,
  RelationshipKey,
  RequestFeedbackContextMessage,
  SubmitFeedbackMessage,
} from '../types/messages';
import type { ManifestData } from '../types/manifest';
import type { YmlData } from '../types/ymlData';
import type { DiscrepancyReport } from '../types/discrepancy';
import type { DisplaySubjectArea, DisplayRelationship } from '../types/display';
import type { Rationale, Cardinality, ColumnDef, DesignTable, Meta, Stage } from '../types/semantic';
import type { ApplyCompareChangesMessage, CanvasFrame, CanvasNoticeMessage, CanvasVisibilityMessage, CopyDbtCommandMessage, DropTablesMessage, ItemsRemovedMessage, RemoveItemsMessage, LibraryDragEndedMessage, LibraryDragRelease, LibraryDragReleasedMessage, LibraryDragStartedMessage, RevealRelationshipMessage, RequestDbtChangesMessage, RevealTableMessage, SelectTablesMessage, UpdateColumnPayloadColumn, UpdateMetaMessage } from '../types/messages';
import { GO_TO_TABLE_COMMAND, REVEAL_IN_TABLE_LIBRARY_COMMAND, projectRelativePath } from '../commands/goToTable';
import { MOVE_TABLE_COMMAND } from '../commands/moveDbml';
import type { GroundTruth, SyncPlan } from '../types/syncPlan';
import type { NodePosition, Relationship, SemanticTable, TableRelationship, UnifiedSubjectArea } from '../types/semantic';
import { describeUnsupportedSubjectAreaFormat, detectSubjectAreaFormat } from '../types/semantic';
import { telemetry } from '../services/telemetryService';
import { REMOVAL_UNDO_GONE, deleteFilesQuestion, removedMessage } from './removalWording';
import { handlerFailureKeys, handlerGroupOf, writeFailureFeature, type HandlerGroup } from '../services/runtimeTelemetry';
import { markRecorded, wasRecorded } from '../services/telemetryOnce';
import { editFailureTag, newEditCursor, tagEditFailure, type EditCursor } from '../services/editFailureStage';
import { AmbiguousTableName } from '../services/ambiguousTableName';
import {
  canvasLayoutTelemetry,
  layoutDegradedLogLine,
  layoutFailureLogLine,
  dbmlDiagramFeatures,
  isUserFileProblem,
  loaderWarningFeatures,
  subjectAreaLoadDetailCode,
  webviewErrorCodes,
} from '../services/telemetryCanvas';
import { closedBlankFeature, lateReadyFeatures, READY_SLOW_MS, ReadyWatch, slowOpenFeatures } from '../services/readyWatch';
import { saveDocument, saveDocumentByUri, saveWithoutFormatting } from './documentSave';
import { dirtyFiles } from './dirtyDocuments';
import { subjectAreaLoadErrorCode, subjectAreaLoadStepCode, layoutFeature, saveFailureCodes, slowestLoadStep, utcDay, type SaveFailure, type SubjectAreaLoadFailure, type SubjectAreaLoadStep, type TelemetryFeature } from '../services/telemetryPayload';
import { openTableFileAt } from '../commands/openModelFile';
import { ANALYSIS_FAILED_MESSAGE, redactPaths } from '../types/feedback';
import {
  buildDbtDraft,
  dbtTestsOf,
  dbtTestsOnTables,
  listDraftModels,
  listDraftScopes,
  markDraftKeys,
  relationshipsForAddedTables,
  seedTableFromDbt,
  seededColumnCount,
  configuredSchemaOf,
  dbtModelTableOfSharedName,
  type DbtMatchTable,
  type DraftSkipped,
} from '../services/dbtDraft';
import { pickDraftScope } from './dbtDraftPicker';
import { readSubjectAreaRelationships } from '../commands/moveRelationshipsToLibrary';
import {
  diagramsStillDrawing,
  drawnDiagramCopies,
  markPrimaryKey,
  planRelationshipWrite,
  planRelationshipWrites,
  removeColumnFromSubjectAreaRelationships,
  removeColumnRelationships,
  renameColumnInSubjectAreaRelationships,
  renameColumnInRelationships,
  relinkSticky,
  renameTableInSubjectArea,
  renameTableInSubjectAreaRelationships,
  renameTableInRelationships,
  describeUnstoredRelationships,
  routeToLibrary,
  sharedRelationshipCount,
  usesLibraryRelationships,
} from '../services/libraryRelationships';
import type { RelationshipWriteInput, RelationshipWriteOp, RelationshipWriteStep } from '../services/libraryRelationships';
import { SURVEY_FEATURES, auditRelationshipWrite, surveyLibrary } from '../services/relationshipHealth';
import { namingMigrationIsEmpty } from '../services/namingMigration';
import type { DbmlConversionCandidates } from '../services/dbmlConversionFiles';
import { convertOfferApplies } from '../services/convertOffer';
import type { NamingMigrationPlan } from '../services/namingMigration';
import type { ProjectNaming } from '@erd-studio/core';
import type { RelationshipAudit } from '../services/relationshipHealth';
import { DbmlTableWriteRefused, DuplicateKeyWriteRefused, RelationshipsRewriteRefused, TableNamingWriteRefused } from '../services/logicalModelService';
import { runSuggestRelationships, vscodeSuggestRelationshipsUi, type SuggestOutcome, type SuggestRelationshipsUi, type SuggestionRead } from './suggestRelationshipsFlow';
import {
  DONT_ASK_AGAIN_BUTTON, NOT_NOW_BUTTON, NO_CANVAS_MESSAGE, REVIEW_SUGGESTIONS_BUTTON, computeSuggestions, importOfferMessage, notAddedMessage,
  offerAfterImport, offerCount, unreadableDiagramMessage,
} from '../services/relationshipSuggestionReview';
import { tableHomesOf } from '../services/tableHomes';
import { buildCanvasContext } from '../services/canvasContext';
import { collectFilesNotShown, type FieldsFileInput } from '../services/filesNotShown';
import type { FileNote } from '../types/filesNotShown';
import type { RefreshKind } from '../services/runtimeTelemetry';
import type { CodeOwnersReader } from '../services/codeOwners';
import { newTableSchemaChoice } from '../services/newTableSchema';
import { DBML_CONVERT_FIRST_MESSAGE, DbmlEditRefused } from '@erd-studio/core/dbml';
import { UnsavedFilesRefused, type FileWrite } from '../services/fileWrites';
import { tableFileDeleteFailure, tableFileDeleteRefused } from '../services/tableFileDeleteErrors';
import { showCommandFailure } from '../commands/commandFailure';
import type { DbmlLibraryWritePlan } from '../services/dbmlLibraryWrites';
import { applyFileWrites, writtenPaths } from './applyFileWrites';
import { primeLayoutOnlyReading, readDbmlDiagram } from '../services/dbmlDiagramReadings';
import { changedMemberPath, dbmlResolverOf, diagramResolverOf, problemOf, settleDbmlDiagramWrites, settleSignalsOf, settlesNothing, unsettledDiagramRefusal } from '../services/dbmlDiagramSettle';
import { diagramSummaryForFile } from '../services/dbmlDiagramSummaries';
import { isSchemaFolderName, type DbmlDraftTable, type DbmlTableHome, type NewRefFileChoice } from '../services/dbmlLibraryWrites';
import type { AppliedFileWrites } from './applyFileWrites';
import {
  NotASubjectAreaObject,
  codecFor,
  isLayoutOnlyChange,
  isTableNamingDocument,
  layoutOnlyText,
  markTableNamingDocument,
  sameOutsideErdLayout,
  serialiseSubjectArea,
  subjectAreaFileObject,
} from './subjectAreaCodec';
import type { ParsedSubjectArea, SubjectAreaResolver } from './subjectAreaCodec';
import type { TableId } from '../types/tableId';
import type { TableFileEntry } from '../services/logicalModelService';
import { tableIdKey, tableIdOfPath } from '../types/tableId';
import { addsLineNamingSpelling, listInWords, sharedUseSpellingKey, sharedUseSpellingMessage, sharedUseSpellings, type SharedUseSpelling } from '../services/sharedUseSpelling';
import type { SharedSpellingEndChoice } from '../services/dbmlLibraryWrites';
import { tableIdOfEntry } from '../services/tableLibraryIndex';
import { renameMemberRefs, type DiagramMemberTable } from '../services/diagramMemberTable';
import { readDbtProjectConfig } from '../services/dbtProjectConfig';
import { withRelationshipHomes } from '../services/diagramRelationshipHomes';
import { normaliseName } from '../services/nameUtils';
import { yieldToEventLoop } from '../services/libraryWarmUp';
import { DbmlParsePool, ParseCancellation, type ParsePriority } from '../services/dbmlParsePool';
import { noteCanonicalDbml, SLICE_MIN_LENGTH } from '../services/dbmlWriters';
import { PREFETCH_MIN_BYTES, PREFETCH_STALL_MS, prefetchForOpen, prefetchPlan, prefetchReadings, waitForOpens, type PrefetchProgress } from '../services/libraryPrefetch';
import { createLogger, elapsedMs, log, phaseTimer, plural } from '../services/logger';
import { inSpan, startSpan, TIMED_QUIET_MS } from '../services/trace';
import { DropTimer, dropTimingFeatures, dropTimingLogLine, type DropRoute, type DropSummary } from '../services/dropTiming';
import { SHOW_LOGS_BUTTON, SHOW_LOGS_COMMAND } from '../services/showLogs';
import type { SessionPromptKind } from '../services/activationPrompts';
import { parseGuideAction, type CanvasGuideStart, type GuideActionPayload } from '../types/onboardingGuide';

/** The canvas's lines in the ERD Studio log: opening a diagram, position saves. */
const canvasLog = createLogger('Canvas');
const dropLog = createLogger('Drop timing');

/**
 * Backoff between re-reads of a domain file that read as empty or truncated.
 * Four attempts across ~1.2s — comfortably longer than the gap between the
 * create and the write of a file being replaced, and short enough that a file
 * which really is broken still says so while the user is still looking.
 */
const SUBJECT_AREA_READ_RETRY_DELAYS_MS = [150, 350, 700];

/**
 * A domain read worth retrying: core's transient failures (an empty or
 * truncated file — something is writing it right now) plus a file that exists
 * but cannot be read. On Windows a read that overlaps another process's write
 * (an AI assistant, git, dbt, a virus scanner, OneDrive) fails with a sharing
 * violation — EBUSY / EPERM / EACCES — that clears in milliseconds; failing
 * the canvas on the first one leaves an error over a file that is fine. A
 * genuinely unreadable file costs the same ~1.2 s of retries, then reports.
 */
function isRetryableSubjectAreaRead(err: unknown): err is SubjectAreaFileError {
  return err instanceof SubjectAreaFileError && (err.transient || err.reason === 'unreadable');
}

/** The fixed telemetry reason for a canvas load failure — never its message. */
export function classifySubjectAreaLoadFailure(err: unknown): SubjectAreaLoadFailure {
  if (err instanceof SubjectAreaFileError) {
    if (err.reason === 'missing') return 'missing';
    if (err.reason === 'unreadable') return 'unreadable';
    if (err.reason === 'empty') return 'empty';
    if (err.mergeConflict) return 'conflict';
    if (err.reason === 'invalid-dbml') return 'dbml';
    return 'json';
  }
  if (err instanceof SubjectAreaValidationError) return 'invalid';
  return 'internal';
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * At most this many Table Library files are read to list the Add Existing
 * Table rows with a payload. With more unread (a large library opened before
 * the background read reached it) none is read: their rows go out with
 * `detailsPending`, and the dialog asks for them when it opens.
 */
export const EXISTING_TABLES_READ_AT_MOST = 100;

/**
 * How long after a canvas opens its relationship survey (usage telemetry,
 * #133) runs: off the open's critical path, once the payload has gone out.
 */
export const RELATIONSHIP_SURVEY_DELAY_MS = 3000;
/** How long after a DBML canvas loads its edit warm-up starts (#397): after the open's own after-paint work. */
export const EDIT_WARM_UP_DELAY_MS = 1000;

/**
 * The logical-models/ sub-folder new models created from a domain go in: the
 * domain file's layer directory (`{semanticDir}/{layer}/{domain}.json`, or a
 * DBML diagram's `{layer}/diagrams/{domain}.dbml`).
 * `TableLibraryService` ignores a name that is not layer-shaped, so a domain
 * opened from anywhere else simply creates its models at the top level.
 */
export function tableFolderForSubjectArea(domainFilePath: string): string {
  return diagramPathOf(domainFilePath)?.layer ?? path.basename(path.dirname(domainFilePath));
}

/** `rel` with its two ends renamed by `rename` (a diagram's names for its tables ↔ the library's); the same object when neither changes. */
function relationshipEndsRenamed<T extends { fromModel: string; toModel: string }>(rel: T, rename: (name: string) => string): T {
  const fromModel = rename(rel.fromModel);
  const toModel = rename(rel.toModel);
  return fromModel === rel.fromModel && toModel === rel.toModel ? rel : { ...rel, fromModel, toModel };
}

/** A relationship edit with every table it names renamed by `rename` (its ends, and the table whose key it marks). */
function relationshipOpRenamed(op: RelationshipWriteOp, rename: (name: string) => string): RelationshipWriteOp {
  const markKey = 'markKey' in op && op.markKey ? { markKey: { ...op.markKey, model: rename(op.markKey.model) } } : {};
  switch (op.kind) {
    case 'add': return { ...op, drawn: relationshipEndsRenamed(op.drawn, rename), ...markKey };
    case 'edit': return { ...op, original: relationshipEndsRenamed(op.original, rename), drawn: relationshipEndsRenamed(op.drawn, rename), ...markKey };
    case 'update': return { ...op, ends: relationshipEndsRenamed(op.ends, rename) };
    case 'remove': return { ...op, keys: op.keys.map((k) => relationshipEndsRenamed(k, rename)) };
  }
}

/** The last sentence of every "not a DBML diagram" page (§1.8): how to see the file as text. */
export const REOPEN_AS_TEXT_SENTENCE = 'To edit it as text, right-click the tab and choose Reopen Editor With… > Text Editor.';

/**
 * logical-models/*.yml operations to bundle into a domain WorkspaceEdit so the
 * model file and the domain file change (and undo) together.
 */
interface TableFileOps {
  /** Models whose yml should be written in full (created if missing). */
  save?: TableFileSave[];
  /** Model names whose yml should be deleted (e.g. the old name on rename); a DBML table may be named by its identity. */
  delete?: Array<string | TableId>;
  /**
   * DBML only: the relationships file the New Relationship dialog picked for
   * the relationship being added (`TableLibraryService.planTableWrites` →
   * `planDbmlLibraryWrites`' `newRefFile`). A YAML write never reads it.
   */
  newRefFile?: NewRefFileChoice;
  /** DBML only: tables declared with no schema to declare in their schema folder's (Qualify Tables), by identity. */
  qualify?: TableId[];
  /** With `qualify`: the table each Ref end means whose columns do not say, as the user picked it. */
  qualifyEnds?: SharedSpellingEndChoice[];
}

/** The open canvas a table file delete anchors on (see deleteTablesWithCascade, #274). */
interface DeleteOrigin {
  document: vscode.TextDocument;
  /** `document.uri.toString()`: the canvas's edit queue and undo bookkeeping. */
  panelKey: string;
}

/** A single yml write inside a {@link TableFileOps}. */
interface TableFileSave {
  /** The model as it should end up in logical-models/{model.name}.yml. */
  model: import('../types/semantic').SemanticTable;
  /**
   * Name of the model file whose existing YAML document supplies comments,
   * key order and unknown keys. Defaults to `model.name`; a rename passes the
   * OLD name so the hand-written content of the old file is carried across to
   * the new path instead of being regenerated from scratch.
   */
  fromName?: string;
  /** A new DBML table (D-4): never an edit of a table of its name in another schema folder. A YAML write ignores it. */
  create?: boolean;
  /** DBML only: the existing table this save edits or renames, by identity (D-4). A YAML write ignores it. */
  from?: TableId;
}

/**
 * A table a canvas message names, resolved at the diagram boundary
 * ({@link SemanticEditorProvider.canvasTable}): `ref` is what the diagram
 * calls it, `name` its bare name, `library` what the library's relationship
 * lookups call it (its name, or `<schema>.<name>` where two schema folders
 * share it), and `id` / `filePath` the table file its `use` line reads,
 * where the library tells tables apart by identity.
 */
interface CanvasTable {
  ref: string;
  name: string;
  library: string;
  id?: TableId;
  filePath?: string;
}

/**
 * A table reveal (Open in Diagram, Go to Table) or Add to Diagram… for one
 * diagram: the table to select, and the tables to add first, with each
 * one's file (absolute, index for index) when the sidebar knew it.
 */
interface TableAction {
  reveal: string;
  add?: string[];
  files?: string[];
  /** A reveal only: select gently (no zoom, no detail panel; `RevealTableMessage.gentle`). */
  gentle?: boolean;
}

/** Why a chosen dbt model was left out of a batch add, in words. */
const DRAFT_SKIP_WORDS: Partial<Record<DraftSkipped['reason'], string>> = {
  'invalid-name': 'name cannot be used as a file name',
  'not-found': 'not found in dbt',
  disabled: 'disabled in dbt',
  'over-limit': 'over the limit for one add',
};

/**
 * {@link DRAFT_SKIP_WORDS} in a folder without dbt (logical only), where a
 * pick from the Table Library that has no table file is simply not there.
 */
const LOGICAL_DRAFT_SKIP_WORDS: Partial<Record<DraftSkipped['reason'], string>> = {
  ...DRAFT_SKIP_WORDS,
  'not-found': 'not in the Table Library',
};

/**
 * One sentence naming the chosen models a batch "Add models from dbt" (or
 * a batch pick from the Table Library) left out, or `''` when nothing worth
 * mentioning was. Duplicates and models already in the domain are the
 * expected case and are not listed. `logicalOnly` (no dbt project): the
 * reasons are worded without dbt.
 */
export function describeSkippedDbtModels(skipped: readonly DraftSkipped[], options: { logicalOnly?: boolean } = {}): string {
  const words = options.logicalOnly ? LOGICAL_DRAFT_SKIP_WORDS : DRAFT_SKIP_WORDS;
  const parts = skipped
    .filter((s) => words[s.reason])
    .map((s) => `${s.name} (${words[s.reason]})`);
  if (parts.length === 0) return '';
  const shown = parts.slice(0, 5).join(', ');
  return `Left out: ${shown}${parts.length > 5 ? ` and ${parts.length - 5} more` : ''}.`;
}

/**
 * True when the domain has at least one model and NONE of them has a stored
 * `viewConfig.positions` entry (missing or empty `positions` included) — the
 * case where the webview runs the ELK auto layout on first open rather than
 * drawing the host's simple placement. A domain with any stored position is
 * not fresh: the missing ones keep the host's placement.
 */
export function isFreshLayout(
  unifiedDomain: { logical: { models: Array<{ name: string }> }; viewConfig: { positions?: Record<string, NodePosition> } },
): boolean {
  const models = unifiedDomain.logical.models;
  if (models.length === 0) return false;
  const positions = unifiedDomain.viewConfig.positions ?? {};
  return models.every((m) => !positions[m.name]);
}

/**
 * Drop every trace of removed models from the domain's shared `viewConfig`:
 * their persisted node positions and any annotation still linked to them (a
 * dangling `linkedModel` renders a dashed edge to a node that no longer
 * exists). Mutates `parsed` in place.
 *
 * Shared by the V5 and V4 arms of `handleRemoveModels` so the cleanup cannot
 * drift between them. A domain with no `viewConfig` is left without one rather
 * than gaining an empty stub.
 */
function pruneViewConfigForRemovedTables(
  parsed: Record<string, unknown>,
  removed: ReadonlySet<string>,
  /** Match names without case: DBML diagrams only (a position key or `linked_table` may spell a member another way, §1.6); JSON stays exact. */
  caseInsensitive = false,
): void {
  const viewConfig = parsed.viewConfig;
  if (!viewConfig || typeof viewConfig !== 'object' || Array.isArray(viewConfig)) return;
  const vc = viewConfig as Record<string, unknown>;
  const lowered = new Set([...removed].map((n) => n.toLowerCase()));
  const isRemoved = (name: string): boolean => (caseInsensitive ? lowered.has(name.toLowerCase()) : removed.has(name));

  const positions = vc.positions;
  if (positions && typeof positions === 'object' && !Array.isArray(positions)) {
    if (caseInsensitive) {
      for (const key of Object.keys(positions)) if (isRemoved(key)) delete (positions as Record<string, unknown>)[key];
    } else {
      for (const name of removed) delete (positions as Record<string, unknown>)[name];
    }
  }

  const annotations = vc.annotations;
  if (Array.isArray(annotations)) {
    for (const annotation of annotations) {
      if (!annotation || typeof annotation !== 'object') continue;
      const ann = annotation as Record<string, unknown>;
      if (typeof ann.linkedModel === 'string' && isRemoved(ann.linkedModel)) {
        delete ann.linkedModel;
      }
    }
  }
}

/** A diagram's tables as a key that ignores order and case: what an unstored layout was drawn for. */
/** Whether two member lists name the same tables, spelled the same (selectors.yml writes the names as they are); unknown is never the same. */
function sameMemberNames(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return a !== undefined && b !== undefined && a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}

function membersKeyOf(names: readonly string[]): string {
  return names.map((n) => n.toLowerCase()).sort().join('\n');
}

/** A parsed diagram's member names: `logical.models` (names in v5, model objects in v4). */
function parsedMemberNames(doc: Record<string, unknown>): string[] {
  const logical = doc.logical as Record<string, unknown> | undefined;
  const models = logical && Array.isArray(logical.models) ? logical.models as unknown[] : [];
  return models.flatMap((m) => {
    if (typeof m === 'string') return [m];
    const name = m && typeof m === 'object' ? (m as { name?: unknown }).name : undefined;
    return typeof name === 'string' ? [name] : [];
  });
}

/** A parsed diagram's stored positions, or undefined when it has no `viewConfig.positions` map. */
function parsedPositions(doc: Record<string, unknown>): Record<string, unknown> | undefined {
  const vc = doc.viewConfig;
  if (!vc || typeof vc !== 'object' || Array.isArray(vc)) return undefined;
  const positions = (vc as Record<string, unknown>).positions;
  return positions && typeof positions === 'object' && !Array.isArray(positions) ? positions as Record<string, unknown> : undefined;
}

/**
 * The position objects {@link foldUnstoredPositions} put into an edit, by
 * identity: an edit that leaves one in place did not move that table (a drag
 * of it posts a new object, even to the same spot).
 */
const unstoredPoints = new WeakSet<object>();

/** Whether `point` is a position folded into this edit rather than one the file stores. */
function isUnstoredPoint(point: unknown): boolean {
  return !!point && typeof point === 'object' && unstoredPoints.has(point);
}

const samePoint = (a: unknown, b: unknown): boolean =>
  !!a && !!b && (a as NodePosition).x === (b as NodePosition).x && (a as NodePosition).y === (b as NodePosition).y;

function samePositions(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && samePoint(a[k], b[k]));
}

/**
 * Run an edit's `mutate` over `parsed` with the positions a canvas draws but
 * its diagram does not store (`unstored`) folded in, so the first user edit
 * that writes the layout saves the picture the user saw: a table placed but
 * never stored keeps its place when a neighbour moves, and a fresh diagram's
 * ELK layout survives its first drag. Mutates `parsed` in place.
 *
 * - Only members with no stored position are folded in, and they are in
 *   `parsed` while `mutate` runs, so add-table placement sees them and puts
 *   a new table beside them, not on top of one.
 * - Kept only when the edit itself changed the layout: a stored position
 *   (a drag, a layout, a rename's key) or the member list (add, drop,
 *   remove). Any other edit (a column, a description) is given back exactly
 *   what it wrote: no position is added to it.
 * - A position for a table the edit removed is not kept (no orphan key).
 *
 * `before` is the diagram as read (the codec's snapshot). Returns the names
 * whose position the edit now stores because of the fold. `mutate` may throw
 * (an `EditAborted` included); the throw propagates. DBML diagrams match
 * names without case, like {@link pruneViewConfigForRemovedTables}.
 */
export function foldUnstoredPositions(
  before: Record<string, unknown>,
  parsed: Record<string, unknown>,
  unstored: Readonly<Record<string, NodePosition>>,
  mutate: () => void,
  caseInsensitive = false,
): string[] {
  const keyOf = (name: string): string => (caseInsensitive ? name.toLowerCase() : name);
  const members = new Set(parsedMemberNames(parsed).map(keyOf));
  const stored = parsedPositions(parsed);
  const storedKeys = new Set(Object.keys(stored ?? {}).map(keyOf));
  const injected: Record<string, NodePosition> = {};
  for (const [name, p] of Object.entries(unstored)) {
    if (!members.has(keyOf(name)) || storedKeys.has(keyOf(name))) continue;
    injected[name] = { x: p.x, y: p.y };
    unstoredPoints.add(injected[name]);
  }
  const names = Object.keys(injected);
  const viewConfig = parsed.viewConfig;
  const hadViewConfig = viewConfig !== undefined;
  if (names.length === 0 || (hadViewConfig && (!viewConfig || typeof viewConfig !== 'object' || Array.isArray(viewConfig)))) {
    mutate();
    return [];
  }
  const hadPositions = stored !== undefined;
  const vc = (viewConfig ?? {}) as Record<string, unknown>;
  vc.positions = { ...(stored ?? {}), ...injected };
  parsed.viewConfig = vc;

  mutate();

  const after = parsedPositions(parsed);
  if (!after) return [];
  // The folded positions the edit left in place; the rest is the edit's own layout.
  const untouched = names.filter((n) => after[n] === injected[n]);
  const own = Object.fromEntries(Object.entries(after).filter(([n]) => !untouched.includes(n)));
  const layoutChanged = !samePositions(own, parsedPositions(before) ?? {})
    || parsedMemberNames(before).join('\n') !== parsedMemberNames(parsed).join('\n');
  if (!layoutChanged) {
    for (const n of untouched) delete after[n];
    const vcAfter = parsed.viewConfig as Record<string, unknown>;
    if (!hadPositions && Object.keys(after).length === 0) delete vcAfter.positions;
    if (!hadViewConfig && Object.keys(vcAfter).length === 0) delete parsed.viewConfig;
    return [];
  }
  const membersAfter = new Set(parsedMemberNames(parsed).map(keyOf));
  for (const n of untouched) if (!membersAfter.has(keyOf(n))) delete after[n];
  return names.filter((n) => after[n] !== undefined);
}

/**
 * The model name to suggest when a new model's name is taken but the user
 * wants a table of that name in this domain's layer: `{layer}_{name}`, the
 * dbt convention, with the alias carrying the table name.
 */
function sameTableName(name: string, domainPath: string): string {
  const layer = tableFolderForSubjectArea(domainPath).toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return layer ? `${layer}_${name}` : `${name}_2`;
}

/**
 * Thrown by an `applySubjectAreaEdit` mutator to abort without an edit. The mutator
 * has already reported the reason to the webview (or decided the request is a
 * silent no-op), so `applySubjectAreaEdit` swallows it and returns `false`.
 */
class EditAborted extends Error {
  constructor() {
    super('edit aborted');
    this.name = 'EditAborted';
  }
}

/**
 * A refusal the user is told about in plain words — a file open with unsaved
 * edits, a relationship edit the planner turns down. Not a failure: usage
 * telemetry counts only the throws that are not one of these.
 */
class EditRefused extends Error {
  constructor(
    message: string,
    /** Made from a DBML writer's overlap refusal (`DbmlEditRefused.reason`): a writer bug, counted as ours. */
    readonly overlap = false,
  ) {
    super(message);
    this.name = 'EditRefused';
  }
}

/** What an edit VS Code did not apply says when the caller gives no label of its own (§5.3 step 7). */
const EDIT_NOT_APPLIED_MESSAGE = 'The edit could not be applied; nothing was changed.';

/** A refusal the user was told about in plain words, which usage telemetry does not count as a failure. */
function isExplainedRefusal(err: unknown): boolean {
  return err instanceof EditRefused || err instanceof RelationshipsRewriteRefused || err instanceof DuplicateKeyWriteRefused
    || err instanceof TableNamingWriteRefused || err instanceof DbmlTableWriteRefused || err instanceof DbmlEditRefused
    || err instanceof UnsavedFilesRefused;
}

/**
 * Whether a handler failure's own words were written for the user, so its
 * toast shows them (#319): a refusal, a problem in the diagram file, and
 * two failures that name what in the project stopped the edit (a bare name
 * two tables share, a table file with a mistake in it). The last two keep
 * their telemetry as it was; this decides the words only. A missing
 * manifest.json is not among them: `loadManifest` never throws it (it
 * answers with an empty manifest), and its message holds an absolute path.
 */
function saysItself(err: unknown): boolean {
  return isExplainedRefusal(err) || isUserFileProblem(err)
    || err instanceof AmbiguousTableName || err instanceof TableDbmlError;
}

/**
 * A DBML writer refused its own overlapping edits (core's `refuseOverlaps`):
 * the user is told as for any refusal, but usage telemetry counts it as ours
 * (`dbmlWriteOverlap`, B12).
 */
function isDbmlWriteOverlap(err: unknown): boolean {
  return (err instanceof DbmlEditRefused && err.reason === 'overlap') || (err instanceof EditRefused && err.overlap);
}

/**
 * #417: the write class of a failure the user's environment caused (a folder
 * ERD Studio may not write, a read-only file or mount, a full disk), by the
 * same rule as the toast (`handlerFailureMessage`): only while the edit had
 * not been applied. Undefined for anything else.
 */
function canvasWriteRefusal(err: unknown): 'writeFailedPermission' | 'writeFailedDiskFull' | undefined {
  if (editFailureTag(err)?.applied === true) return undefined;
  const feature = writeFailureFeature(err);
  return feature === 'writeFailedPermission' || feature === 'writeFailedDiskFull' ? feature : undefined;
}

/**
 * Usage telemetry for a canvas handler that failed (B12), once per error
 * (`telemetryOnce`): the boundary and a handler's own catch may both see it.
 * Fixed keys from the message type's group (and, for a model handler, the
 * message type: #417); never the error's text.
 */
function recordHandlerFailure(group: HandlerGroup, err: unknown, type?: string): void {
  if (wasRecorded(err)) return;
  markRecorded(err);
  // Where the edit had got to (#319); none for a throw outside the edit pipeline.
  const tag = editFailureTag(err);
  const write = canvasWriteRefusal(err);
  const keys = handlerFailureKeys(group, {
    // The sample-rows safety net is told in its own words, but it is ours: counted as a failure (#409).
    explained: isExplainedRefusal(err) && !isSampleRowsRefusal(err),
    overlap: isDbmlWriteOverlap(err),
    userFile: isUserFileProblem(err),
    ...(tag ? { stage: tag.stage, ...(tag.storage ? { storage: tag.storage } : {}) } : {}),
    ...(write ? { write } : {}),
    ...(type !== undefined ? { type } : {}),
  });
  for (const code of keys.errors) telemetry.error(code);
  for (const feature of keys.features) telemetry.feature(feature);
}

/**
 * Log a canvas handler failure at the level its telemetry counts it: a
 * refusal the user was told about in plain words, a diagram file the user
 * or an assistant broke, or a write the environment refused (#417), is a
 * warning, so the B19 catch-all (`loggedError*`) does not count it as ours
 * either. Everything else, including a DBML writer overlap, stays an error.
 */
function logHandlerFailure(line: string, err: unknown): void {
  const theirs = !isDbmlWriteOverlap(err) && !isSampleRowsRefusal(err)
    && (isExplainedRefusal(err) || isUserFileProblem(err) || canvasWriteRefusal(err) !== undefined);
  if (theirs) log.warn(line);
  else log.error(line);
}

import {
  isValidCardinality,
  isValidRelationshipRole,
  isValidKeyType,
  isValidTableRole,
  isValidStage,
  validateColumnDef as validateColumnDefPayload,
  validateColumnDefs,
  validateSchemaFolderPayload,
  validateRequestNewRelationshipFilesPayload,
  validateTableName,
  validateModelAliasPayload,
  validateMetaPayload,
  validateOpenFieldsFilePayload,
  validateRationalePayload,
  validateAnnotationPositions,
  validateAddModelsFromDbtPayload,
  validateAddExistingModelsPayload,
  validateDropTablesPayload,
  validateCanvasFramePayload,
  validateDragReleasePayload,
  validateCanvasPaintedPayload,
  validateReadyTiming,
  validateDropShownPayload,
  validateOpenModelFilePayload,
  validateGoToTablePayload,
  validateTableActionPayload,
  validateCopyDbtCommandPayload,
  validateLayoutFinishedPayload,
  validateWebviewErrorPayload,
  validateCrashFallbackPayload,
  validateViewFilePayload,
  validateExtraPairs,
  validateMarkKey,
  validateAddExistingModelPayload,
  validateNoRelationshipsFile,
  validateRelationshipEnds,
  validateRelationshipsFileChoice,
  validateDismissManifestHintPayload,
  validateImportEmbeddedTablesPayload,
  validateAddDiagramLayerPayload,
  validateOpenNotedFilePayload,
  validateAddRelationshipsImportsPayload,
  validateReloadFromDiskPayload,
  validateExportDiagramPayload,
  validateConvertProjectToDbmlPayload,
  validateGuidePayload,
  validateAnnotationUpdate,
  validateTableNameSafety,
  validateNewDbmlTableName,
  validatePoint,
  validatePositions,
  validateUnsavedPositionsFlag,
  validateAnalyzeFeedbackPayload,
  validateCopyFeedbackReportPayload,
  validateOpenFeedbackLinkPayload,
  validateRequestFeedbackContextPayload,
  validateSetFeedbackProviderPayload,
  validateSetLineStylePayload,
  validateSetTableSubtitlePayload,
  validateSubmitFeedbackPayload,
  type AnnotationPositionPayload,
  validateRemovalId,
  validateApplyCompareChangesPayload,
  validateRequestDbtChangesPayload,
  validateRemoveColumnsPayload,
  validateRemoveItemsPayload,
  validateUpdateColumnsPayload,
} from './payloadValidation';
import { sameName } from '../types/naming';
import { affectsLineStyle, readLineStyle, writeLineStyle } from './lineStyleSetting';
import { TABLE_SUBTITLE_WORKSPACE_NOTE, affectsTableSubtitle, readTableSubtitle, writeTableSubtitle } from './tableSubtitleSetting';
import { dropGridPositions, tableFilesOfDroppedUris, tablesOfDroppedUris } from '../services/tableDrop';
import { isSampleRowsRefusal, refusalLocation } from '../services/newSubjectAreaWriter';
import { isNoTableError } from '../services/tableFileNoTable';
import { ADD_EXISTING_TABLES_LABEL } from '../types/canvasLabels';

/** A parsed domain file's `logical.relationships`, as a list the rename helpers can rewrite in place. */
function stageRelationships(parsed: Record<string, unknown>): Array<Record<string, unknown>> {
  const logical = parsed.logical as Record<string, unknown> | undefined;
  return logical && Array.isArray(logical.relationships) ? logical.relationships as Array<Record<string, unknown>> : [];
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * workspaceState key: the user closed the logical stage's "Run dbt parse" hint
 * (#113). Per workspace, so another project with no manifest still gets it.
 */
export const MANIFEST_HINT_DISMISSED_KEY = 'erdStudio.manifestHintDismissed';

/**
 * workspaceState key: "Don't Ask Again" on the offer to move a project's
 * relationships into the model library (#126). Per workspace.
 */
export const RELATIONSHIP_MOVE_DECLINED_KEY = 'erdStudio.relationshipMoveDeclined';

/**
 * workspaceState key: "Don't Ask Again" on the offer to turn round
 * relationships drawn backwards (#163). Per workspace; the ⚠ stays.
 */
export const RELATIONSHIP_BACKWARDS_DECLINED_KEY = 'erdStudio.relationshipBackwardsDeclined';

/**
 * workspaceState key: "Don't Ask Again" on the offer to move the project to
 * the new file naming (#182). Per workspace, like #126's and #163's.
 */
export const NAMING_MIGRATION_DECLINED_KEY = 'erdStudio.namingMigrationDeclined';

/**
 * workspaceState key: "Don't Ask Again" on the offer to convert the project
 * to DBML (native DBML storage, §6.4). Per workspace.
 */
export const DBML_CONVERSION_DECLINED_KEY = 'erdStudio.dbmlConversionDeclined';

/**
 * workspaceState key: "Don't Ask Again" on the offer to review suggested
 * relationships after an import. Per workspace, like the offers above; the
 * command stays.
 */
export const RELATIONSHIP_SUGGESTIONS_DECLINED_KEY = 'erdStudio.relationshipSuggestionsDeclined';

/** How long outside changes to table files are collected into one canvas refresh. */
export const TABLE_REFRESH_BATCH_MS = 150;

/** How long a relationship reveal waits for its canvas to load (a large diagram can take a few seconds). */
export const PENDING_REVEAL_MS = 60_000;

/** How long a Table Library drag is remembered for a drop that brings no table file. */
export const PENDING_LIBRARY_DRAG_MS = 60_000;

/**
 * Whether a canvas's `afterDrag` drop (the webview saw a Table Library drag
 * end over it; no drop event arrived) adds the remembered drag: it is still
 * waiting (no drop, row drop or missed-drop add used it), fresh
 * ({@link PENDING_LIBRARY_DRAG_MS}), and the canvas was on screen when the
 * drag started and still is.
 */
export function afterDragLands(
  pending: { at: number; onScreen?: ReadonlySet<string> } | undefined,
  panelKey: string,
  visibleNow: boolean,
  now: number,
): boolean {
  if (!pending || !visibleNow) return false;
  if (now < pending.at || now - pending.at > PENDING_LIBRARY_DRAG_MS) return false;
  return pending.onScreen?.has(panelKey) === true;
}

/** A Compare button whose difference has gone since: nobody's mistake. */
export const COMPARE_NOTHING_TO_CHANGE_MESSAGE =
  'Nothing to change: your design and dbt already agree on that.';

/** A Compare button when the host no longer holds the comparison the panel shows (#419). */
export const COMPARE_GONE_MESSAGE =
  'This comparison is no longer loaded, so nothing was changed. Close it, then choose Compare with dbt again.';

/** A Compare button on a diagram that keeps its tables inside its own file (schema v4). */
const COMPARE_NEEDS_LIBRARY_MESSAGE =
  'Changing the design from Compare needs the central Table Library. Run "ERD Studio: Migrate Subject Areas to the Central Table Library" first.';

/** globalState key: the assistant Compare last wrote a request for. */
const COMPARE_ASSISTANT_KEY = 'erdStudio.compareAssistant';

/** The answer to a drop on the canvas that names no table. */
export const DROP_TABLES_NOTHING_MESSAGE =
  'ERD Studio: Hold Shift and drop a table from the Table Library, or a table file from the Explorer, onto the diagram.';

/**
 * The answer to a drop (or Add to Diagram…) of tables that are all on the
 * diagram already (they are selected instead): a notice on that canvas
 * (`canvasNotice`), where the user is looking.
 */
export function alreadyOnDiagramMessage(tables: readonly string[]): string {
  return tables.length === 1
    ? `"${tables[0]}" is already on this diagram.`
    : `These ${tables.length} tables are already on this diagram.`;
}

/** "Already on this diagram: a, b and 3 more." — the tables of a mixed add that were there already. */
export function alreadyOnDiagramList(tables: readonly string[]): string {
  const more = tables.length > 5 ? ` and ${tables.length - 5} more` : '';
  return `Already on this diagram: ${tables.slice(0, 5).join(', ')}${more}.`;
}

/** The canvas notice for an add of some tables where the others were there already. */
export function addedWithAlreadyMessage(added: number, already: readonly string[]): string {
  return `Added ${added} table${added === 1 ? '' : 's'}. ${alreadyOnDiagramList(already)}`;
}

/** How long the status bar says where a new relationship was saved. */
export const RELATIONSHIP_SAVED_STATUS_MS = 8000;

/** "ERD Studio: Relationship saved in .erd-studio/gold/relationships/finance.dbml (line 7)". */
export function relationshipSavedMessage(file: string, line: number): string {
  return `ERD Studio: Relationship saved in ${file} (line ${line})`;
}
/** The Convert offer's dialog (§6.4): its title and its two buttons (VS Code adds Cancel, which is Not Now). */
export const DBML_CONVERSION_OFFER_TITLE = 'Convert this project to DBML?';
export const DBML_CONVERSION_OFFER_CONVERT = 'Convert…';
export const DBML_CONVERSION_OFFER_DECLINE = "Don't Ask Again";

/** The setting that turns the Convert offer off everywhere (`erdStudio.dbml.offerConvert`, default on). */
export const DBML_OFFER_CONVERT_SETTING = 'dbml.offerConvert';

/**
 * The Convert offer's explanation (§6.4): converting is optional, and what a
 * converted project needs from everyone who opens it. `files` is how many
 * YAML/JSON files a mixed project still has.
 */
export function dbmlConversionOfferDetail(storage: 'yaml' | 'mixed', files: number): string {
  if (storage === 'mixed') {
    return `Your project keeps working as it is — converting is optional. It is stored as DBML, but ${files} file${files === 1 ? ' is' : 's are'} ` +
      'YAML or JSON (probably written by an AI helper set up with an older ERD Studio, or by a teammate on one). Convert them to DBML? (You\'ll see the full list first.)';
  }
  return 'Your project keeps working as YAML and JSON — converting is optional. ERD Studio can store it as DBML instead, an open format. ' +
    'Afterwards, everyone who opens it needs ERD Studio 2.0 or later. ' +
    "Convert now? (You'll see the full list of changes first.)";
}

/** What the canvas needs to offer Convert Project to DBML (§6.4), wired by the extension. */
interface DbmlConversionHooks {
  /** What there is to convert, from the file listing alone (no plan: that waits until the user asks). */
  candidates: () => DbmlConversionCandidates;
  /** Run the command, with its own modal; true when it converted. */
  run: () => Promise<boolean>;
  /** The last run was refused or left only files to fix, and nothing changed since: offering would lead nowhere. */
  goesNowhere?: () => boolean;
}

/** What the canvas needs to offer the naming migration (#182), wired by the extension. */
interface NamingMigrationHooks {
  /** The migration's plan for the project as it is on disk. */
  plan: () => NamingMigrationPlan;
  /** The project's naming (`projectNamingOf`). */
  naming: () => ProjectNaming;
  /** Run the migration command, with its own dialog; true when it migrated. */
  run: () => Promise<boolean>;
  /** This extension's version, for the teammates sentence. */
  version: string;
}

/** A backwards group as the turn-round offer matches it again after the toast (#163): its links and cardinality. */
function backwardsGroupId(members: readonly Relationship[]): string {
  return `${members[0]?.cardinality}\u0002${members.map(linkKey).sort().join('\u0001')}`;
}

/** **ERD Studio: Reload Diagrams from Disk** (registered in `extension.ts`). */
export const RELOAD_FROM_DISK_COMMAND = 'erdStudio.reloadFromDisk';

/** What changed, in the words of a `refreshFailed` note. */
const REFRESH_KIND_WORDS: Readonly<Record<RefreshKind, string>> = {
  Table: 'a table or relationships file',
  Diagram: 'a diagram file',
  Layers: 'layers.json or fields.yml',
  Manifest: 'the dbt manifest',
  Catalog: 'the dbt catalog',
  DbtYml: 'a dbt file',
};

/** The note for a redraw that failed inside ERD Studio: the picture may be old, and here is how to get a fresh one. */
export function refreshFailedNote(kind: RefreshKind): FileNote {
  return {
    code: 'refreshFailed',
    message: `ERD Studio could not redraw after a change to ${REFRESH_KIND_WORDS[kind]}. This diagram may be out of date. `
      + 'The problem is in ERD Studio, not in your files.',
    action: 'reloadFromDisk',
  };
}

/** Buttons on the canvas's file and project warnings (#205). */
export const OPEN_AS_TEXT_BUTTON = 'Open as Text';
export const SELECT_DBT_PROJECT_BUTTON = 'Select dbt Project…';
export const OPEN_BOTH_FILES_BUTTON = 'Open Both Files';
/** The button that declares tables imported under one spelling in their schema folders' schemas. */
export const QUALIFY_TABLES_BUTTON = 'Qualify Tables';

/** Open the copy that is used and, beside it, the copy that is ignored. */
async function openBothFiles(used: string, ignored: string): Promise<void> {
  await vscode.window.showTextDocument(vscode.Uri.file(used), { preview: false });
  await vscode.window.showTextDocument(vscode.Uri.file(ignored), { preview: false, viewColumn: vscode.ViewColumn.Beside });
}

/** What {@link SemanticEditorProvider.onDidWriteSubjectArea} says about a write. */
export interface SubjectAreaWriteEvent {
  uri: vscode.Uri;
  /** True when a logical-models/*.yml file was created or deleted. */
  modelLibraryChanged: boolean;
  /**
   * True when the write changed only the layout (table positions, sticky-note
   * boxes): nothing either sidebar tree shows, so listeners skip their
   * refreshes. Absent means anything may have changed.
   */
  layoutOnly?: boolean;
}

/** Error posted to the webview when a mutation is attempted while viewing the physical stage. */
export const PHYSICAL_READ_ONLY_MESSAGE = 'Physical stage is read-only. Switch to the Logical stage to make changes.';


/**
 * Usage telemetry: which kind of canvas edit each webview message asks for.
 * Counted once per accepted request (after the physical-stage guard), whether
 * or not the edit then changes anything.
 */
const EDIT_FEATURES: Partial<Record<string, TelemetryFeature>> = {
  addModel: 'editModel',
  addExistingModel: 'editModel',
  addExistingModels: 'editModel',
  addModelsFromDbt: 'editModel',
  renameModel: 'editModel',
  removeModel: 'editModel',
  removeModels: 'editModel',
  addColumn: 'editColumn',
  removeColumn: 'editColumn',
  updateColumn: 'editColumn',
  reorderColumns: 'editColumn',
  toggleColumnKey: 'editKey',
  removeColumns: 'editColumn',
  updateColumns: 'editColumn',
  // Compare's buttons: mostly columns and their types (`compareApplied` counts the saved ones apart).
  applyCompareChanges: 'editColumn',
  updateModelDescription: 'editDetails',
  updateModelGrain: 'editDetails',
  updateModelAlias: 'editDetails',
  updateModelRole: 'editDetails',
  updateModelRationale: 'editDetails',
  updateMeta: 'editDetails',
  addRelationship: 'editRelationship',
  updateRelationship: 'editRelationship',
  editRelationship: 'editRelationship',
  removeRelationship: 'editRelationship',
  removeRelationships: 'editRelationship',
  updatePositions: 'editLayout',
  addAnnotation: 'editAnnotation',
  updateAnnotation: 'editAnnotation',
  removeAnnotation: 'editAnnotation',
  removeAnnotations: 'editAnnotation',
  removeItems: 'editModel',
  undoRemoval: 'editUndo',
  undo: 'editUndo',
  redo: 'editUndo',
};

/** How long VS Code's own undo/redo has to finish rewinding every document of the step. */
const NATIVE_UNDO_SETTLE_MS = 50;

/** How long a burst of saves (Save All) is gathered before the open canvases are settled once. */
const SAVED_RELATIONSHIPS_SETTLE_MS = 100;

/**
 * The brief note after ERD Studio added relationships imports to a diagram
 * by itself, because a relationships file was saved in this window. `files`
 * are paths inside the ERD Studio folder, as the strip names them.
 */
export function importsAddedMessage(files: readonly string[]): string {
  if (files.length <= 1) return `Added ${files[0] ?? 'a relationships file'} to this diagram so its relationships are drawn.`;
  const list = `${files.slice(0, -1).join(', ')} and ${files[files.length - 1]}`;
  return `Added ${list} to this diagram so their relationships are drawn.`;
}

/** What an open's first `loading` messages said (`postLoading`): the table count, and whether the dbt line is on screen. */
interface OpenLoadingSaid {
  readonly tables?: number;
  readonly readingDbt: boolean;
}

/** A removal the canvas can undo from its toast. */
interface Removal {
  readonly id: number;
  /** How many edits it was: a mixed selection is one per kind. */
  readonly steps: number;
  /** The removed tables whose files are still in the Table Library. */
  readonly files: ReadonlyArray<string | TableId>;
}

export class SemanticEditorProvider implements vscode.CustomTextEditorProvider {
  /**
   * Guard flags to prevent re-sending domain data to the webview when
   * an onDidChangeTextDocument event is triggered by our own WorkspaceEdit.
   * Keyed by document URI to support concurrent edits to multiple open domains.
   */
  private readonly pendingUpdates = new Map<string, boolean>();
  /**
   * Panels a {@link holdRefreshes} hold marked in `pendingUpdates` (not for an
   * edit of their own), and those of them a native undo/redo reached while
   * held: that Cmd+Z is the user's, and is flushed when the hold releases.
   */
  private readonly heldPanels = new Set<string>();
  /**
   * The removal each canvas's toast is offering to undo (`itemsRemoved`),
   * by panel: how many edits it was, and the removed tables whose files can
   * go too. Forgotten on the diagram's next change, whoever makes it.
   */
  private readonly removals = new Map<string, Removal>();
  private lastRemovalId = 0;
  private readonly undoWhileHeld = new Set<string>();
  /** Panels whose toolbar Undo / Redo command is rewinding the documents (it flushes them itself). */
  private readonly toolbarUndoRedo = new Set<string>();
  /** The move-to-library offer is made at most once per session (#126). */
  private relationshipMoveOffered = false;
  /** The naming migration's offer (#182): at most once per session, before the relationship offers. */
  private namingMigrationOffered = false;
  private dbmlConversionOffered = false;
  /** The DBML offer was eligible this session: the naming offer is then never made (§6.4). */
  private dbmlConversionEligible = false;
  private dbmlConversion: DbmlConversionHooks | undefined;
  private namingMigration: NamingMigrationHooks | undefined;
  /**
   * The window session's one prompt (src/services/activationPrompts.ts): the
   * Convert and naming offers claim it, and wait for the next window when an
   * activation prompt already showed. Unset (tests): never gated.
   */
  private sessionPrompts: { claim(kind: SessionPromptKind): boolean } | undefined;
  private relationshipBackwardsOffered = false;
  /** Each document's logical relationships flagged `keysContradict` when its canvas last loaded (#163). */
  private readonly backwardsDrawn = new Map<string, DisplayRelationship[]>();

  /**
   * The last load failure posted to each panel, so an error the user is
   * already looking at is not re-posted by every refresh that re-reads the
   * same broken file. Cleared whenever a payload gets through.
   */
  private readonly lastLoadError = new Map<string, string>();

  /**
   * The `sendSubjectAreaData` calls running now, any panel, open or refresh
   * (#371). Each is marked `overlapped` when another ran beside it at any
   * point: a step is timed by wall clock across its awaits, so overlapping
   * loads charge each other's work (one's synchronous schema yml walk) to
   * whatever step the other was awaiting, and their step times are dropped.
   */
  private readonly loadsInFlight = new Set<{ overlapped: boolean }>();

  /**
   * logical-models/*.yml file paths this provider wrote through a
   * WorkspaceEdit, keyed by domain document URI. An undo/redo flushes ONLY
   * these documents — a model file the user is hand-editing in another tab is
   * never force-saved on their behalf.
   */
  private readonly editedTablePaths = new Map<string, Set<string>>();
  /**
   * Table files a canvas's own Delete Table File deleted, keyed like
   * `editedTablePaths`: Cmd+Z there brings them back with no text event, so
   * a rewind that left the diagram's text as it was still redraws (#274).
   */
  private readonly deletedTablePaths = new Map<string, Set<string>>();
  /** When a canvas's undo or redo was last flushed (#329: the files it brought back or removed are not an outside change). */
  private undoRedoFlushedAt: number | undefined;

  /** Tables changed outside ERD Studio, waiting for one batched canvas refresh (see queueTableRefresh). */
  private readonly queuedTableRefresh = new Set<string>();
  private tableRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  /** Per webview: the log lines its Send Feedback dialog last previewed (the only ones a report may carry). */
  private readonly feedbackLogShown = new WeakMap<vscode.Webview, string[]>();

  /** Per panel: the pending flush after VS Code's own undo/redo (see scheduleNativeUndoFlush). */
  private readonly nativeUndoTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Times each table drop from the moment the host learns of it to the
   * canvas painting the table (`src/services/dropTiming.ts`): one line in the
   * ERD Studio log per drop, and fixed usage-telemetry keys.
   */
  private readonly dropTimer = new DropTimer({
    now: () => performance.now(),
    samePath: (a, b) => samePath(a, b),
    report: (summary) => this.reportDrop(summary),
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      (handle as { unref?: () => void }).unref?.();
      return handle;
    },
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });

  /** The background read of the table library (extension.ts), told about foreground work so it steps aside. */
  private libraryWarmUp: { noteForegroundWork(): void } | undefined;
  /** Delay before a canvas open's relationship survey; tests set 0. */
  relationshipSurveyDelayMs = RELATIONSHIP_SURVEY_DELAY_MS;
  /** Delay before a DBML canvas's edit warm-up ({@link scheduleEditWarmUp}); tests set 0. */
  editWarmUpDelayMs = EDIT_WARM_UP_DELAY_MS;
  /** How long an open's prefetch waits with no file read before it reads in this thread (`PREFETCH_STALL_MS`; tests shorten it). */
  prefetchStallMs = PREFETCH_STALL_MS;

  /** `{layer}/{domain}\0{ignored file}` pairs already warned about this session. */
  private readonly duplicateWarningsShown = new Set<string>();
  /** Open holds from {@link holdRefreshes}; while above 0, outside refreshes and the duplicate warning wait. */
  private refreshHolds = 0;
  /** Canvas refreshes asked for while held, and so not made: a hold's release says whether any were. */
  private droppedRefreshes = 0;

  /**
   * Fires after this provider has written a domain file (and any model files)
   * to disk. Those writes are recorded as own writes, so the file watchers
   * deliberately ignore them — extension.ts listens here instead to refresh
   * the domain tree, the model library view and the context keys.
   */
  private readonly _onDidWriteSubjectArea = new vscode.EventEmitter<SubjectAreaWriteEvent>();

  /** @see _onDidWriteSubjectArea */
  readonly onDidWriteSubjectArea = this._onDidWriteSubjectArea.event;

  /**
   * Report tracking, injected after construction so the five existing
   * constructor call sites stay untouched. Undefined until `activate()` has
   * built the service (and always undefined with no dbt project), so every use
   * must null-check.
   */
  private reportTracking: ReportTrackingService | undefined;

  /** @see reportTracking */
  setReportTracking(tracking: ReportTrackingService | undefined): void {
    this.reportTracking = tracking;
  }

  /**
   * The `target/catalog.json` reader, injected after construction for the same
   * reason as {@link reportTracking}. Undefined is a NORMAL state — a provider
   * built without it (every test, and any window with no dbt project) simply
   * derives the physical stage from yml and manifest, exactly as before.
   */
  private catalogService: CatalogService | undefined;

  /** @see catalogService */
  setCatalogService(catalogService: CatalogService | undefined): void {
    this.catalogService = catalogService;
  }

  /**
   * Logical-only mode: the open root has no dbt_project.yml, so there is no
   * Physical stage to show or compare against. Set once by activate(), same
   * pattern as the other setters. While true, every logical payload carries
   * `logicalOnly: true`, a physical switch is answered with the logical stage,
   * a Diff request is answered with no report, and Add Tables from dbt
   * explains itself instead of listing models.
   */
  private logicalOnly = false;

  /** @see logicalOnly */
  setLogicalOnly(logicalOnly: boolean): void {
    this.logicalOnly = logicalOnly;
  }

  /** `{ logicalOnly: true }` for a logical payload in logical-only mode, else nothing (absent = Physical available). */
  private logicalOnlyFlag(): { logicalOnly?: true } {
    return this.logicalOnly ? { logicalOnly: true } : {};
  }

  /**
   * Load the warehouse catalog, if a reader was injected and an artifact exists.
   *
   * Always resolves — `CatalogService.loadCatalog()` degrades to undefined on
   * every failure, and `buildPhysicalSubjectArea()` treats undefined as "no catalog".
   */
  private async loadCatalog(): Promise<CatalogData | undefined> {
    return this.catalogService?.loadCatalog(this.workspaceRoot);
  }

  /**
   * Serialization queue for document mutations. Ensures concurrent messages
   * (e.g. updateColumn + updatePositions) are processed sequentially so each
   * handler reads the latest document text rather than clobbering each other.
   * Keyed by document URI to allow independent queues for different files.
   */
  private readonly editQueues = new Map<string, Promise<void>>();

  /**
   * Enqueue a mutation so it runs after any pending mutation for the same
   * document completes. Returns a promise that resolves when `fn` finishes.
   */
  private queueEdit(documentUri: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.editQueues.get(documentUri) ?? Promise.resolve();
    const next = prev.then(() => fn(), () => fn());
    this.editQueues.set(documentUri, next);
    this.editQueueSeq.set(documentUri, (this.editQueueSeq.get(documentUri) ?? 0) + 1);
    return next;
  }

  /** Per panel: how many edits were ever queued (to tell whether a waiting batch is still the last one). */
  private readonly editQueueSeq = new Map<string, number>();

  /**
   * Per panel: the `updatePositions` batch that is queued and has not started
   * yet, with the queue position it was given ({@link queuePositions}).
   */
  private readonly waitingPositions = new Map<string, {
    seq: number;
    positions: Record<string, { x: number; y: number }>;
    annotations: Map<string, AnnotationPositionPayload>;
    done: Promise<void>;
  }>();

  /**
   * Queue an `updatePositions`, folding it into the batch already waiting
   * for this panel when that batch is still the last thing queued: the
   * positions merge (the later message wins for a table or note both moved),
   * one edit is written and both senders resolve when it lands. While the
   * host is busy, drags that pile up are saved once instead of one save
   * (and one layout file write) each. A batch that has started, or one with
   * another edit queued after it, is never joined, so edits stay in order.
   * Folded drags are one undo step (they reach the file as one edit).
   */
  private queuePositions(
    panelKey: string,
    run: (positions: Record<string, { x: number; y: number }>, annotations: AnnotationPositionPayload[]) => Promise<void>,
    positions: Record<string, { x: number; y: number }>,
    annotations: AnnotationPositionPayload[],
  ): Promise<void> {
    const waiting = this.waitingPositions.get(panelKey);
    if (waiting && waiting.seq === this.editQueueSeq.get(panelKey)) {
      Object.assign(waiting.positions, positions);
      for (const a of annotations) waiting.annotations.set(a.id, a);
      return waiting.done;
    }
    const batch = {
      seq: 0,
      positions: { ...positions },
      annotations: new Map(annotations.map((a) => [a.id, a] as const)),
      done: Promise.resolve(),
    };
    batch.done = this.queueEdit(panelKey, () => {
      // Started: a later message queues a batch of its own.
      if (this.waitingPositions.get(panelKey) === batch) this.waitingPositions.delete(panelKey);
      return run(batch.positions, [...batch.annotations.values()]);
    });
    batch.seq = this.editQueueSeq.get(panelKey) ?? 0;
    this.waitingPositions.set(panelKey, batch);
    return batch.done;
  }

  /**
   * Track all open webview panels by document URI.
   * Used by refreshAllOpenSubjectAreas() to update all editors when manifest changes.
   * activeStage tracks which stage the webview is currently displaying.
   */
  private readonly openPanels = new Map<
    string,
    {
      document: vscode.TextDocument;
      webview: vscode.Webview;
      activeStage: Stage;
      /** The tab's panel, to tell a canvas VS Code closed without its dispose reaching us (see {@link panelIsGone}). */
      panel?: vscode.WebviewPanel;
      /** The report of the comparison on screen (Compare's buttons act on it). */
      lastDiscrepancyReport?: DiscrepancyReport | null;
      /** What the last comparison knew of tables two schema folders share (`tableIdsOf`, `dbtModelNamesOf`), by lower-case reference. */
      lastDiscrepancyTables?: { ids: ReadonlyMap<string, TableId>; dbtModels: ReadonlyMap<string, string | null> };
      /** The target stage of the comparison on screen: every redraw of the canvas works it out again. */
      lastCompareAgainst?: Stage;
      /**
       * Bumped by every Compare toggle and every stage change: a comparison
       * still loading when it moves on is dropped, not cached or posted.
       */
      compareRequest?: number;
      /** The webview answered `ready` with its diagram: a reveal can be posted now. */
      loaded?: boolean;
      /**
       * The page crashed while rendering and shows the crash screen (a render
       * `webviewError` or a `crashFallback` arrived; cleared by its next
       * `ready`): Send Feedback must not be routed to its dead dialog.
       */
      crashed?: boolean;
      /**
       * The "not shown" notes last worked out for this canvas from its files
       * ({@link sendFilesNotShown}); the notes below are added in front when posted.
       */
      fileNotes?: FileNote[];
      /** The diagram's own file stopped reading over this live canvas: the note that says so until it reads again. */
      staleNote?: FileNote;
      /** The diagram's document could not be saved, so the canvas (drawn from disk) is not showing its text. */
      saveFailed?: boolean;
      /**
       * The tables this canvas was last drawn with, and what the library files
       * it was drawn from looked like on disk then ({@link filesSignatureOf}).
       */
      drawnFrom?: { members: readonly string[]; signature: string };
      /** The diagram file's signature the canvas was last re-read for because its document was not following the disk. */
      resyncedFor?: string;
      /**
       * Where this canvas draws the tables its diagram stores no position for
       * ({@link placeUnstoredTables}): replaced by every payload, so it only
       * ever names members the file left unplaced at the last draw. Written by
       * nothing that opens or refreshes; the first user edit that writes the
       * layout saves them with it ({@link foldUnstoredPositions}).
       * `laidOut`: they are the webview's first-open ELK layout (an
       * `updatePositions` with `unsaved`), for the tables in `members`.
       */
      unstoredPositions?: { positions: Record<string, NodePosition>; members: string; laidOut?: true };
      /**
       * This canvas's next first-open auto layout is the user's own doing (they
       * just created the diagram in this window, or added tables to an empty
       * one): the payload carries `saveLayout`, so the webview saves it.
       * Single-use: cleared once a payload has carried it, by a saved
       * `updatePositions`, or by a load that is not fresh.
       */
      saveAutoLayout?: true;
    }
  >();

  /**
   * Diagrams the user just created in this window through an ERD Studio
   * command ({@link saveFirstLayoutWhenOpened}), by path: their first load's
   * automatic layout is saved, as part of making the file. Taken by that
   * load; one older than {@link PENDING_REVEAL_MS} is dropped.
   */
  private readonly layoutOwed = new Map<string, number>();

  /**
   * Canvases of a file that a later canvas of the same file (opened to the
   * side) replaced in `openPanels`, oldest first, by panel key. When the
   * canvas in the entry closes, the newest of these takes it back, so what
   * it holds (its `unstoredPositions` among them) is not lost.
   */
  private readonly displacedPanels = new Map<string, Array<NonNullable<ReturnType<SemanticEditorProvider['openPanels']['get']>>>>();

  /**
   * Relationship reveals asked for before their canvas had loaded (Open in
   * Diagram on a diagram that is still opening), by diagram path. The `ready`
   * handler posts one once the diagram is on the canvas; one older than
   * {@link PENDING_REVEAL_MS} is dropped, so a canvas that failed to open
   * does not jump to it the next time it is opened by hand.
   */
  private readonly pendingReveals = new Map<string, { target: RevealRelationshipMessage['payload']; at: number }>();

  /**
   * Table reveals (and Add to Diagram…'s adds) asked for before their canvas
   * had loaded, by diagram path; run by the `ready` handler, dropped after
   * {@link PENDING_REVEAL_MS} like {@link pendingReveals}.
   */
  private readonly pendingTableActions = new Map<string, TableAction & { at: number }>();

  /**
   * The last drag that started in the Table Library ({@link noteLibraryDrag}):
   * a drop on a canvas whose DataTransfer names no table file adds these,
   * once, while younger than {@link PENDING_LIBRARY_DRAG_MS}.
   */
  private pendingLibraryDrag: {
    tables: string[];
    files?: string[];
    at: number;
    /** The canvases on screen when the drag started: only one of these may say the drag ended over it (`afterDrag`). */
    onScreen?: ReadonlySet<string>;
  } | undefined;

  /**
   * The last {@link CanvasFrame} a canvas in each editor group reported
   * (`canvasFrame`), by view column: passed with `libraryDragReleased`, so a
   * canvas that has not seen the pointer since it opened (a diagram opened
   * from the sidebar) can still place a glass sidebar drop, when its own
   * measurements all match.
   */
  private readonly canvasFrames = new Map<number, CanvasFrame>();

  /**
   * Webviews whose panel has been disposed. Refresh paths iterate a snapshot
   * of openPanels and may race with disposal, and mutation handlers may finish
   * after the user closes the tab — `post()` drops messages to these instead
   * of calling into a dead webview.
   */
  private readonly disposedWebviews = new WeakSet<vscode.Webview>();
  /** The canvas most recently opened or focused (Run dbt parse's Open Physical view falls back to it). */
  private lastActivePanelKey?: string;

  /**
   * Post a message to a webview, skipping disposed panels and observing the
   * returned promise so a rejection can never surface as an unhandled
   * rejection from a fire-and-forget call site.
   */
  /** Tell a canvas how to draw its lines (`erdStudio.canvas.lineStyle`). */
  private postLineStyle(webview: vscode.Webview): void {
    this.post(webview, { type: 'lineStyle', payload: { lineStyle: readLineStyle() } });
  }

  /** Tell a canvas what the line under each table's name shows (`erdStudio.canvas.tableSubtitle`). */
  private postTableSubtitle(webview: vscode.Webview): void {
    this.post(webview, { type: 'tableSubtitle', payload: { tableSubtitle: readTableSubtitle() } });
  }

  private post(webview: vscode.Webview, message: unknown): void {
    if (this.disposedWebviews.has(webview)) {
      return;
    }
    try {
      void Promise.resolve(webview.postMessage(message)).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`[SemanticEditorProvider] postMessage failed: ${msg}`);
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[SemanticEditorProvider] postMessage threw: ${msg}`);
    }
  }

  /**
   * Wrap a webview message listener so a handler that throws (or rejects)
   * is logged and reported to the webview as an `error` message instead of
   * becoming an unhandled rejection that silently drops the message.
   */
  private withMessageErrorBoundary(
    webview: vscode.Webview,
    listener: (message: unknown) => Promise<void>,
  ): (message: unknown) => Promise<void> {
    return async (message: unknown) => {
      const type = isTypedMessage(message) ? message.type : 'unknown';
      // Every handler, including those with no span of their own (switching to Physical, a sync plan, an
      // add from dbt): the host-lag monitor names the message that held the host. Under TIMED_QUIET_MS
      // it is forgotten, so a run of quick messages never hides the work that did.
      const span = startSpan(canvasLog, `Canvas message "${type}"`, { quietMs: TIMED_QUIET_MS });
      try {
        await listener(message);
        span.end();
      } catch (err) {
        span.end('failed');
        const detail = err instanceof Error ? err.message : String(err);
        recordHandlerFailure(handlerGroupOf(type), err, type);
        logHandlerFailure(`[SemanticEditorProvider] Message "${type}" failed: ${detail}`, err);
        // The message type is ours to read, not the user's: it goes in the log and the report, never the toast (#319).
        this.postHandlerFailure(webview, err, {
          title: 'That action', doing: 'while handling it', outcome: 'it may not have been done',
          reportNote: `Canvas message: ${type}`,
        });
      }
    };
  }

  /**
   * The toast for a handler that failed (#319), one rule for every handler's
   * catch and for the boundary (`handlerFailureMessage`): a refusal or a file
   * problem written for the user is shown as it is; anything else is ours, so
   * the toast never holds the exception's text and offers Send Feedback,
   * whose prefill carries it with its paths redacted.
   */
  private postHandlerFailure(webview: vscode.Webview, err: unknown, words: HandlerFailureWords, kind?: ErrorMessage['payload']['kind']): void {
    const tag = editFailureTag(err);
    const toast = handlerFailureMessage(err, words, {
      explained: saysItself(err),
      ...(tag ? { stage: tag.stage, applied: tag.applied } : {}),
      workspaceRoot: this.workspaceRoot,
      ...(isSampleRowsRefusal(err) ? { ownRefusal: { openFile: this.openableRefusalFile(err) } } : {}),
    });
    this.post(webview, {
      type: 'error',
      payload: {
        message: toast.message,
        ...(kind ? { kind } : {}),
        ...(toast.feedback ? { feedback: toast.feedback } : {}),
        ...(toast.openFile ? { openFile: toast.openFile } : {}),
      },
    });
  }

  /**
   * Where the toast's Open File takes a refusal (#409): its file relative to
   * the workspace folder with `/` (the form `openNotedFile` takes) and its
   * line. Undefined when it names no file, or one outside the ERD Studio
   * folder or the workspace, which `openNotedFile` would refuse.
   */
  private openableRefusalFile(err: DbmlEditRefused): { file: string; line?: number } | undefined {
    const at = refusalLocation(err, this.semanticRootDir());
    return at && this.openableFile(at.filePath, at.line);
  }

  /** `filePath` as a toast's Open File takes it; undefined for one `openNotedFile` would refuse. */
  private openableFile(filePath: string, line?: number): { file: string; line?: number } | undefined {
    const outside = (rel: string): boolean => rel === '' || rel.startsWith('..') || path.isAbsolute(rel);
    const rel = path.relative(this.workspaceRoot, filePath);
    if (outside(path.relative(this.semanticRootDir(), filePath)) || outside(rel)) return undefined;
    return { file: rel.split(path.sep).join('/'), ...(line !== undefined ? { line } : {}) };
  }

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly subjectAreaService: SubjectAreaService,
    private readonly manifestService: ManifestService,
    private readonly ymlParserService: YmlParserService,
    private readonly templateService: TemplateService,
    private readonly layerService: LayerService,
    private readonly workspaceRoot: string,
    private readonly selectorsService: SelectorsService,
    readonly tableLibraryService: import('../services/logicalModelService').TableLibraryService,
    /**
     * Shared with FileWatcherService: every file this provider writes is
     * recorded here so the watcher can tell our own saves apart from an
     * external edit and skip the redundant refresh (which would clear the
     * user's selection).
     */
    private readonly ownWriteTracker: OwnWriteTracker = ownWrites,
  ) {}

  /**
   * The `ready` handler's first answer (`loading`), posted before the
   * diagram is read, then again with its table count — counted from the
   * diagram's own text, no table read — each followed by a turn of the
   * event loop so the message leaves the host before the read blocks it.
   * In a dbt project whose schema yml is not read yet (the window's first
   * open, or after a schema yml change or Refresh Manifest; a manifest-only
   * change after a dbt run leaves the yml warm, so it is not said), the count also carries
   * `reading: 'dbt'`: the open reads dbt's files before the diagram (#371).
   * Returns what it said: the count, and whether the dbt line is on screen.
   */
  private async postLoading(document: vscode.TextDocument, webview: vscode.Webview): Promise<OpenLoadingSaid> {
    this.post(webview, { type: 'loading', payload: {} });
    await yieldToEventLoop();
    let tables: number | undefined;
    try {
      tables = this.subjectAreaService.countSubjectAreaTablesInText(document.getText(), document.uri.fsPath);
    } catch {
      // The read that follows reports what is wrong with the file.
      return { readingDbt: false };
    }
    // `peekYmlData?.()`: test harnesses stub the service without it. Not the
    // manifest's peek: that returns the last good manifest after an invalidate.
    const readingDbt = !this.logicalOnly && this.ymlParserService.peekYmlData?.() === undefined;
    this.post(webview, { type: 'loading', payload: { tables, ...(readingDbt ? { reading: 'dbt' as const } : {}) } });
    await yieldToEventLoop();
    return { tables, readingDbt };
  }

  /**
   * The first load's `loading` message once dbt's files are read, before the
   * diagram is (`sendSubjectAreaData`'s `afterDbtRead`). After a prefetch the
   * files are parsed: "Drawing the diagram" (`step: 'drawing'`), now and not
   * before, so the dbt line showed while dbt's files were read. Without one,
   * the dbt line said comes down (`{ tables }`): the read that follows blocks
   * this thread and can post no step, so the screen shows the spinner, the
   * count and the seconds. Nothing when there is nothing to change.
   */
  private async postDbtRead(webview: vscode.Webview, said: OpenLoadingSaid, prefetched: boolean): Promise<void> {
    if (this.disposedWebviews.has(webview) || (!prefetched && !said.readingDbt)) return;
    const tables = said.tables !== undefined ? { tables: said.tables } : {};
    this.post(webview, { type: 'loading', payload: prefetched ? { ...tables, step: 'drawing' } : tables });
    await yieldToEventLoop();
  }

  // -------------------------------------------------------------------------
  // Parsing a large diagram's files off the host thread before it is read
  // -------------------------------------------------------------------------

  /** The DBML parse pool (`dist/dbmlParseWorker.js`), made on first use; null once known to be unavailable. */
  private parsePool: DbmlParsePool | null | undefined;
  /** Each canvas's prefetch under way, cancelled when the canvas closes. */
  private readonly openPrefetches = new Map<vscode.Webview, ParseCancellation>();

  /** Use `pool` for the opens' prefetch (tests, or a host that shares one pool); null: never prefetch. */
  useParsePool(pool: DbmlParsePool | null): void {
    this.parsePool?.dispose();
    this.parsePool = pool;
  }

  /**
   * The DBML parse pool, next to the extension's own bundle, for any host
   * code that wants library files parsed off the host thread (with
   * `prefetchReadings` from `libraryPrefetch.ts`, then its usual reads).
   * Null (no prefetch) when the worker file is not there (tests, a dev host
   * before a build).
   */
  dbmlParsePool(): DbmlParsePool | null {
    return this.parsePoolOrNull();
  }

  private parsePoolOrNull(): DbmlParsePool | null {
    if (this.parsePool === undefined) {
      const extensionPath = this.context.extensionUri?.fsPath;
      const pool = extensionPath ? new DbmlParsePool({ workerPath: path.join(extensionPath, 'dist', 'dbmlParseWorker.js') }) : undefined;
      this.parsePool = pool && pool.available() ? pool : null;
      if (this.parsePool) this.context.subscriptions?.push({ dispose: () => this.parsePool?.dispose() });
    }
    return this.parsePool;
  }

  /**
   * Before a DBML diagram's first read: parse what the read will parse — its
   * relationships files that may name a member, its tables and the tables at
   * the other end of their own Refs — in worker threads, in parallel, when
   * that is a lot (`prefetchForOpen`), with progress on the canvas
   * (`loading`'s `step`, `done`, `total`, at most every 100 ms). The read
   * that follows is unchanged and now served from the caches; without a
   * pool, for a small diagram or a JSON one, this does nothing. Returns
   * whether it parsed in the pool. Never throws.
   *
   * It runs before dbt's files are read (`sendSubjectAreaData`), so when the
   * dbt line was said it says it again at its end; "Drawing the diagram" is
   * `postDbtRead`'s, once dbt's files are read too.
   */
  private async prefetchOpen(document: vscode.TextDocument, webview: vscode.Webview, said: OpenLoadingSaid): Promise<boolean> {
    const tables = said.tables;
    try {
      if (!this.isDbmlDocument(document) || this.disposedWebviews.has(webview)) return false;
      const pool = this.parsePoolOrNull();
      if (!pool) return false;
      const fsPath = document.uri.fsPath;
      const reading = readDbmlDiagram(document.getText(), fsPath);
      const library = this.tableLibraryService;
      const members = [
        ...(reading.uses ?? []).map((u) => ({ name: u.name, ...(u.resolved.startsWith('../') ? {} : { filePath: library.semanticAbsolute(u.resolved) }) })),
        ...(reading.unlinked ?? []).map((name) => ({ name })),
      ];
      if (members.length === 0) return false;
      const cancellation = new ParseCancellation();
      this.openPrefetches.get(webview)?.cancel();
      this.openPrefetches.set(webview, cancellation);
      let lastStep: PrefetchProgress['step'] | undefined;
      let lastAt = 0;
      let lastDone = -1;
      const report = (progress: PrefetchProgress): void => {
        if (cancellation.cancelled || this.disposedWebviews.has(webview)) return;
        const now = Date.now();
        if (progress.step === lastStep && (progress.done <= lastDone || now - lastAt < 100)) return;
        lastStep = progress.step;
        lastAt = now;
        lastDone = progress.done;
        this.post(webview, { type: 'loading', payload: { ...(tables !== undefined ? { tables } : {}), step: progress.step, done: progress.done, total: progress.total } });
      };
      const started = Date.now();
      let stalled = false;
      const used = await prefetchForOpen(library, pool, members, { cancellation, stallMs: this.prefetchStallMs, onProgress: report, onStall: () => { stalled = true; } });
      if (this.openPrefetches.get(webview) === cancellation) this.openPrefetches.delete(webview);
      if (stalled && !cancellation.cancelled && !this.disposedWebviews.has(webview)) {
        // The workers gave nothing for a long while (a starved or stuck machine): the open stops waiting and
        // reads what is left in this thread. The step comes down (the count, and the dbt line if it was said).
        canvasLog.info(`Stopped waiting for the worker threads after ${elapsedMs(started)} ms with no file read for ${Math.round(this.prefetchStallMs / 1000)} s; reading ${document.uri.fsPath}'s files here`);
        this.post(webview, { type: 'loading', payload: { ...(tables !== undefined ? { tables } : {}), ...(said.readingDbt ? { reading: 'dbt' as const } : {}) } });
        await yieldToEventLoop();
      }
      if (!used || cancellation.cancelled || this.disposedWebviews.has(webview)) return false;
      canvasLog.info(`Read ${document.uri.fsPath}'s files in worker threads in ${elapsedMs(started)} ms`);
      // The files are read; dbt's are next when the dbt line was said: back to it (its own message, not a
      // step's), until postDbtRead says "Drawing the diagram" once they are read.
      if (said.readingDbt) {
        this.post(webview, { type: 'loading', payload: { ...(tables !== undefined ? { tables } : {}), reading: 'dbt' } });
        await yieldToEventLoop();
      }
      return true;
    } catch (err) {
      // The read that follows reads in this thread.
      log.debug(`[SemanticEditorProvider] Prefetch skipped: ${err instanceof Error ? err.name : 'unknown'}`);
      return false;
    }
  }

  /**
   * Start a parse worker while a DBML diagram's page loads, when the library
   * holds at least `PREFETCH_MIN_BYTES` of relationships files (the files an
   * open's prefetch reads first): its start-up (a thread and a cold load of
   * its bundle, about 30 ms here and 150–400 ms on a slow machine) then
   * overlaps the page's load instead of coming before the first parse. On a
   * later turn, so the page's HTML goes out first. Measured on the d365
   * repro: the pooled open about 30 ms quicker here, about 300 ms on a slow
   * stand-in. An unused worker ends after the pool's idle time. Never throws.
   */
  private warmParsePool(document: vscode.TextDocument): void {
    if (!this.isDbmlDocument(document)) return;
    const timer = setTimeout(() => {
      try {
        const pool = this.parsePoolOrNull();
        if (!pool) return;
        const key = this.tableLibraryService.libraryStateKey();
        if (this.relationshipsBytesKnown?.key !== key) {
          let bytes = 0;
          for (const filePath of this.tableLibraryService.listRelationshipsFiles()) {
            try {
              bytes += fs.statSync(filePath).size;
            } catch {
              // Gone: nothing to read.
            }
          }
          this.relationshipsBytesKnown = { key, large: bytes >= PREFETCH_MIN_BYTES };
        }
        if (this.relationshipsBytesKnown.large) pool.warm();
      } catch {
        // The open starts a worker when it needs one.
      }
    }, 0);
    (timer as { unref?: () => void }).unref?.();
  }

  /** Whether the relationships files reach `PREFETCH_MIN_BYTES`, for the library state {@link warmParsePool} last sized them in. */
  private relationshipsBytesKnown: { key: string; large: boolean } | undefined;

  /**
   * Before work that reads the whole DBML library (every relationships file
   * and table file: the relationship survey, the canvas context told apart by
   * identity), parse what is not read yet in the parse pool when it is a lot
   * (`prefetchPlan` over `libraryReadPlan`, largest first), so its reads are
   * served from the caches and no large relationships file is parsed in this
   * thread. Nothing without a pool or below the threshold. Never throws.
   * `priority`: `'background'` (the default) waits, bounded, until no open's
   * or edit's job is left and queues behind them; an edit waiting on the
   * read passes `'open'` and goes ahead of background work.
   */
  private async prefetchWholeLibrary(reason: string, priority: ParsePriority = 'background'): Promise<void> {
    const pool = this.parsePoolOrNull();
    if (!pool) return;
    try {
      // Background work goes after any diagram open's own jobs (bounded): planned then, so it skips what the open just read.
      if (priority === 'background') await waitForOpens(pool);
      await prefetchPlan(this.tableLibraryService, pool, this.tableLibraryService.libraryReadPlan(), { reason, priority });
    } catch (err) {
      // The reads that follow parse in this thread.
      log.debug(`[SemanticEditorProvider] Library prefetch skipped: ${err instanceof Error ? err.name : 'unknown'}`);
    }
  }

  /** Read every Table Library file not read yet into the cache, a slice at a time with a yield between slices. */
  private async warmUnreadTableFiles(): Promise<void> {
    const library = this.tableLibraryService;
    const unread = library.unreadTableFiles();
    while (unread.length > 0) {
      const started = Date.now();
      do library.warmTableFile(unread.shift()!); while (unread.length > 0 && Date.now() - started < 20);
      await yieldToEventLoop();
    }
  }

  /**
   * Before an edit planned against every library table (`libraryTables()`):
   * the files not read yet are read first, in the parse pool for a large
   * library ({@link prefetchWholeLibrary}) and then a slice at a time, so
   * the plan's reads come from the caches and the host is never held for
   * the whole library at once. Opening a small diagram reads only its own
   * tables, so without this the first relationship edit after it compiled
   * every other table file in one go (#397). Changes nothing the plan reads.
   */
  private async warmLibraryForPlan(reason: string): Promise<void> {
    // An edit waits on it: ahead of background reading, beside an open's.
    await this.prefetchWholeLibrary(reason, 'open');
    await this.warmUnreadTableFiles();
  }

  /**
   * Cache the reading of each relationships file an edit just saved, so the
   * redraw and the next edit parse none of them (§2.4 step 9). A large one
   * is read in the parse pool, ahead of any background prefetch, and the
   * redraw waits for it: a 30,000-Ref file is about a third of a second of
   * parsing that no longer holds the host (#397). The worker reads the file
   * as saved (a save participant's change included) and the library takes
   * its reading only if the file has not changed since; anything it did not
   * read is read in this thread, as before.
   */
  private async primeWrittenRelationships(written: readonly string[]): Promise<void> {
    const library = this.tableLibraryService;
    const pool = this.parsePoolOrNull();
    if (pool) {
      const relationshipsFiles = new Set(library.listRelationshipsFiles().map((p) => path.resolve(p)));
      const jobs = written
        .filter((p) => relationshipsFiles.has(path.resolve(p)) && fileSize(p) >= PREFETCH_MIN_BYTES)
        .map((p) => library.relationshipsParseJob(p));
      if (jobs.length > 0) {
        try {
          await prefetchReadings(library, pool, jobs, { priority: 'urgent' });
        } catch {
          // Read below, in this thread.
        }
      }
    }
    library.primeRelationshipsFiles(written);
  }

  /**
   * Answer `requestExistingTables`: read the Table Library files a payload
   * listed by name only (`detailsPending`), a slice at a time so the host
   * stays responsive, then post the Add Existing Table rows in full.
   */
  private async sendExistingTables(document: vscode.TextDocument, webview: vscode.Webview): Promise<void> {
    await this.warmUnreadTableFiles();
    if (this.disposedWebviews.has(webview)) return;
    const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
    const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
    const domain = this.subjectAreaService.getSubjectArea(document.uri.fsPath);
    const memberFiles = this.memberFilesOf(document.uri.fsPath);
    const { existingModels, manifestModels } = this.buildWebviewPayload(
      { models: domain.logical.models }, manifest, ymlData, domain.modelFolder,
      { readAllTables: true, catalog: await this.loadCatalog(), ...(memberFiles ? { memberFiles } : {}) },
    );
    this.post(webview, { type: 'existingTables', payload: { existingModels, manifestModels } });
  }

  /** The repository's CODEOWNERS (read only), for "Reviewed by" in the detail panel. */
  private codeOwners: Pick<CodeOwnersReader, 'ownersOf'> | undefined;

  /** Hand the editor the CODEOWNERS reader the sidebar uses (set once, at activation). */
  useCodeOwners(reader: Pick<CodeOwnersReader, 'ownersOf'>): void {
    this.codeOwners = reader;
  }

  /** Each webview's latest `canvasContext` request: an older one still running posts nothing. */
  private readonly canvasContextRuns = new WeakMap<vscode.Webview, number>();

  /** Stop a `canvasContext` still being worked out: the physical stage gets none. */
  private cancelCanvasContext(webview: vscode.Webview): void {
    this.canvasContextRuns.set(webview, (this.canvasContextRuns.get(webview) ?? 0) + 1);
  }

  /**
   * Post the `canvasContext` for a logical-stage diagram just posted: each
   * table's file and reviewers, and its relationships to tables not on the
   * diagram (`buildCanvasContext`). Runs after the diagram has gone out, so
   * the canvas paints first, and reads no table file a refresh would not:
   * the Refs of every relationships file (DBML: the whole library, not just
   * the diagram's imports) and the own relationships of each YAML table
   * already read (a large YAML library's other tables join as the
   * background warm-up reads them, on the next refresh). Writes nothing;
   * never throws.
   */
  private async sendCanvasContext(...args: Parameters<SemanticEditorProvider['sendCanvasContextNow']>): ReturnType<SemanticEditorProvider['sendCanvasContextNow']> {
    return inSpan(canvasLog, 'Canvas context (related tables and relationships not on the diagram)', () => this.sendCanvasContextNow(...args), { group: 'open' });
  }

  /** {@link sendCanvasContext}, without its span. */
  private async sendCanvasContextNow(webview: vscode.Webview, members: readonly string[], diagramLayer: string | undefined, document?: vscode.TextDocument): Promise<void> {
    const run = (this.canvasContextRuns.get(webview) ?? 0) + 1;
    this.canvasContextRuns.set(webview, run);
    const current = (): boolean => this.canvasContextRuns.get(webview) === run && !this.disposedWebviews.has(webview);
    try {
      await yieldToEventLoop();
      if (!current()) return;
      const library = this.tableLibraryService;
      // Told apart by identity, the context reads the relationships index: every table and relationships file.
      if (document !== undefined && this.schemaScoped() && this.isDbmlDocument(document) && library.dirExists() && this.librarySharesNames()) {
        await this.prefetchWholeLibrary('a canvas whose library has a table name in two schema folders');
        if (!current()) return;
      }
      const labels = new Map(this.layerService.getAllLayers().map((l) => [l.id, l.label || l.id]));
      const labelOf = (layer: string | undefined): string | undefined => (layer === undefined ? undefined : labels.get(layer) ?? layer);
      // One look at the library's listing for every lookup below, not one per table.
      const context = library.withIndexSnapshot(() => {
        // Told apart by identity, a DBML diagram's members are found by their own files (the diagram boundary).
        const scoped = document !== undefined && this.schemaScoped() && this.isDbmlDocument(document) ? this.scopedCanvasContext(document) : undefined;
        if (scoped) {
          return buildCanvasContext({
            members,
            // By identity only where a name is shared (the index reads every table file); else as named, from the Refs alone
            // of the relationships files that may name a member.
            libraryTables: library.dirExists() ? this.knownLibraryRelationships(this.librarySharesNames(), members) : [],
            ...scoped,
            ...(diagramLayer !== undefined ? { diagramLayerLabel: labelOf(diagramLayer) } : {}),
            layerLabelOf: (name) => labelOf(scoped.entryOf(name)?.layer),
            ...(this.codeOwners ? {
              ownersOf: (name: string) => {
                const file = scoped.memberFile(name);
                return file === undefined ? [] : this.codeOwners!.ownersOf(file);
              },
            } : {}),
          });
        }
        // Only the Refs that can name a member matter here (a row needs one end on the diagram), so only
        // the relationships files that may name one are read: never a file of tables this diagram lacks.
        const tables = library.dirExists() ? this.knownLibraryRelationships(false, members) : [];
        const entries = library.listTableFiles();
        const homes = tableHomesOf(entries);
        // A table's file from the listing: a name with no file gets no File line
        // (`resolveTablePath` would name where a new one would go).
        const files = new Map<string, string>();
        for (const e of entries) if (!e.shadowedBy && !files.has(e.name.toLowerCase())) files.set(e.name.toLowerCase(), e.filePath);
        const fileOf = (name: string): string | undefined => files.get(name.toLowerCase());
        return buildCanvasContext({
          members,
          libraryTables: tables,
          fileOf: (name) => {
            const file = fileOf(name);
            return file === undefined ? undefined : projectRelative(this.workspaceRoot, file);
          },
          layerLabelOf: (name) => labelOf(homes.get(name.toLowerCase())?.layer),
          ...(diagramLayer !== undefined ? { diagramLayerLabel: labelOf(diagramLayer) } : {}),
          ...(this.codeOwners ? {
            ownersOf: (name: string) => {
              const file = fileOf(name);
              return file === undefined ? [] : this.codeOwners!.ownersOf(file);
            },
          } : {}),
        });
      });
      if (!current()) return;
      this.post(webview, { type: 'canvasContext', payload: this.fieldsFileHasMistake() ? { ...context, fieldsFileHasMistake: true } : context });
    } catch (err) {
      // The canvas works without it: no File line, no "Not on this diagram" list.
      log.warn(`[SemanticEditorProvider] Canvas context failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // -------------------------------------------------------------------------
  // "Not shown" notes: what the files hold that the canvas is not drawing
  // -------------------------------------------------------------------------

  /** Each webview's latest `filesNotShown` run: an older one still running posts nothing. */
  private readonly filesNotShownRuns = new WeakMap<vscode.Webview, number>();

  /**
   * `.dbml` files saved this session where ERD Studio reads no file, relative
   * to the semantic dir ({@link noteUnreadFile}). Only what the watcher saw
   * being written: a file that has always been there (an export a team keeps
   * in the folder) is `doctor`'s to report, not a note on every canvas.
   */
  private readonly unreadFiles = new Set<string>();

  /** A redraw after a file change failed ({@link noteRefreshFailed}): what changed, until a redraw succeeds. */
  private refreshFailure: RefreshKind | undefined;

  /**
   * Work out and post the "not shown" notes of a logical-stage diagram just
   * posted (`collectFilesNotShown`): after the diagram has gone out, like the
   * canvas context, and from readings the redraw already made (the table
   * files of its members, the relationships files, the diagram's own import
   * drift), so it costs a stat per file. Reads only; never throws.
   */
  private async sendFilesNotShown(...args: Parameters<SemanticEditorProvider['sendFilesNotShownNow']>): ReturnType<SemanticEditorProvider['sendFilesNotShownNow']> {
    return inSpan(canvasLog, 'Files the diagram does not show', () => this.sendFilesNotShownNow(...args), { group: 'open' });
  }

  /** {@link sendFilesNotShown}, without its span. */
  private async sendFilesNotShownNow(webview: vscode.Webview, panelKey: string, document: vscode.TextDocument, members: readonly string[]): Promise<void> {
    const run = (this.filesNotShownRuns.get(webview) ?? 0) + 1;
    this.filesNotShownRuns.set(webview, run);
    const current = (): boolean => this.filesNotShownRuns.get(webview) === run && !this.disposedWebviews.has(webview);
    try {
      await yieldToEventLoop();
      if (!current()) return;
      const entry = this.openPanels.get(panelKey);
      if (!entry || entry.webview !== webview) return;
      entry.fileNotes = this.collectFileNotes(document, members);
      this.postFilesNotShown(panelKey);
    } catch (err) {
      // The canvas works without them; the log and doctor still say everything.
      log.warn(`[SemanticEditorProvider] "Not shown" notes failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The notes of one diagram, from its files as they are on disk now. A
   * YAML/JSON diagram of a YAML project has only fields.yml's (#423): the
   * DBML readings are not looked at there.
   */
  private collectFileNotes(document: vscode.TextDocument, members: readonly string[]): FileNote[] {
    const fsPath = document.uri.fsPath;
    const library = this.tableLibraryService;
    const semanticRoot = this.semanticRootDir();
    const dbmlDiagram = subjectAreaStorageOf(fsPath) === 'dbml';
    const shown = (rel: string): string => projectRelative(this.workspaceRoot, path.join(semanticRoot, ...rel.split('/')));
    const fieldsFile = this.fieldsFileForNotes();
    if (!dbmlDiagram && !this.libraryHoldsDbml()) {
      return collectFilesNotShown({ importDrift: [], canAddImports: false, memberTables: [], relationshipsFiles: [], unreadFiles: [], fieldsFile, shown });
    }
    const semanticRelative = (filePath: string): string => path.relative(semanticRoot, filePath).split(path.sep).join('/');
    return library.withIndexSnapshot(() => {
      let canAddImports = false;
      if (dbmlDiagram) {
        try {
          const file = codecFor(fsPath).parse(document.getText(), this.shownSubjectAreaPath(fsPath));
          canAddImports = file.writable !== false && !file.holdsOwnTables;
        } catch {
          canAddImports = false;
        }
      }
      const memberTables: Array<{ file: string; problems: readonly import('@erd-studio/core').DbmlProblem[] }> = [];
      for (const name of new Set(members.map((m) => m.toLowerCase()))) {
        const found = library.dbmlTableProblems(name);
        if (found && found.problems.length > 0) memberTables.push({ file: semanticRelative(found.filePath), problems: found.problems });
      }
      // A relationships file that does not read: each file that may hold a Ref of this diagram's tables
      // (`relationshipsFilesNaming`, read already by the diagram's own read), each file holding git
      // conflict markers (a text scan), and each other file read in its current version. A file with a
      // syntax error that names none of this diagram's tables is not parsed for this note: it is noted
      // once something has read it (the background warm-up, another diagram, doctor).
      const relationshipsFiles: Array<{ file: string; reading: import('@erd-studio/core').DbmlRelationshipsReading }> = [];
      const naming = new Set(library.relationshipsFilesNaming(members.flatMap((m) => [m, m.slice(m.lastIndexOf('.') + 1)])));
      for (const filePath of library.listRelationshipsFiles()) {
        const reading = naming.has(filePath) ? library.readRelationshipsFile(filePath) ?? undefined : library.peekRelationshipsReading(filePath);
        if (reading && !reading.readable) relationshipsFiles.push({ file: semanticRelative(filePath), reading });
      }
      return collectFilesNotShown({
        importDrift: dbmlDiagram ? this.subjectAreaService.relationshipsImportDrift(fsPath) : [],
        canAddImports,
        memberTables,
        relationshipsFiles,
        unreadFiles: this.currentUnreadFiles(),
        fieldsFile,
        shown,
      });
    });
  }

  /**
   * fields.yml as the notes read it: undefined without the file (or when it
   * cannot even be looked at). From the reader's cache, so a redraw costs a
   * stat. Reads only.
   */
  private fieldsFileForNotes(): FieldsFileInput | undefined {
    try {
      const reading = this.fieldsService().read();
      if (!reading.exists) return undefined;
      return { file: FIELDS_FILE_NAME, problems: reading.problems, ...(reading.text !== undefined ? { text: reading.text } : {}) };
    } catch {
      return undefined;
    }
  }

  /** Whether fields.yml has a mistake that leaves out part of the list (an `error` problem): the Detail panel then says so (#423). */
  private fieldsFileHasMistake(): boolean {
    return this.fieldsFileForNotes()?.problems.some((p) => p.severity === 'error') ?? false;
  }

  /** {@link unreadFiles} that are still there and still unread; the others are forgotten. */
  private currentUnreadFiles(): string[] {
    const semanticRoot = this.semanticRootDir();
    const tablesDirIsLayer = this.tableLibraryService.tablesDirIsLayer();
    for (const rel of [...this.unreadFiles]) {
      const cls = classifySemanticFile(rel, { tablesDirIsLayer });
      if (cls.kind !== 'other' || cls.legacy !== undefined || !fs.existsSync(path.join(semanticRoot, ...rel.split('/')))) this.unreadFiles.delete(rel);
    }
    return [...this.unreadFiles];
  }

  /** Post a canvas's notes: what is wrong with the picture itself first, then what its files hold. Logical stage only. */
  private postFilesNotShown(panelKey: string): void {
    const entry = this.openPanels.get(panelKey);
    if (!entry || entry.activeStage !== 'logical' || this.disposedWebviews.has(entry.webview)) return;
    const items: FileNote[] = [
      ...(entry.staleNote ? [entry.staleNote] : []),
      ...(entry.saveFailed && entry.document.isDirty ? [this.unsavedDiagramNote(entry.document)] : []),
      ...(this.refreshFailure ? [refreshFailedNote(this.refreshFailure)] : []),
      ...(entry.fileNotes ?? []),
    ];
    this.post(entry.webview, { type: 'filesNotShown', payload: { items } });
  }

  private unsavedDiagramNote(document: vscode.TextDocument): FileNote {
    const shown = this.shownSubjectAreaPath(document.uri.fsPath);
    return {
      code: 'diagramUnsaved',
      message: `${shown} has changes that could not be saved. The canvas shows the file on disk: save or revert it in its tab.`,
      file: shown,
    };
  }

  /**
   * A `.dbml` file was created, changed or deleted where ERD Studio reads no
   * file (the watcher's `onUnreadFileChanged`): every open canvas says so
   * until the file is moved or deleted. Nothing is redrawn (the file is not
   * part of any diagram) and nothing is written.
   */
  noteUnreadFile(fsPath: string): void {
    const semanticRoot = this.semanticRootDir();
    const rel = path.relative(semanticRoot, fsPath).split(path.sep).join('/');
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel) || !/\.dbml$/i.test(rel)) return;
    // A YAML/JSON project reads no .dbml anywhere: a stray one there is not a file the user expects drawn.
    if (!this.libraryHoldsDbml() && this.tableLibraryService.listDbmlDiagrams().length === 0) return;
    this.unreadFiles.add(rel);
    this.refreshFilesNotShown();
  }

  /** Work the notes of every open, loaded canvas out again, without redrawing any diagram. Writes nothing. */
  refreshFilesNotShown(): void {
    for (const [panelKey, entry] of this.openPanels) {
      if (!entry.loaded || entry.activeStage !== 'logical' || this.disposedWebviews.has(entry.webview)) continue;
      const members = subjectAreaTableNames(entry.document.getText(), entry.document.uri.fsPath) ?? [];
      void this.sendFilesNotShown(entry.webview, panelKey, entry.document, members);
    }
  }

  /**
   * A watcher's refresh threw (`guardRefresh`): the open canvases may be out
   * of date, and they say so, with Reload from disk, until a redraw of every
   * canvas goes through ({@link refreshAllOpenSubjectAreas}).
   */
  noteRefreshFailed(kind: RefreshKind): void {
    this.refreshFailure = kind;
    for (const panelKey of this.openPanels.keys()) this.postFilesNotShown(panelKey);
  }

  /**
   * Read every file again and redraw every open canvas (**ERD Studio: Reload
   * Diagrams from Disk**, and the "not shown" strip's Reload from disk): for
   * a setup where file events do not arrive, and after a failed redraw. The
   * library, layers and field list already check the disk on every read; the
   * caches are dropped all the same, so nothing a reader remembered survives.
   * A refresh path: it never writes.
   */
  async reloadFromDisk(): Promise<void> {
    this.tableLibraryService.invalidateCache();
    this.tableLibraryService.invalidateRelationships();
    this.tableLibraryService.invalidateIndex();
    this.layerService.invalidateCache();
    this.fieldsReader?.invalidate();
    this.ymlParserService.invalidate();
    // A canvas showing an error is told again, even the same one: the user asked.
    for (const panelKey of this.openPanels.keys()) this.lastLoadError.delete(panelKey);
    this.syncSubjectAreaFilePresence();
    await this.refreshAllOpenSubjectAreas();
  }

  /**
   * What the files this canvas is drawn from look like on disk: its members'
   * table files and every relationships file (`filesSignature`), `layers.json`
   * and `fields.yml`. The diagram's own file is not in it: its document
   * follows it ({@link revalidateAgainstDisk} checks that separately).
   */
  private filesSignatureOf(members: readonly string[]): string {
    const statOf = (filePath: string): string => {
      try {
        const stat = fs.statSync(filePath);
        return `${stat.mtimeMs}:${stat.size}`;
      } catch {
        return '';
      }
    };
    const semanticRoot = this.semanticRootDir();
    return [
      this.tableLibraryService.filesSignature(members),
      `layers@${statOf(this.layerService.getConfigPath())}`,
      `fields@${statOf(path.join(semanticRoot, FIELDS_FILE_NAME))}`,
    ].join('\n');
  }

  /**
   * The safety net under the watchers: when a canvas gets the focus, check
   * that it still shows its files, and redraw it when it does not. Two things
   * are compared, with a stat per file and one read of the diagram:
   *
   * - the library files it was drawn from ({@link filesSignatureOf}) against
   *   the disk now: a table or relationships file changed with no event
   *   reaching us (a network drive, a container mount, a watcher limit);
   * - the diagram's document against its file: a document left unsaved by a
   *   failed save, or one VS Code stopped syncing, no longer follows the
   *   disk, so no change to the file would ever reach the canvas through it.
   *   Redrawn once per version of the file, never in a loop.
   *
   * Skipped while this canvas's own edit is under way or refreshes are held.
   * A refresh path: it never writes, and never saves the document.
   */
  async revalidateAgainstDisk(panelKey: string): Promise<boolean> {
    const entry = this.openPanels.get(panelKey);
    if (!entry || !entry.loaded || this.refreshHolds > 0 || this.pendingUpdates.get(panelKey) || this.disposedWebviews.has(entry.webview)) return false;
    const { document, webview } = entry;
    if (document.uri.scheme !== 'file') return false;
    let stale = false;
    try {
      if (entry.drawnFrom !== undefined && this.filesSignatureOf(entry.drawnFrom.members) !== entry.drawnFrom.signature) stale = true;
      const onDisk = this.diskTextAndSignature(document.uri.fsPath);
      if (onDisk && onDisk.text !== document.getText().replace(/^﻿/, '') && entry.resyncedFor !== onDisk.signature) {
        entry.resyncedFor = onDisk.signature;
        stale = true;
      }
    } catch (err) {
      log.warn(`[SemanticEditorProvider] Could not check ${document.uri.fsPath} against the disk: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    if (!stale) return false;
    log.debug(`[SemanticEditorProvider] ${document.uri.fsPath} no longer shows its files: redrawing`);
    if (entry.activeStage === 'physical') await this.handleSwitchStage(panelKey, document, webview, 'physical');
    else await this.sendSubjectAreaData(document, webview, panelKey);
    return true;
  }

  /** A file's text (no byte-order mark) and `mtime:size`, or null when it cannot be read. */
  private diskTextAndSignature(filePath: string): { text: string; signature: string } | null {
    try {
      const stat = fs.statSync(filePath);
      return { text: fs.readFileSync(filePath, 'utf-8').replace(/^﻿/, ''), signature: `${stat.mtimeMs}:${stat.size}` };
    } catch {
      return null;
    }
  }

  /**
   * A change to a diagram file on disk that ERD Studio did not write (the
   * semantic watcher): normally the canvas has already redrawn through its
   * document. When the document is not following the disk, redraw from the
   * file ({@link revalidateAgainstDisk}). Writes nothing.
   */
  async syncSubjectAreaWithDisk(fsPath: string): Promise<void> {
    for (const [panelKey, entry] of Array.from(this.openPanels.entries())) {
      if (samePath(entry.document.uri.fsPath, fsPath)) await this.revalidateAgainstDisk(panelKey);
    }
  }

  /**
   * A "not shown" note's file link: open the file as text at its line. Only
   * a file inside the project's ERD Studio folder is opened, whatever the
   * webview sent. Writes nothing.
   *
   * Where: the group already showing that file, else the group right of the
   * canvas (`canvasColumn + 1`). Never `ViewColumn.Beside` while the canvas's
   * column is known: Beside is relative to the ACTIVE group, which is still
   * the text editor the user last typed in when the click arrives, so every
   * link would open yet another group further right.
   */
  private async handleOpenNotedFile(payload: { file: string; line?: number }, webview: vscode.Webview, canvasColumn?: vscode.ViewColumn): Promise<void> {
    const filePath = path.resolve(this.workspaceRoot, ...payload.file.split('/'));
    const inside = path.relative(this.semanticRootDir(), filePath);
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) {
      this.post(webview, { type: 'error', payload: { message: 'That file is not inside this project.' } });
      return;
    }
    if (!fs.existsSync(filePath)) {
      this.post(webview, { type: 'error', payload: { message: `${payload.file} is no longer there.` } });
      return;
    }
    const position = new vscode.Position(Math.max((payload.line ?? 1) - 1, 0), 0);
    const shownIn = (vscode.window.visibleTextEditors ?? []).find((editor) => samePath(editor.document.uri.fsPath, filePath))?.viewColumn;
    const viewColumn = shownIn ?? (canvasColumn !== undefined && canvasColumn > 0 ? canvasColumn + 1 : vscode.ViewColumn.Beside);
    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(filePath), 'default', {
      selection: new vscode.Range(position, position),
      viewColumn,
    });
  }

  /**
   * A `relationshipsNotImported` note's Add the import: re-render this DBML
   * diagram with the relationships imports the one rule gives it
   * (`relationshipsImportsFor`, through the same storage edit every other
   * diagram edit uses), so the lines its files already hold are drawn. One
   * WorkspaceEdit, one save, one undo step; nothing else in the diagram
   * changes, and no relationship is created, moved or rewritten.
   *
   * `afterSave` is the same edit made by itself after a relationships file
   * was saved in this window ({@link settleImportsAfterSave}): it says
   * nothing when it cannot be made (the strip keeps its button), redraws
   * the canvas itself, and marks the canvas unsaved when its save fails.
   * Returns whether the edit was made.
   */
  private async handleAddRelationshipsImports(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    afterSave = false,
  ): Promise<boolean> {
    const say = (message: string): void => {
      if (!afterSave) this.post(webview, { type: 'error', payload: { message } });
    };
    if (!this.isDbmlDocument(document)) {
      say('Only a DBML diagram imports relationships files.');
      return false;
    }
    this.refuseIfSubjectAreaFileGone(document);
    const text = document.getText();
    const file = this.parseSubjectAreaFile(document, text);
    // Nothing to import (the file was fixed meanwhile): the strip is only out of date.
    if (this.subjectAreaService.relationshipsImportDrift(document.uri.fsPath).length === 0) {
      if (!afterSave) this.refreshFilesNotShown();
      return false;
    }
    if (file.writable === false || file.holdsOwnTables) {
      say(`ERD Studio can't edit ${this.shownSubjectAreaPath(document.uri.fsPath)} as it is. Add the use * line to it by hand.`);
      return false;
    }
    if (!afterSave) {
      return this.applyStorageEdit(document, file, text, {
        stage: 'logical',
        webview,
        errorLabel: 'Failed to add the import.',
      });
    }
    // No webview: a rejected edit or a failed save posts no toast (a convenience
    // that did not happen is not an error); the canvas is redrawn below instead.
    const panelKey = document.uri.toString();
    const applied = await this.applyStorageEdit(document, file, text, {
      stage: 'logical',
      onUnsaved: () => {
        const entry = this.openPanels.get(panelKey);
        if (entry?.webview === webview) entry.saveFailed = true;
      },
    });
    if (applied && !this.disposedWebviews.has(webview)) await this.sendSubjectAreaData(document, webview, panelKey);
    return applied;
  }

  // -------------------------------------------------------------------------
  // The import settle after a relationships file is saved in this window
  // -------------------------------------------------------------------------

  /** Relationships files saved in this window by the user, waiting for {@link settleImportsAfterSave} (resolved paths). */
  private readonly savedRelationshipsFiles = new Set<string>();
  private savedRelationshipsTimer: ReturnType<typeof setTimeout> | undefined;
  /** The settle under way (tests await it). */
  private importsSettle: Promise<void> = Promise.resolve();

  /**
   * When a canvas's undo or redo was last flushed, if one was. Its file
   * operations (a table file a canvas created or deleted, back or gone again)
   * reach the watcher with no own write recorded; usage telemetry (#329) does
   * not count the changes around it as anyone else's.
   */
  lastUndoRedoAt(): number | undefined {
    return this.undoRedoFlushedAt;
  }

  /**
   * A text document was saved in this window (`workspace.onDidSaveTextDocument`,
   * wired in `extension.ts`). When it is a relationships file, the open
   * logical canvases whose diagrams now need to import it are settled
   * ({@link settleImportsAfterSave}), once for a burst of saves (Save All).
   *
   * This is the one place a change to a file outside the diagram writes the
   * diagram, and it is deliberately narrow: only a save made in this window
   * (typed, formatted on save, auto-saved, or an extension's edit saved
   * here) gets here. A change that arrives on disk (git, another program, an
   * AI assistant writing the file, another window) fires no save event: the
   * watcher redraws, and the strip offers Add the import. ERD Studio's own
   * saves (an edit's, an undo's) were announced to the own-write tracker
   * before they started, and are skipped.
   */
  noteDocumentSaved(document: vscode.TextDocument): void {
    if (document.uri.scheme !== 'file' || !/\.dbml$/i.test(document.uri.fsPath)) return;
    const fsPath = path.resolve(document.uri.fsPath);
    if (this.ownWriteTracker.isPending(fsPath)) return;
    const rel = path.relative(this.semanticRootDir(), fsPath).split(path.sep).join('/');
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const tablesDirIsLayer = this.tableLibraryService.tablesDirIsLayer();
    if (classifySemanticFile(rel, { tablesDirIsLayer }).kind !== 'relationships') return;
    this.savedRelationshipsFiles.add(fsPath);
    clearTimeout(this.savedRelationshipsTimer);
    this.savedRelationshipsTimer = setTimeout(() => {
      this.savedRelationshipsTimer = undefined;
      this.importsSettle = this.importsSettle.then(() => this.settleImportsAfterSave());
    }, SAVED_RELATIONSHIPS_SETTLE_MS);
  }

  /** Resolves once every settle asked for so far has finished (tests). */
  async importsSettled(): Promise<void> {
    while (this.savedRelationshipsTimer !== undefined) await new Promise((resolve) => setTimeout(resolve, SAVED_RELATIONSHIPS_SETTLE_MS));
    await this.importsSettle;
  }

  /**
   * After relationships files were saved in this window: every open, loaded
   * logical canvas of a DBML diagram that now needs to import one of them
   * (the one import rule, `relationshipsImportsFor`, read as the diagram
   * reader's drift) gets Add the import's edit, queued behind its other
   * edits. Each canvas is its own edit and its own undo step. Never throws.
   */
  private async settleImportsAfterSave(...args: Parameters<SemanticEditorProvider['settleImportsAfterSaveNow']>): ReturnType<SemanticEditorProvider['settleImportsAfterSaveNow']> {
    return inSpan(canvasLog, 'Settle imports after a relationships file was saved', () => this.settleImportsAfterSaveNow(...args), { group: 'edit' });
  }

  /** {@link settleImportsAfterSave}, without its span. */
  private async settleImportsAfterSaveNow(): Promise<void> {
    const saved = [...this.savedRelationshipsFiles];
    this.savedRelationshipsFiles.clear();
    // A bulk command holds the canvases: it redraws them when it is done, and the strip offers the button.
    if (saved.length === 0 || this.refreshHolds > 0) return;
    try {
      this.tableLibraryService.invalidatePaths(saved);
    } catch {
      // The readings are checked against the disk regardless.
    }
    const runs: Array<Promise<void>> = [];
    for (const [panelKey, entry] of Array.from(this.openPanels.entries())) {
      const { webview } = entry;
      runs.push(this.queueEdit(panelKey, async () => {
        try {
          await this.addImportsAfterSave(panelKey, webview, saved);
        } catch (err) {
          // A convenience: the strip still offers the button.
          log.debug(`[SemanticEditorProvider] Imports not added after a save: ${err instanceof Error ? err.message : String(err)}`);
        }
      }));
    }
    await Promise.all(runs);
  }

  /** {@link settleImportsAfterSave} for one canvas. Returns whether the diagram was written. */
  private async addImportsAfterSave(panelKey: string, webview: vscode.Webview, saved: readonly string[]): Promise<boolean> {
    const entry = this.openPanels.get(panelKey);
    if (!entry || entry.webview !== webview || !entry.loaded || this.disposedWebviews.has(webview)) return false;
    // The physical stage is read-only; an edit or a hold already under way is never interleaved with.
    if (entry.activeStage !== 'logical' || this.refreshHolds > 0 || this.pendingUpdates.get(panelKey)) return false;
    const { document } = entry;
    if (document.uri.scheme !== 'file' || !this.isDbmlDocument(document)) return false;
    // A document that is not the file on disk (unsaved, a failed save) or a file that does not read: left alone.
    if (document.isDirty || entry.saveFailed || entry.staleNote !== undefined) return false;
    const fsPath = document.uri.fsPath;
    const semanticRoot = this.semanticRootDir();
    // Only a saved file that reads can be imported (the rule never adds an unreadable one).
    const readable = new Set(saved
      .filter((p) => this.tableLibraryService.readRelationshipsFile(p)?.readable === true)
      .map((p) => path.relative(semanticRoot, p).split(path.sep).join('/')));
    if (readable.size === 0) return false;
    // The diagram read again, as the files are now: its reader records the imports it lacks.
    this.subjectAreaService.getSubjectArea(fsPath);
    const before = this.subjectAreaService.relationshipsImportDrift(fsPath);
    if (!before.some((file) => readable.has(file))) return false;
    if (!(await this.handleAddRelationshipsImports(document, webview, true))) return false;
    const after = new Set(this.subjectAreaService.relationshipsImportDrift(fsPath));
    const added = before.filter((file) => !after.has(file));
    if (added.length > 0) this.post(webview, { type: 'canvasNotice', payload: { message: importsAddedMessage(added) } });
    log.info(`[SemanticEditorProvider] ${this.shownSubjectAreaPath(fsPath)}: added the import of ${added.join(', ')} after a save`);
    return true;
  }

  /**
   * Every library table by name (no columns), each with the relationships it
   * owns as far as is known without reading a table file: the Refs of every
   * relationships file (a Ref's pairs as one composite line), and each YAML
   * table's own list when its file is already read. For `buildCanvasContext`.
   *
   * With `members` (by name), only the relationships files that may hold a
   * Ref end spelled as one of them are read (`relationshipsFilesNaming`):
   * every Ref with an end on the diagram is still there, which is all the
   * canvas context draws from (a row joins a member to a table off the
   * diagram, matched by the names the Refs spell).
   */
  private knownLibraryRelationships(byIdentity = false, members?: readonly string[]): SemanticTable[] {
    const library = this.tableLibraryService;
    const entries = library.listTableFiles().filter((e) => !e.shadowedBy);
    const owned = new Map<string, TableRelationship[]>();
    const own = (owner: string, rel: TableRelationship): void => {
      const key = owner.toLowerCase();
      const list = owned.get(key);
      if (list) list.push(rel);
      else owned.set(key, [rel]);
    };
    if (byIdentity) {
      // Told apart by identity: each Ref as the relationships index resolved its ends, by the
      // tables' library references (`<schema>.<name>` where two schema folders share a name).
      for (const ref of library.relationshipsIndex().refs) {
        const { unit } = ref;
        const composite = unit.fromColumns.length > 1 ? `ref:${ref.file}:${ref.line}` : undefined;
        unit.fromColumns.forEach((fromColumn, i) => own(unit.from, {
          fromColumn, toModel: unit.to, toColumn: unit.toColumns[i] ?? '', cardinality: unit.cardinality,
          ...(unit.role !== undefined ? { role: unit.role } : {}),
          ...(composite ? { compositeKey: composite } : {}),
        }));
      }
      const unreadYaml = new Set(library.unreadTableFiles().map((e) => e.filePath));
      return entries.map((e) => {
        const name = (e.id ? library.libraryRef(e.id) : undefined) ?? e.name;
        let relationships = owned.get(name.toLowerCase()) ?? [];
        if (e.storage !== 'dbml' && !unreadYaml.has(e.filePath)) {
          try {
            relationships = [...relationships, ...(library.getTable(e.name)?.relationships ?? [])];
          } catch {
            // A YAML table that does not read owns nothing here.
          }
        }
        return { name, columns: [], relationships } as unknown as SemanticTable;
      });
    }
    const files = members === undefined
      ? library.listRelationshipsFiles()
      // A member named `<schema>.<name>` is spelled by its name in a Ref end: both are looked for.
      : library.relationshipsFilesNaming(members.flatMap((m) => [m, m.slice(m.lastIndexOf('.') + 1)]));
    // With members, a Ref naming none of them at either end is left out: the canvas context draws a row only
    // for a relationship with one end on the diagram, matched by the names the Refs spell (trimmed, any case),
    // and a link's copies all name the same two tables, so leaving the others out changes no row.
    const onDiagram = members === undefined ? undefined : new Set(members.flatMap((m) => [m, m.slice(m.lastIndexOf('.') + 1)]).map((m) => m.trim().toLowerCase()));
    const namesMember = (ref: { relationships: ReadonlyArray<{ fromModel: string; toModel: string }> }): boolean => {
      const first = ref.relationships[0];
      return first !== undefined && (onDiagram!.has(first.fromModel.trim().toLowerCase()) || onDiagram!.has(first.toModel.trim().toLowerCase()));
    };
    for (const file of files) {
      const reading = library.readRelationshipsFile(file);
      if (!reading?.readable) continue;
      for (const ref of [...reading.refs, ...(reading.pending ?? [])]) {
        if (onDiagram !== undefined && !namesMember(ref)) continue;
        const composite = ref.relationships.length > 1 ? `ref:${file}:${ref.line}` : undefined;
        for (const { fromModel, ...rel } of ref.relationships) {
          own(fromModel, composite && !rel.compositeKey ? { ...rel, compositeKey: composite } : rel);
        }
      }
    }
    const unread = new Set(library.unreadTableFiles().map((e) => e.filePath));
    for (const entry of entries) {
      if (entry.storage === 'dbml' || unread.has(entry.filePath)) continue;
      let table: SemanticTable | null = null;
      try {
        table = library.getTable(entry.name);
      } catch {
        table = null;
      }
      for (const rel of table?.relationships ?? []) own(entry.name, rel);
    }
    return entries.map((e) => ({ name: e.name, columns: [], relationships: owned.get(e.name.toLowerCase()) ?? [] }) as unknown as SemanticTable);
  }

  /**
   * What the canvas context of the DBML diagram `document` needs where the
   * library tells tables apart by identity: each member's own file
   * (`fileOf`, `memberFile`), the member a library table is (`memberOf`, by
   * its file), and each library table's entry and file (`entryOf`,
   * `otherTablePathOf`), all by the library's references.
   */
  private scopedCanvasContext(document: vscode.TextDocument): {
    fileOf: (ref: string) => string | undefined;
    memberFile: (ref: string) => string | undefined;
    memberOf: (libraryName: string) => string | undefined;
    otherTablePathOf: (libraryName: string) => string | undefined;
    entryOf: (libraryName: string) => TableFileEntry | undefined;
  } | undefined {
    const refs = this.diagramLibraryRefs(document);
    const members = this.parseSubjectAreaFile(document).members;
    if (!refs || !members) return undefined;
    const library = this.tableLibraryService;
    const read = this.subjectAreaService.dbmlMemberFiles(document.uri.fsPath);
    const memberRefs = new Set(members.rows.map((r) => r.ref));
    const memberFile = (ref: string): string | undefined => {
      const row = members.resolve(ref);
      if (row?.path?.startsWith('../')) return undefined;
      const own = row?.path === undefined ? undefined : library.tableEntryAt(library.semanticAbsolute(row.path))?.filePath;
      if (own !== undefined) return own;
      // No `use` line (erd_unlinked_tables), or one whose path is gone: the file the member was read from.
      const file = read?.get((row?.ref ?? ref).toLowerCase());
      return file ? library.tableEntryAt(file)?.filePath : undefined;
    };
    const entryOf = (libraryName: string): TableFileEntry | undefined => {
      const found = library.resolveLibraryRef(libraryName);
      return found.kind === 'found' ? found.entry : undefined;
    };
    return {
      memberFile,
      fileOf: (ref) => {
        const file = memberFile(ref);
        return file === undefined ? undefined : projectRelative(this.workspaceRoot, file);
      },
      // A member exactly as the diagram names it: a set lookup, not a resolve against every member per end.
      memberOf: (libraryName) => {
        const ref = refs.toDiagram(libraryName);
        return memberRefs.has(ref) ? ref : undefined;
      },
      // Only for a table whose name another schema folder's table has: any other is added by its name.
      otherTablePathOf: (libraryName) => {
        const entry = entryOf(libraryName);
        return entry === undefined || !library.isAmbiguousName(entry.name) ? undefined : projectRelative(this.workspaceRoot, entry.filePath);
      },
      entryOf,
    };
  }

  /**
   * Where the library tells tables apart by identity: the table files the
   * DBML diagram `diagramPath`'s `use` lines read (resolved, lower-case), as
   * its open document or its file now says. Undefined anywhere else.
   */
  private memberFilesOf(diagramPath: string | undefined): ReadonlySet<string> | undefined {
    if (diagramPath === undefined || !this.schemaScoped() || subjectAreaStorageOf(diagramPath) !== 'dbml') return undefined;
    const text = this.openOrDiskText(diagramPath);
    if (text === null) return undefined;
    try {
      const members = codecFor(diagramPath).parse(text, this.shownSubjectAreaPath(diagramPath)).members;
      const files = new Set((members?.rows ?? []).flatMap((r) => (r.path !== undefined && !r.path.startsWith('../')
        ? [path.resolve(this.tableLibraryService.semanticAbsolute(r.path)).toLowerCase()]
        : [])));
      // And the files the members were read from: a member with no `use` line, or one whose path is gone.
      for (const file of this.subjectAreaService.dbmlMemberFiles(diagramPath)?.values() ?? []) {
        if (file) files.add(path.resolve(file).toLowerCase());
      }
      return files;
    } catch {
      return undefined;
    }
  }

  /**
   * Build supplementary payload data for webview messages.
   * Includes templates and list of available models from logical-models/, yml, and manifest.
   */
  private buildWebviewPayload(
    domain: { models: Array<{ name: string }> },
    manifest: ManifestData,
    ymlData: YmlData,
    modelFolder?: string,
    options: {
      readAllTables?: boolean;
      catalog?: CatalogData;
      /**
       * Where the library tells tables apart by identity, the table files a DBML diagram's `use`
       * lines read (resolved, lower-case): a library row is left out when it is one of them (not
       * by name: another schema folder's table of a member's name can still be added), and each
       * row names its own file with its layer and schema folder.
       */
      memberFiles?: ReadonlySet<string>;
    } = {},
  ): {
    templates: ReturnType<TemplateService['loadTemplates']>;
    manifestModels: Array<{
      name: string;
      schema: string;
      description: string;
      columnCount: number;
    }>;
    existingModels: import('../types/display').ExistingTablePreview[];
  } {
    const templates = this.templateService.loadTemplates(this.workspaceRoot);
    const existingModelNames = new Set(domain.models.map((m) => m.name));

    // Build existing models list from three sources: logical-models/, yml, and manifest
    const existingModels: import('../types/display').ExistingTablePreview[] = [];
    const addedNames = new Set<string>();

    // 1. Logical models (already designed in ERD Studio's model library):
    // what the dialog shows of each, from the caches. On a large library
    // opened before its files were read, the unread ones go out by name
    // only (`detailsPending`) and the dialog asks for the rest when it opens.
    const library = this.tableLibraryService;
    const previews = library.withIndexSnapshot(() => library.tablePreviews({ readAtMost: options.readAllTables ? Infinity : EXISTING_TABLES_READ_AT_MOST }));
    library.withIndexSnapshot(() => {
      const memberFiles = options.memberFiles;
      for (const model of previews) {
        if (memberFiles ? memberFiles.has(path.resolve(model.filePath).toLowerCase()) : existingModelNames.has(model.name)) continue;
        // A yml whose internal `name:` is not path-safe cannot be added to a
        // domain — skip it rather than failing the whole payload.
        const absPath = model.pending || memberFiles ? model.filePath : library.resolveTablePath(model.name);
        if (absPath === null) continue;
        const entry = memberFiles ? library.tableEntryAt(absPath) : undefined;
        existingModels.push({
          name: model.name,
          schema: model.schema,
          description: model.description,
          columnCount: model.columnCount,
          source: 'logical',
          sourcePath: path.relative(this.workspaceRoot, absPath),
          ...(model.pending ? { detailsPending: true as const } : {}),
          ...(entry?.storage === 'dbml' && entry.layer !== undefined ? { layer: entry.layer, schemaFolder: entry.folder } : {}),
        });
        addedNames.add(model.name);
      }
    });

    // A dbt model's count is what adding it gives the table
    // (`seedTableFromDbt`): its declared columns plus the ones only the
    // catalog has. The cached catalog when the caller has none to hand.
    const catalog = 'catalog' in options ? options.catalog : this.catalogService?.peekCatalog();

    // 2. dbt .yml source file models (declared in dbt project)
    for (const [name, ymlModel] of ymlData.models) {
      if (existingModelNames.has(name) || addedNames.has(name)) continue;
      const manifestModel = manifest.models.get(name);
      existingModels.push({
        name,
        schema: manifestModel?.schema ?? '',
        description: ymlModel.description || manifestModel?.description || '',
        columnCount: seededColumnCount(name, ymlModel.columns, manifestModel, catalog),
        source: 'yml',
        sourcePath: path.relative(this.workspaceRoot, ymlModel.filePath),
      });
      addedNames.add(name);
    }

    // 3. Manifest models not in yml or logical (compiled/ephemeral models)
    let filteredManifest = Array.from(manifest.models.values()).filter(
      (m) => !existingModelNames.has(m.name) && !addedNames.has(m.name),
    );

    if (modelFolder) {
      const folderPrefix = modelFolder.endsWith('/') ? modelFolder : `${modelFolder}/`;
      filteredManifest = filteredManifest.filter(
        (m) => m.originalFilePath && m.originalFilePath.startsWith(folderPrefix),
      );
    }

    for (const m of filteredManifest) {
      existingModels.push({
        name: m.name,
        schema: m.schema,
        description: m.description,
        columnCount: seededColumnCount(m.name, m.columns, m, catalog),
        source: 'manifest',
        // Honours a custom `target-path` — the literal 'target/manifest.json'
        // this replaced was wrong for any project that sets one.
        sourcePath: path.relative(this.workspaceRoot, this.manifestService.getManifestPath(this.workspaceRoot)),
      });
    }

    // Sort: logical first, then yml, then manifest; alphabetical within each group
    const sourceOrder: Record<string, number> = { logical: 0, yml: 1, manifest: 2 };
    existingModels.sort((a, b) => {
      const orderDiff = (sourceOrder[a.source] ?? 9) - (sourceOrder[b.source] ?? 9);
      if (orderDiff !== 0) return orderDiff;
      return a.name.localeCompare(b.name);
    });

    // Legacy manifestModels (for backward compat with v4 webview)
    const manifestModels = existingModels
      .filter((m) => m.source === 'manifest' || m.source === 'yml')
      .map(({ name, schema, description, columnCount }) => ({ name, schema, description, columnCount }));

    return { templates, manifestModels, existingModels };
  }

  /**
   * Build and post the Feedback dialog's `feedbackContext` reply: the
   * diagnostics view (chips plus the verbatim `formatDiagnostics()` text) and a
   * capability snapshot.
   *
   * The GitHub session is read **silently** — the handle is only ever used to
   * label the auth pill and to track filed issues, and nobody is nagged to sign
   * in. `resolveAnalysisTier` / `analysisProviderLabel` decide whether the AI
   * panel renders at all, and `analysisNeedsPriming` whether it must be asked
   * for by a click first; all three answer "no" unless `feedback.aiAssist` is
   * on.
   */
  private async sendFeedbackContext(
    webview: vscode.Webview,
    payload: RequestFeedbackContextMessage['payload'],
  ): Promise<void> {
    const diagnostics = buildFeedbackContext(
      this.context,
      payload.domain,
      payload.webviewErrors ?? [],
    );
    // The log a report from this dialog may carry is exactly what it shows.
    this.feedbackLogShown.set(webview, diagnostics.log ?? []);
    const tier = await resolveAnalysisTier(this.context);
    // The handle is decoration: it labels the auth pill and helps the tracker
    // reconcile. A host with no GitHub authentication provider registered
    // rejects here, and losing the diagnostics disclosure and the whole dialog
    // over that would be absurd — so this one call is guarded and the rest of
    // the payload is posted regardless.
    let githubHandle: string | null = null;
    try {
      const session = await vscode.authentication.getSession('github', ['read:user'], {
        silent: true,
      });
      githubHandle = session?.account?.label ?? null;
    } catch (err) {
      hostErrorLog.record('sendFeedbackContext.getSession', err);
    }
    this.post(webview, {
      type: 'feedbackContext',
      payload: {
        diagnostics,
        capabilities: {
          extensionVersion: String(this.context.extension.packageJSON.version ?? 'unknown'),
          aiAvailable: tier !== 'none',
          aiProviderLabel: tier === 'none' ? null : await analysisProviderLabel(this.context),
          // The picker is listed whatever the resolved tier is, so a pinned
          // destination that is not available here (Copilot on a machine
          // without it) still leaves a visible way back rather than taking the
          // whole panel down with it.
          aiProvider: analysisProviderChoice(),
          aiOptions: await listAnalysisOptions(this.context),
          // Tier 1 on a machine where no request has succeeded yet: the dialog
          // shows its button rather than running on the debounce, so VS Code's
          // access dialog is raised by a click and not by typing.
          aiNeedsPriming: analysisNeedsPriming(this.context, tier),
          githubHandle,
        },
      },
    });
  }

  /**
   * The domain file of the focused ERD canvas, or undefined when the active
   * tab is not one of this provider's canvases (Export Diagram's no-argument
   * route then asks which domain).
   */
  activeSubjectAreaPath(): string | undefined {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (!(input instanceof vscode.TabInputCustom)) return undefined;
    return this.openPanels.has(input.uri.toString()) ? input.uri.fsPath : undefined;
  }

  /**
   * The crash screen's two buttons (the page's `crashFallback`), and the same
   * two in the host's notification for a canvas that never became ready.
   * Reload gives the panel a new page; Send Feedback opens the canvas-less
   * flow with `prefill`. Telemetry counts the button only.
   */
  private async crashChoice(
    action: CrashFallbackAction,
    panelKey: string,
    webviewPanel: vscode.WebviewPanel,
    document: vscode.TextDocument,
    prefill: FeedbackPrefill,
    /** The new page is the static "ERD Studio was updated" page, which can never say ready (#442). */
    onUpdatedPage?: () => void,
  ): Promise<void> {
    if (action === 'reload') {
      telemetry.feature('crashFallbackReload');
      canvasLog.info(`Reloading the canvas of ${document.uri.fsPath}`);
      const entry = this.openPanels.get(panelKey);
      if (entry?.webview === webviewPanel.webview) entry.loaded = false;
      // A new page (a fresh nonce, so the html always changes): it says `ready` and loads again.
      if (this.drawPage(webviewPanel.webview)) onUpdatedPage?.();
      return;
    }
    telemetry.feature('crashFallbackFeedback');
    this.markCrashed(panelKey, webviewPanel.webview);
    // The canvas-less Send Feedback (requestFeedbackDialog skips a crashed canvas).
    await vscode.commands.executeCommand('erdStudio.reportBug', prefill);
  }

  /** Note that `webview` (still this panel's) shows the crash screen. */
  private markCrashed(panelKey: string, webview: vscode.Webview): void {
    const entry = this.openPanels.get(panelKey);
    if (entry?.webview === webview) entry.crashed = true;
  }

  /**
   * If the active editor tab is one of our canvases, ask its webview to open
   * the Feedback dialog (so the report can include the diagnostics chips and
   * the optional analysis). Returns false when no canvas is active, or when
   * the active one shows the crash screen, so the caller can fall back to the
   * canvas-less QuickPick flow.
   */
  requestFeedbackDialog(prefill?: OpenFeedbackMessage['payload']): boolean {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (!(input instanceof vscode.TabInputCustom)) return false;
    const panel = this.openPanels.get(input.uri.toString());
    // A crashed canvas shows the crash screen: its Feedback dialog went down with the tree.
    if (!panel || panel.crashed) return false;
    const msg: OpenFeedbackMessage = { type: 'openFeedback', payload: prefill };
    this.post(panel.webview, msg);
    return true;
  }

  /**
   * The dbt project a domain file belongs to when that is NOT the project
   * this window opened: the owning project's root, or `undefined` for a file
   * outside every dbt project and outside this one. `null` means the file is
   * this project's own.
   */
  private foreignProjectOf(filePath: string): string | undefined | null {
    const owner = findOwningDbtProject(filePath, this.workspaceRoot);
    if (owner) { return samePath(owner, this.workspaceRoot) ? null : owner; }
    const rel = path.relative(this.workspaceRoot, filePath);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? null : undefined;
  }

  /**
   * Explain why a foreign domain file is not drawn, with a **Switch** button,
   * plus a notification offering the same. The page is not the canvas: its
   * only script posts `switchProject`, handled here, and it speaks none of
   * the canvas message protocol. (A `command:` link is not used — VS Code
   * blocks it in a custom editor webview.)
   */
  private showForeignProject(webviewPanel: vscode.WebviewPanel, filePath: string, owner: string | undefined): void {
    const esc = (v: string): string =>
      v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const current = path.basename(this.workspaceRoot);
    const webview = webviewPanel.webview;
    const nonce = crypto.randomBytes(16).toString('base64');
    // A plain (logical-only) window: nothing about dbt applies, even when the
    // file sits in a dbt project elsewhere, so the page and the toast say only
    // that it is in another folder or project, and offer no Switch (selecting a
    // dbt project needs a dbt project in this window's folders).
    const plainWindow = this.logicalOnly;
    const outsideFolder = plainWindow && !owner;
    const switchable = owner !== undefined && !plainWindow;
    webview.options = { enableScripts: switchable, localResourceRoots: [] };
    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>ERD Studio</title>
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
</head>
<body style="font-family: var(--vscode-font-family, sans-serif); padding: 24px; color: var(--vscode-foreground); max-width: 44em; line-height: 1.5;">
  ${outsideFolder ? `<h2 style="margin-top: 0;">This diagram is outside <code>${esc(current)}</code></h2>
  <p>ERD Studio has <code>${esc(current)}</code> open in this window and draws only the diagrams in that folder.
  Open this file\u2019s folder to edit it here.</p>` : plainWindow && owner ? `<h2 style="margin-top: 0;">This diagram is in <code>${esc(path.basename(owner))}</code>, another project</h2>
  <p>ERD Studio has <code>${esc(current)}</code> open in this window and draws only that project\u2019s diagrams.
  Open <code>${esc(path.basename(owner))}</code> to edit it here.</p>` : `<h2 style="margin-top: 0;">This diagram belongs to ${owner ? `the <code>${esc(path.basename(owner))}</code> dbt project` : 'no dbt project'}</h2>
  <p>ERD Studio has <code>${esc(current)}</code> open in this window, and a window shows one dbt project at a time.
  Drawing this file here would mix its tables with the wrong project\u2019s dbt data.</p>`}
  ${switchable && owner ? `<p><button id="switch" style="padding: 6px 14px; border: none; border-radius: 2px; cursor: pointer; font: inherit;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);">Switch ERD Studio to ${esc(path.basename(owner))}</button></p>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('switch').addEventListener('click', () => vscode.postMessage({ type: 'switchProject' }));
  </script>` : ''}
</body>
</html>`;

    const name = path.basename(filePath);
    if (plainWindow && owner) {
      void vscode.window.showWarningMessage(
        `ERD Studio: ${name} is in ${path.basename(owner)}, another project, so ERD Studio can't draw it in ${current}.`,
        OPEN_AS_TEXT_BUTTON,
      ).then(choice => {
        if (choice === OPEN_AS_TEXT_BUTTON) {
          void vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(filePath), 'default');
        }
      });
      return;
    }
    if (!owner) {
      // Not a dead end (#205): the file still opens as text, and (in a dbt
      // project) another project can be picked.
      const shown = outsideFolder
        ? vscode.window.showWarningMessage(
          `ERD Studio: ${name} is outside ${current}, the folder open in this window, so ERD Studio can't draw it here.`,
          OPEN_AS_TEXT_BUTTON,
        )
        : vscode.window.showWarningMessage(
          `ERD Studio: ${name} isn't inside a dbt project, so ERD Studio can't draw it with ${current}'s dbt data.`,
          OPEN_AS_TEXT_BUTTON,
          SELECT_DBT_PROJECT_BUTTON,
        );
      void shown.then(choice => {
        if (choice === OPEN_AS_TEXT_BUTTON) {
          void vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(filePath), 'default');
        } else if (choice === SELECT_DBT_PROJECT_BUTTON) {
          void vscode.commands.executeCommand('erdStudio.selectDbtProject');
        }
      });
      return;
    }
    const switchProject = (): void => {
      void vscode.commands.executeCommand('erdStudio.selectDbtProject', owner);
    };
    const messages = webview.onDidReceiveMessage((message: unknown) => {
      if (isTypedMessage(message) && message.type === 'switchProject') { switchProject(); }
    });
    webviewPanel.onDidDispose(() => messages.dispose());
    void vscode.window.showWarningMessage(
      `ERD Studio: ${name} belongs to the ${path.basename(owner)} dbt project, but ${current} is open.`,
      'Switch Project',
    ).then(choice => {
      if (choice === 'Switch Project') { switchProject(); }
    });
  }

  async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    // A window serves one dbt project (#82). A domain file from another
    // project in the same workspace would read its models from this
    // project's logical-models/ and its physical stage from this project's
    // manifest — and an edit would write model files into the wrong project.
    // Refuse it and offer to switch instead of rendering wrong data.
    const foreignOwner = this.foreignProjectOf(document.uri.fsPath);
    if (foreignOwner !== null) {
      this.showForeignProject(webviewPanel, document.uri.fsPath, foreignOwner);
      return;
    }

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    };

    // The first line of an open, before the page exists: the time between it and `Opening …` (the page's
    // `ready`) is the page loading, or the extension host being too busy to hear it. The span says each
    // step when the open took a second or more (every open, at the debug log level).
    canvasLog.info(`Tab opened for ${document.uri.fsPath}; loading its page`);
    const openSpan = startSpan(canvasLog, `Open ${document.uri.fsPath}`, { group: 'open' });
    openSpan.step('waiting for the page to say ready');
    const updatedPage = this.drawPage(webviewPanel.webview);
    // A canvas is opening: the background read of the library waits.
    this.libraryWarmUp?.noteForegroundWork();
    // While the page loads, a parse worker starts, when the open may well use one.
    this.warmParsePool(document);

    // Track this panel — default to logical stage (v3 unified files have no stage in path)
    const panelKey = document.uri.toString();
    // Kept for the dispose handler: VS Code marks the panel disposed before it fires
    // onDidDispose, and a disposed panel throws "Webview is disposed" on `webview`.
    const panelWebview = webviewPanel.webview;
    // A second canvas of the same file (opened to the side) takes the entry; the first comes back when it closes.
    const displaced = this.openPanels.get(panelKey);
    if (displaced && displaced.webview !== panelWebview && !this.disposedWebviews.has(displaced.webview)) {
      this.displacedPanels.set(panelKey, [...(this.displacedPanels.get(panelKey) ?? []), displaced]);
    }
    this.openPanels.set(panelKey, { document, webview: panelWebview, activeStage: 'logical', panel: webviewPanel });
    this.lastActivePanelKey = panelKey;
    // Usage telemetry (2.0 B13): a canvas that stays blank, timed only while it is visible.
    const readyWatch = new ReadyWatch(webviewPanel.visible !== false, {
      ready: (slow) => { if (slow) telemetry.feature('readySlowOver10s'); },
      // The canvas was slow, not broken (#320): it opened after the notification below.
      lateReady: (range) => { for (const key of lateReadyFeatures(range)) telemetry.feature(key); },
      // Beside webviewNoReadyCanvas (#364): the host was busy at 30 s, and the tab went away still
      // blank. The closed key is recorded by readyWatch.dispose() in onDidDispose, before canvasClosed.
      noReadyHostHeld: () => telemetry.feature('noReadyHostHeld'),
      closedBlank: (range) => telemetry.feature(closedBlankFeature(range)),
      // #442: the page the user's Reload made, watched apart from the first.
      // Its close is recorded by readyWatch.dispose() too, before canvasClosed.
      reloadReady: () => telemetry.feature('noReadyReloadReady'),
      reloadClosed: () => telemetry.feature('noReadyReloadClosed'),
      reloadNoReady: () => {
        telemetry.error('noReadyAfterReload');
        // A new page from this window did not open either: offer a new
        // window. Once; a further Reload is not watched, so no third notice.
        void askNoReadyAgain('canvas').then((action) => {
          const entry = this.openPanels.get(panelKey);
          if (!action || entry?.webview !== panelWebview) return undefined;
          // The canvas opened since (#320): Reload Window would throw it away.
          if (readyWatch.isReady && !entry.crashed) {
            if (action === 'feedback') return vscode.commands.executeCommand('erdStudio.reportBug');
            return undefined;
          }
          if (action === 'reloadWindow') return reloadWindow();
          return this.crashChoice('feedback', panelKey, webviewPanel, document, noReadyFeedbackPrefill('canvas', true));
        }).catch((err: unknown) => log.warn('[SemanticEditorProvider] The second blank-canvas recovery failed', err));
      },
      noReady: () => {
        telemetry.error('webviewNoReadyCanvas');
        // The page never mounted, so its crash screen cannot show: the host
        // offers the same two buttons in a notification.
        void askNoReadyRecovery('canvas').then((action) => {
          const entry = this.openPanels.get(panelKey);
          if (!action || entry?.webview !== panelWebview) return undefined;
          // The notification cannot be taken down, and the canvas has opened
          // since (#320): Reload would throw a working canvas away, and Send
          // Feedback would report one that "did not open". Reload does
          // nothing; Send Feedback opens the canvas's own dialog. A canvas
          // that crashed after it opened keeps both buttons.
          if (readyWatch.isReady && !entry.crashed) {
            if (action === 'feedback') return vscode.commands.executeCommand('erdStudio.reportBug');
            return undefined;
          }
          // The user's Reload: the new page gets 30 s of its own (#442).
          if (action === 'reload') readyWatch.retried();
          return this.crashChoice(action, panelKey, webviewPanel, document, noReadyFeedbackPrefill('canvas'), onUpdatedPage);
        }).catch((err: unknown) => log.warn('[SemanticEditorProvider] The blank-canvas recovery failed', err));
      },
    });
    // The static "ERD Studio was updated" page has no script, so it can never
    // say ready (#442): not a failed open. The watch stops, and the host offers
    // the page's fix as a button.
    const onUpdatedPage = (): void => {
      readyWatch.scriptless();
      telemetry.feature('canvasUpdatedPage');
      canvasLog.info(`The canvas of ${document.uri.fsPath} shows the "ERD Studio was updated" page`);
      void offerUpdatedPageReload();
    };
    if (updatedPage) onUpdatedPage();

    // --- Subscriptions (disposed when the panel closes) ---------------------

    const messageSubscription = panelWebview.onDidReceiveMessage(
      this.withMessageErrorBoundary(panelWebview, async (message: unknown) => {
        if (!isTypedMessage(message)) {
          log.warn('[SemanticEditorProvider] Ignoring webview message without a string "type"');
          return;
        }
        // The user is working: the background read of the library waits.
        this.libraryWarmUp?.noteForegroundWork();

        // Guard: reject mutation messages when viewing physical (read-only) stage.
        // Allowed through in physical: non-mutations (ready, switching, viewing,
        // navigation) plus writes that only touch shared canvas metadata —
        // positions and annotations live in the global viewConfig (physical
        // inherits logical positions). Compare's own buttons are not here:
        // Compare is always made from the logical stage.
        // undo/redo are NOT allowed: they would rewind the logical document
        // while the user is looking at a derived, read-only view.
        const panel = this.openPanels.get(panelKey);
        const NON_MUTATION_TYPES = new Set([
          'ready', 'updatePositions', 'switchStage', 'toggleDiscrepancy',
          'refreshManifest',
          'viewFile', 'runDbtCompile', 'runDbtParse',
          'addAnnotation', 'updateAnnotation', 'removeAnnotation', 'removeAnnotations',
          'requestReload', 'openGettingStarted', 'showLogs', 'closeEditor', 'openAnotherDomain', 'newDiagram', 'addDiagramLayer',
          'requestFeedbackContext', 'analyzeFeedback', 'setFeedbackProvider',
          'submitFeedback', 'copyFeedbackReport', 'openFeedbackLink',
          'openModelFile', 'layoutFinished', 'exportDiagram', 'requestExistingTables', 'requestNewRelationshipFiles',
          // Finding a table elsewhere: they open, select or copy, never write.
          'goToTable', 'showTableOnOtherDiagrams', 'copyTablePath', 'revealTableInLibrary',
          // The toolbar's dbt menu: puts a command on the clipboard; runs nothing, writes no file.
          'copyDbtCommand',
          // The onboarding guide: fixed action ids mapped to fixed commands and a fixed URL; writes no file.
          'guide',
          // Usage telemetry only (2.0 B13): a crash's kind and area.
          'webviewError',
          // Timing only: a timed drop's tables are on the canvas.
          'dropShown',
          // Timing only (#333): the canvas's first paint after its first diagram.
          'canvasPainted',
          // The crash screen's Reload / Send Feedback: reloads the page or opens Send Feedback; writes nothing.
          'crashFallback',
          // The toolbar's Curved / Hops switch: a view preference (a user setting), not a schema
          // mutation; it writes no project file, and the physical stage draws lines too.
          'setLineStyle',
          // The toolbar's menu for the line under each table's name: the same kind of view
          // preference (a setting, no project file); physical tables carry the same values.
          'setTableSubtitle',
          // The "not shown" strip: open a file it names, or read every file again. Neither writes.
          'openNotedFile', 'reloadFromDisk',
          // Where the canvas sits on screen (numbers, kept in memory): writes nothing.
          'canvasFrame',
        ]);
        if (panel?.activeStage === 'physical' && !NON_MUTATION_TYPES.has(message.type)) {
          telemetry.error('physicalEditDropped');
          log.warn(`[SemanticEditorProvider] Dropped "${message.type}" while viewing physical stage`);
          this.post(panelWebview, { type: 'error', payload: { message: PHYSICAL_READ_ONLY_MESSAGE } });
          return;
        }

        // Usage telemetry: one edit request of this kind (EDIT_FEATURES).
        const editFeature = EDIT_FEATURES[message.type];
        if (editFeature) {
          telemetry.feature(editFeature);
          telemetry.diagramUsed(document.uri.toString(), 'edit');
        }

        // Mutations always target the logical stage (physical is already guarded above)
        const activeStage = 'logical' as const;

        switch (message.type) {
          case 'ready':
            // `ready` is both the first load and the error screen's Retry, and
            // a Retry always deserves an answer: the webview has already
            // cleared its error, so a suppressed repeat would leave it showing
            // "Loading domain…" for ever.
            this.lastLoadError.delete(panelKey);
            {
              // Where a slow open's time went (#442 follow-up): the page's own start,
              // sent with its first ready, against the host's wait since the tab was shown.
              const timing = (message as { timing?: unknown }).timing;
              if (!readyWatch.isReady && validateReadyTiming(timing)) {
                const sinceShown = readyWatch.msSinceShown();
                const keys = slowOpenFeatures(timing, sinceShown);
                for (const key of keys) telemetry.feature(key);
                if (keys.length > 0 || (sinceShown ?? 0) > READY_SLOW_MS) {
                  canvasLog.info(`Slow open of ${document.uri.fsPath}: the page's script began ${Math.round(timing.scriptMs)} ms after it started loading, it said ready at ${Math.round(timing.readyMs)} ms, and the host heard it ${sinceShown === undefined ? '(tab hidden)' : `${Math.round(sinceShown)} ms`} after the tab was shown`);
                }
              }
            }
            readyWatch.ready();
            {
              // A fresh page (first load, or the crash screen's Reload): not crashed.
              const entry = this.openPanels.get(panelKey);
              if (entry?.webview === panelWebview) entry.crashed = false;
            }
            {
              const readyAt = Date.now();
              // Table files read before this load: the difference after it says a cold open from a warm one (#333).
              const readsAtReady = this.tableLibraryService.tableFileReads();
              canvasLog.info(`Opening ${document.uri.fsPath}`);
              openSpan.step('telling the page what is loading');
              // Answer at once, before reading anything: the webview's
              // "Canvas disconnected" timer stops, and it says how many
              // tables are loading while a large diagram is read.
              const said = await this.postLoading(document, panelWebview);
              // The tab may close at any of these waits (#474): stop then, reading nothing more. That is the
              // user's doing, not a failure, and `onDidDispose` has ended the span.
              const stoppedByClose = (): boolean => {
                if (!this.disposedWebviews.has(panelWebview)) return false;
                canvasLog.info(`Opening ${document.uri.fsPath} stopped after ${elapsedMs(readyAt)} ms: the tab was closed`);
                return true;
              };
              if (stoppedByClose()) break;
              openSpan.step('reading its files in worker threads');
              // A large DBML diagram's files are parsed in worker threads first; the read below is then served from the caches.
              const prefetched = await this.prefetchOpen(document, panelWebview, said);
              if (stoppedByClose()) break;
              openSpan.step(prefetched ? 'reading the diagram from the readings and posting it' : 'reading the diagram in the extension host and posting it');
              // How to draw the lines, before the diagram: the first routing pass uses the reader's style.
              this.postLineStyle(panelWebview);
              // And what the line under each name shows: the first layout sizes the tables with it.
              this.postTableSubtitle(panelWebview);
              // The first load: its timing and canvas-open telemetry. Like every
              // other load it writes nothing (a diagram just created here aside).
              const timing: Partial<Record<SubjectAreaLoadStep, number>> = {};
              const posted = await this.sendSubjectAreaData(document, panelWebview, panelKey, {
                firstLoad: true,
                timing,
                // The open moves past dbt's files: what the loading screen says now.
                afterDbtRead: () => this.postDbtRead(panelWebview, said, prefetched),
              });
              if (stoppedByClose()) break;
              const loadMs = Date.now() - readyAt;
              const filesRead = this.tableLibraryService.tableFileReads() - readsAtReady;
              openSpan.count('table file(s) read from disk', filesRead);
              if (posted !== undefined) openSpan.count('table(s) posted', posted);
              for (const [step, ms] of Object.entries(timing)) openSpan.count(`ms in ${step}`, Math.round(ms ?? 0));
              openSpan.end(posted === undefined ? 'ended without a diagram' : undefined);
              canvasLog.info(posted === undefined
                ? `Opening ${document.uri.fsPath} ended without a diagram after ${elapsedMs(readyAt)} ms`
                : `Opened ${document.uri.fsPath}: ${plural(posted, 'table')} posted ${elapsedMs(readyAt)} ms after ready; ${plural(filesRead, 'table file')} read from disk`);
              // How long the diagram took to read and post (#333; over 20 s was 2.0 B17's
              // canvasLoadOver20s): a range for the day's slowest open, whether
              // it read table files from disk, and (#371) the step that held it, the
              // time before the first step counted as `other`. A load that posted no diagram records nothing.
              if (posted !== undefined) telemetry.canvasLoad(loadMs, filesRead > 0, slowestLoadStep(timing, loadMs));
              const entry = this.openPanels.get(panelKey);
              if (posted !== undefined && entry?.webview === panelWebview) {
                entry.loaded = true;
                this.flushPendingReveal(document.uri.fsPath, panelWebview);
                this.flushPendingTableAction(document.uri.fsPath, panelKey);
                // The onboarding guide's phase B: the first diagram opened after its
                // draft part. Taken before the canvas's own offers, so it holds the
                // window's one prompt and none of them pops over it.
                const guideStart = this.onboardingGuide?.takeCanvas();
                if (guideStart) this.post(panelWebview, { type: 'guideStart', payload: guideStart });
                // The after-import suggestion offer waits for the guide to end on this canvas.
                if (guideStart) this.guideCanvas = panelKey;
              }
            }
            void this.offerRelationshipPrompts(document, panelWebview, panelKey);
            break;
          case 'requestExistingTables':
            await this.sendExistingTables(document, panelWebview);
            break;
          case 'requestNewRelationshipFiles': {
            // Reads only, so it is allowed on the physical stage too.
            const payloadError = validateRequestNewRelationshipFilesPayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            this.sendNewRelationshipFiles(document, panelWebview);
            break;
          }
          case 'requestReload':
            // Webview detected it was orphaned (e.g. extension update before
            // activation auto-recovery could fire). Save & reload safely.
            telemetry.feature('canvasReconnectReload');
            saveAllAndReload('ERD Studio canvas connection lost').catch(err => {
              log.error('[ERD Studio] requestReload handling failed:', err);
            });
            break;
          case 'closeEditor':
            // The "deleted or renamed" screen (#161): the file is gone, so the
            // tab has nothing left to show. No payload to validate; writes
            // nothing, so both are on the physical allowlist.
            webviewPanel.dispose();
            break;
          case 'openAnotherDomain':
            await vscode.commands.executeCommand('erdStudio.openDomain');
            break;
          case 'newDiagram': {
            // The empty-diagram screen (#416): New Diagram… writes the file a hand-made one lacks,
            // in this file's layer when it is one (else the command picks or asks, as it always does).
            const layer = tableFolderForSubjectArea(document.uri.fsPath);
            await vscode.commands.executeCommand('erdStudio.createDomain', ...(this.layerService.isCreatable(layer) ? [layer] : []));
            break;
          }
          case 'addDiagramLayer': {
            // The "not one of the project's layers" screen (#439): New Layer… named for this
            // diagram's folder. The command asks first, and reloads every open canvas once added.
            const payloadError = validateAddDiagramLayerPayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            await vscode.commands.executeCommand('erdStudio.addLayer', { name: tableFolderForSubjectArea(document.uri.fsPath) });
            break;
          }
          case 'importEmbeddedTables': {
            // The banner over a DBML diagram that holds its own tables (§2.5):
            // Import DBML on this very file. The command asks before writing.
            const payloadError = validateImportEmbeddedTablesPayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            telemetry.feature('dbmlEmbeddedTablesImport');
            await vscode.commands.executeCommand(IMPORT_DBML_COMMAND, document.uri);
            break;
          }
          case 'convertProjectToDbml': {
            // The canvas's information button: the same hook as the Convert
            // offer's Convert…, whose panel lists every change before anything
            // is written. Logical only: not in NON_MUTATION_TYPES.
            const payloadError = validateConvertProjectToDbmlPayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            // Not wired: the button never showed (convertInfoShows), so there is nothing to run.
            const hooks = this.dbmlConversion;
            if (!hooks) break;
            telemetry.feature('convertToDbmlFromCanvasInfo');
            // The user has seen the offer in full: no modal on a later canvas this session.
            this.dbmlConversionOffered = true;
            await hooks.run();
            // Converted, refused or cancelled: every canvas's button follows.
            this.refreshConvertOffer();
            break;
          }
          case 'openNotedFile': {
            // A "not shown" note's file link. Writes nothing, so it is on the physical allowlist.
            const payload = (message as { payload?: unknown }).payload;
            const payloadError = validateOpenNotedFilePayload(payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            await this.handleOpenNotedFile(payload as { file: string; line?: number }, panelWebview, webviewPanel.viewColumn);
            break;
          }
          case 'addRelationshipsImports': {
            // A "not shown" note's Add the import: one edit of this diagram, through the edit pipeline.
            const payloadError = validateAddRelationshipsImportsPayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            try {
              await this.handleAddRelationshipsImports(document, panelWebview);
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              if (!(err instanceof EditRefused || err instanceof UnsavedFilesRefused)) logHandlerFailure(`[SemanticEditorProvider] Adding the relationships imports failed: ${detail}`, err);
              // The same rule as every handler's catch (#319): a refusal keeps its words, anything else is ours.
              this.postHandlerFailure(panelWebview, err, { label: 'Failed to add the import', title: 'Adding the import' });
            }
            break;
          }
          case 'reloadFromDisk': {
            // A "not shown" note's Reload from disk: the palette command, which also refreshes the sidebar. Writes nothing.
            const payloadError = validateReloadFromDiskPayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            await vscode.commands.executeCommand(RELOAD_FROM_DISK_COMMAND);
            break;
          }
          case 'dismissManifestHint': {
            // The webview has already hidden the hint; persisting it is all
            // that is left, so no domain is re-sent.
            const payloadError = validateDismissManifestHintPayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            await this.context.workspaceState?.update(MANIFEST_HINT_DISMISSED_KEY, true);
            telemetry.featureOnce('manifestHintDismissed');
            break;
          }
          case 'guide': {
            // The onboarding guide (Show Me Around): a fixed action id, rebuilt from
            // its checked fields; the host maps it (src/providers/guideWiring.ts).
            const raw = (message as { payload?: unknown }).payload;
            const payloadError = validateGuidePayload(raw);
            const action = payloadError ? undefined : parseGuideAction(raw);
            if (!action) {
              log.warn(`[SemanticEditorProvider] Ignoring a guide message: ${payloadError ?? 'unknown action'}`);
              break;
            }
            this.onboardingGuide?.onCanvasAction(action);
            if (action.action === 'complete' || action.action === 'skip' || action.action === 'star') this.guideEnded(panelKey);
            break;
          }
          case 'openGettingStarted':
            // No payload to validate. Writes nothing, so it is on the physical allowlist.
            await vscode.commands.executeCommand('erdStudio.showGettingStarted');
            break;
          case 'dropShown': {
            // Timing only: a timed drop's tables are on the canvas (the log and fixed telemetry keys). Writes nothing.
            const payload = (message as { payload?: unknown }).payload;
            if (validateDropShownPayload(payload)) this.dropTimer.shown(payload.trace, payload.renderMs);
            break;
          }
          case 'canvasPainted': {
            // Timing only (#333): the page's first paint with its first diagram drawn
            // (the log and a fixed telemetry range). Writes nothing, so it is on the physical allowlist.
            const payload = (message as { payload?: unknown }).payload;
            if (validateCanvasPaintedPayload(payload)) {
              canvasLog.info(`Drew ${document.uri.fsPath}: first paint ${Math.round(payload.ms)} ms after the diagram arrived`);
              telemetry.canvasPaint(payload.ms);
            }
            break;
          }
          case 'showLogs':
            // No payload to validate. Opens the ERD Studio output channel; on the physical allowlist.
            await vscode.commands.executeCommand(SHOW_LOGS_COMMAND);
            break;
          case 'exportDiagram': {
            // Writes no domain data and always exports the logical (design)
            // stage, so it is on the physical allowlist. The command asks for
            // the format and the action, and reports its own errors.
            const payloadError = validateExportDiagramPayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            await vscode.commands.executeCommand(EXPORT_DIAGRAM_COMMAND, document.uri);
            break;
          }
          case 'updatePositions': {
            const payload = (message as Record<string, unknown>).payload as
              | { positions: Record<string, { x: number; y: number }>; annotations?: unknown; unsaved?: unknown }
              | undefined;
            if (payload?.positions) {
              const positionsError = validatePositions(payload.positions) ?? validateUnsavedPositionsFlag(payload.unsaved);
              if (positionsError) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to save positions: ${positionsError}` } });
                break;
              }
              if (payload.unsaved === true) {
                // The first-open auto layout of a diagram the user did not just make:
                // what the canvas now draws, held and never written.
                this.holdAutoLayout(panelKey, panelWebview, payload.positions);
                break;
              }
              const annotations = validateAnnotationPositions(payload.annotations);
              if (typeof annotations === 'string') {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to move annotation: ${annotations}` } });
                break;
              }
              await this.queuePositions(
                panelKey,
                (positions, moved) => this.handleUpdatePositions(document, panelWebview, positions, moved),
                payload.positions,
                annotations,
              );
            }
            break;
          }
          case 'addModel': {
            const payload = (message as { payload?: AddModelMessage['payload'] }).payload;
            if (payload) {
              telemetry.feature('addModel');
              await this.queueEdit(panelKey, () =>
                this.handleAddModel(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'addColumn': {
            const payload = (message as { payload?: { modelName: string; column: ColumnDef } }).payload;
            if (payload) {
              await this.queueEdit(panelKey, () =>
                this.handleAddColumn(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'updateColumn': {
            const payload = (message as { payload?: { modelName: string; oldColumnName: string; column: ColumnDef } }).payload;
            if (payload) {
              await this.queueEdit(panelKey, () =>
                this.handleUpdateColumn(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'removeColumn': {
            const payload = (message as { payload?: { modelName: string; columnName: string } }).payload;
            if (payload) {
              await this.queueEdit(panelKey, () =>
                this.handleRemoveColumns(document, panelWebview, { modelName: payload.modelName, columnNames: [payload.columnName] }, activeStage));
            }
            break;
          }
          case 'removeColumns': {
            const payload = (message as { payload?: RemoveColumnsMessage['payload'] }).payload;
            const invalid = validateRemoveColumnsPayload(payload);
            if (invalid || !payload) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to remove columns: ${invalid}` } });
              break;
            }
            await this.queueEdit(panelKey, () =>
              this.handleRemoveColumns(document, panelWebview, payload, activeStage));
            break;
          }
          case 'updateColumns': {
            const payload = (message as { payload?: UpdateColumnsMessage['payload'] }).payload;
            const invalid = validateUpdateColumnsPayload(payload);
            if (invalid || !payload) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to update columns: ${invalid}` } });
              break;
            }
            await this.queueEdit(panelKey, () =>
              this.handleUpdateColumns(document, panelWebview, payload, activeStage));
            break;
          }
          case 'toggleColumnKey': {
            const payload = (message as { payload?: { modelName: string; columnName: string; keyType: 'PK' | 'FK' | 'NK'; value: boolean } }).payload;
            if (payload) {
              if (!isValidKeyType(payload.keyType)) {
                this.post(panelWebview, { type: 'error', payload: { message: `Unknown key type "${String(payload.keyType)}".` } });
                break;
              }
              await this.queueEdit(panelKey, () =>
                this.handleToggleColumnKey(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'addRelationship': {
            const payload = (message as { payload?: AddRelationshipMessage['payload'] }).payload;
            if (payload) {
              if (!isValidCardinality(payload.cardinality)) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to add relationship: unknown cardinality "${String(payload.cardinality)}".` } });
                break;
              }
              if (!isValidRelationshipRole(payload.role)) {
                this.post(panelWebview, { type: 'error', payload: { message: 'Failed to add relationship: the role must be text of at most 60 characters.' } });
                break;
              }
              // extraPairs first: the other two read every pair once it is valid.
              const linkError = validateExtraPairs(payload.extraPairs, payload) ?? validateRelationshipEnds(payload)
                ?? validateMarkKey(payload.markKey, payload) ?? validateRelationshipsFileChoice(payload.relationshipsFile);
              if (linkError) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to add relationship: ${linkError}` } });
                break;
              }
              telemetry.feature('addRelationship');
              await this.queueEdit(panelKey, () =>
                this.handleAddRelationship(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'renameModel': {
            const payload = (message as { payload?: { oldName: string; newName: string } }).payload;
            if (payload) {
              await this.queueEdit(panelKey, () =>
                this.handleRenameModel(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'removeModel': {
            const payload = (message as { payload?: { modelName: string } }).payload;
            if (payload) {
              await this.queueEdit(panelKey, () =>
                this.remove(document, panelWebview, panelKey, { modelNames: [payload.modelName] }));
            }
            break;
          }
          case 'removeModels': {
            const payload = (message as { payload?: { modelNames: string[] } }).payload;
            if (payload && Array.isArray(payload.modelNames) && payload.modelNames.length > 0) {
              await this.queueEdit(panelKey, () =>
                this.remove(document, panelWebview, panelKey, { modelNames: payload.modelNames }));
            }
            break;
          }
          case 'removeItems': {
            const payload = (message as { payload?: unknown }).payload;
            const itemsError = validateRemoveItemsPayload(payload);
            if (itemsError) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to remove the selection: ${itemsError}` } });
              break;
            }
            await this.queueEdit(panelKey, () =>
              this.remove(document, panelWebview, panelKey, payload as RemoveItemsMessage['payload']));
            break;
          }
          case 'undoRemoval': {
            const payload = (message as { payload?: unknown }).payload;
            if (validateRemovalId(payload)) {
              await this.queueEdit(panelKey, () => this.undoRemoval(document, panelWebview, panelKey, payload.id));
            }
            break;
          }
          case 'deleteRemovedFiles': {
            const payload = (message as { payload?: unknown }).payload;
            const removal = this.removals.get(panelKey);
            // Not queued: the question waits for an answer, and the delete takes its own turn in the queue.
            if (validateRemovalId(payload) && removal?.id === payload.id && removal.files.length > 0) {
              this.removals.delete(panelKey);
              await this.offerFileDeletion(document, removal.files);
            }
            break;
          }
          case 'removeRelationship': {
            const payload = (message as { payload?: RelationshipKey }).payload;
            if (payload) {
              await this.queueEdit(panelKey, () =>
                this.remove(document, panelWebview, panelKey, { relationships: [payload] }));
            }
            break;
          }
          case 'removeRelationships': {
            const payload = (message as { payload?: { relationships: RelationshipKey[] } }).payload;
            if (payload && Array.isArray(payload.relationships) && payload.relationships.length > 0) {
              await this.queueEdit(panelKey, () =>
                this.remove(document, panelWebview, panelKey, { relationships: payload.relationships }));
            }
            break;
          }
          case 'updateRelationship': {
            const payload = (message as { payload?: { fromModel: string; fromColumn: string; toModel: string; toColumn: string; cardinality: Cardinality } }).payload;
            if (payload) {
              if (!isValidCardinality(payload.cardinality)) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to update relationship: unknown cardinality "${String(payload.cardinality)}".` } });
                break;
              }
              await this.queueEdit(panelKey, () =>
                this.handleUpdateRelationship(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'editRelationship': {
            const payload = (message as { payload?: EditRelationshipMessage['payload'] }).payload;
            if (payload) {
              if (!isValidCardinality(payload.cardinality)) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to edit relationship: unknown cardinality "${String(payload.cardinality)}".` } });
                break;
              }
              if (!isValidRelationshipRole(payload.role)) {
                this.post(panelWebview, { type: 'error', payload: { message: 'Failed to edit relationship: the role must be text of at most 60 characters.' } });
                break;
              }
              // extraPairs first: the other two read every pair once it is valid.
              const linkError = validateNoRelationshipsFile(payload) ?? validateExtraPairs(payload.extraPairs, payload)
                ?? validateRelationshipEnds(payload) ?? validateMarkKey(payload.markKey, payload);
              if (linkError) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to edit relationship: ${linkError}` } });
                break;
              }
              await this.queueEdit(panelKey, () =>
                this.handleEditRelationship(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'addExistingModel': {
            const payload = (message as { payload?: { modelName: string; sourcePath?: string } }).payload;
            // A bad name or file path, in the handler's words.
            const payloadError = payload !== undefined ? validateAddExistingModelPayload(payload) : null;
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to add table: ${payloadError}` } });
              break;
            }
            if (payload) {
              telemetry.feature('addModel');
              await this.queueEdit(panelKey, () =>
                this.handleAddExistingModel(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'addExistingModels': {
            // Logical only, like addExistingModel: not in NON_MUTATION_TYPES.
            const payload = (message as { payload?: unknown }).payload;
            const payloadError = validateAddExistingModelsPayload(payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to add tables: ${payloadError}` } });
              break;
            }
            telemetry.feature('addModel');
            const picked = payload as { modelNames: string[]; sourcePaths?: string[] };
            await this.queueEdit(panelKey, () =>
              this.handleAddExistingModels(document, panelWebview, picked.modelNames, picked.sourcePaths ? { sourcePaths: picked.sourcePaths } : {}));
            break;
          }
          case 'dropTables': {
            // A Shift-drop of Table Library rows or Explorer table files. Logical
            // only, like addExistingModels: not in NON_MUTATION_TYPES.
            const payload = (message as { payload?: unknown }).payload;
            const payloadError = validateDropTablesPayload(payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to add the dropped tables: ${payloadError}` } });
              break;
            }
            await this.handleDropTables(document, panelWebview, panelKey, payload as DropTablesMessage['payload']);
            break;
          }
          case 'canvasFrame': {
            // Numbers only, kept per editor group for a glass sidebar drag's release (libraryDragReleased).
            const payload = (message as { payload?: unknown }).payload;
            if (validateCanvasFramePayload(payload)) break;
            const column = webviewPanel.viewColumn;
            if (column !== undefined) this.canvasFrames.set(column, { ...(payload as CanvasFrame) });
            break;
          }
          case 'addModelsFromDbt': {
            // Logical only: not in NON_MUTATION_TYPES, so the physical guard
            // above has already refused it there. The QuickPick runs outside
            // the edit queue (it can stay open for a while); the edit itself
            // is queued and re-reads the document.
            if (this.logicalOnly) {
              // No dbt project: nothing to list. The webview hides the button;
              // a stale or hand-sent message still gets an answer.
              void vscode.window.showInformationMessage(ADD_FROM_DBT_NEEDS_DBT_MESSAGE);
              break;
            }
            const payloadError = validateAddModelsFromDbtPayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to add tables from dbt: ${payloadError}` } });
              break;
            }
            await this.handleAddModelsFromDbt(document, panelWebview, panelKey);
            break;
          }
          case 'refreshManifest': {
            await vscode.commands.executeCommand('erdStudio.refreshManifest');
            break;
          }
          case 'viewFile': {
            // With a position (#186), land the cursor on the JSON mistake the
            // error screen names; the toolbar's View JSON sends none.
            const payload = (message as ViewFileMessage).payload;
            if (payload !== undefined && validateViewFilePayload(payload)) {
              const line = Math.min(payload.line, Math.max(document.lineCount, 1)) - 1;
              const position = new vscode.Position(line, (payload.column ?? 1) - 1);
              await vscode.commands.executeCommand('vscode.openWith', document.uri, 'default', {
                selection: new vscode.Range(position, position),
              });
            } else {
              await vscode.commands.executeCommand('vscode.openWith', document.uri, 'default');
            }
            break;
          }
          case 'layoutFinished': {
            // Usage telemetry only; writes nothing, so it is on the physical allowlist.
            const payload = (message as { payload?: unknown }).payload;
            if (validateLayoutFinishedPayload(payload)) {
              telemetry.feature(layoutFeature(payload.ms, payload.ok));
              if (!payload.ok) {
                telemetry.error('layoutFailed');
                if (payload.firstOpen) telemetry.error('firstLayoutFailed');
              }
              // 2.0 B17: the failure's class, size buckets and how far the
              // fallbacks got, the stack-safe fallback, a slow first-open layout.
              const big = canvasLayoutTelemetry(payload);
              for (const code of big.errors) telemetry.error(code);
              for (const feature of big.features) telemetry.feature(feature);
              // The real counts and message, for the ERD Studio log only (never sent).
              if (!payload.ok) log.warn(`[SemanticEditorProvider] ${layoutFailureLogLine('canvas', payload)}`);
              // A layout that worked but not as asked (a fallback, the grid): the page's description and the counts.
              else if (payload.log) log.info(`[SemanticEditorProvider] ${layoutDegradedLogLine('canvas', { ...payload, log: payload.log })}`);
            } else {
              log.warn('[SemanticEditorProvider] Ignoring a layoutFinished with a field out of range');
            }
            break;
          }
          case 'webviewError': {
            // Usage telemetry only (2.0 B13): the canvas crashed or hit an
            // uncaught error. Fixed kind and area only; the text stays in the
            // webview. Writes nothing, so it is on the physical allowlist.
            const payload = (message as { payload?: unknown }).payload;
            if (validateWebviewErrorPayload(payload)) {
              for (const code of webviewErrorCodes(payload.kind, payload.area)) telemetry.error(code);
              // A render crash always ends on the crash screen (the page's root boundary).
              if (payload.kind === 'render') this.markCrashed(panelKey, panelWebview);
            } else {
              log.warn('[SemanticEditorProvider] Ignoring a webviewError with an unknown kind or area');
            }
            break;
          }
          case 'crashFallback': {
            // The crash screen's buttons (CanvasCrashFallback). Writes nothing,
            // so it is on the physical allowlist. Telemetry counts the button only.
            const raw = (message as { payload?: unknown }).payload;
            // A known button with a bad area or detail still works (the button
            // never goes dead); only the extras are dropped.
            const action = (raw as { action?: unknown } | null | undefined)?.action;
            const payload = validateCrashFallbackPayload(raw)
              ? raw
              : isCrashFallbackAction(action) ? { action } : undefined;
            if (!payload) {
              log.warn('[SemanticEditorProvider] Ignoring a crashFallback with an unknown action');
              break;
            }
            if (payload !== raw) log.warn('[SemanticEditorProvider] Dropped a bad area or detail from a crashFallback');
            // A page that crashed before it ever said ready: the ready after this Reload is the new
            // page's (#320), and the new page gets 30 s of its own (#442).
            if (payload.action === 'reload') readyWatch.retried();
            await this.crashChoice(payload.action, panelKey, webviewPanel, document, crashFeedbackPrefill('canvas', payload), onUpdatedPage);
            break;
          }
          case 'openFieldsFile': {
            // The Detail panel's "Customise fields" link (editor only). Writes
            // nothing: it opens fields.yml, or an unsaved one holding the starting set.
            const payloadError = validateOpenFieldsFilePayload((message as { payload?: unknown }).payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            await vscode.commands.executeCommand(CUSTOMISE_FIELDS_COMMAND);
            break;
          }
          case 'openModelFile': {
            // Writes nothing, so it is on the physical allowlist.
            const payload = (message as OpenModelFileMessage).payload;
            const payloadError = validateOpenModelFilePayload(payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to open table file: ${payloadError}` } });
              break;
            }
            await this.handleOpenModelFile(payload.modelName, panelWebview, document);
            break;
          }
          case 'goToTable': {
            // The search's "Not on this diagram" hint. Writes nothing (physical allowlist).
            const payload = (message as { payload?: unknown }).payload;
            const payloadError = validateGoToTablePayload(payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to open Go to Table: ${payloadError}` } });
              break;
            }
            const query = (payload as { query?: string } | undefined)?.query?.trim();
            await vscode.commands.executeCommand(GO_TO_TABLE_COMMAND, query || undefined);
            break;
          }
          case 'showTableOnOtherDiagrams':
          case 'moveTable':
          case 'copyTablePath':
          case 'revealTableInLibrary': {
            // A table's context menu. Only moveTable writes (it moves files),
            // so it alone is left off the physical allowlist.
            const payload = (message as { payload?: unknown }).payload;
            const payloadError = validateTableActionPayload(payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            await this.handleTableAction(message.type, (payload as { modelName: string }).modelName.trim(), document, panelWebview);
            break;
          }
          case 'copyDbtCommand': {
            // The toolbar's dbt menu. Copies; runs nothing, writes nothing (physical allowlist).
            const payload = (message as { payload?: unknown }).payload;
            const payloadError = validateCopyDbtCommandPayload(payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: payloadError } });
              break;
            }
            await this.handleCopyDbtCommand(document, panelWebview, payload as CopyDbtCommandMessage['payload']);
            break;
          }
          // --- Feedback dialog -------------------------------------------
          // None of these writes a domain file, so all six are allowlisted in
          // NON_MUTATION_TYPES above. `submitFeedback` reports a rejected
          // payload as `feedbackSubmitted { ok: false }` rather than a bare
          // `error`, because the dialog sits over the toast and only clears its
          // busy flag on that reply; the rest take the generic error path.
          case 'requestFeedbackContext': {
            const payload = (message as RequestFeedbackContextMessage).payload;
            const validationError = validateRequestFeedbackContextPayload(payload);
            if (validationError) {
              this.post(panelWebview, {
                type: 'error',
                payload: { message: `Failed to load feedback context: ${validationError}` },
              });
              break;
            }
            telemetry.feature('feedbackOpened');
            try {
              await this.sendFeedbackContext(panelWebview, payload);
            } catch (err) {
              hostErrorLog.record('requestFeedbackContext', err);
              this.post(panelWebview, {
                type: 'error',
                payload: {
                  message: `Failed to load feedback context: ${err instanceof Error ? err.message : String(err)}`,
                },
              });
            }
            break;
          }
          case 'analyzeFeedback': {
            const payload = (message as AnalyzeFeedbackMessage).payload;
            const validationError = validateAnalyzeFeedbackPayload(payload);
            if (validationError) {
              this.post(panelWebview, {
                type: 'error',
                payload: { message: `Failed to analyse feedback: ${validationError}` },
              });
              break;
            }
            try {
              const result = await analyzeFeedback(this.context, {
                kind: payload.kind,
                kindChosenByUser: payload.kindChosenByUser,
                description: payload.description,
                context: payload.context,
                userInitiated: payload.trigger === 'user',
              });
              this.post(panelWebview, {
                type: 'feedbackAnalysis',
                payload: { requestId: payload.requestId, ...result },
              });
            } catch (err) {
              // analyzeFeedback is documented not to throw; if it ever does,
              // the dialog still needs a reply or its panel spins forever.
              hostErrorLog.record('analyzeFeedback', err);
              this.post(panelWebview, {
                type: 'feedbackAnalysis',
                payload: {
                  requestId: payload.requestId,
                  analysis: null,
                  error: ANALYSIS_FAILED_MESSAGE,
                },
              });
            }
            break;
          }
          case 'setLineStyle': {
            const payload = (message as SetLineStyleMessage).payload;
            const validationError = validateSetLineStylePayload(payload);
            if (validationError) {
              this.post(panelWebview, {
                type: 'error',
                payload: { message: `Failed to change the line style: ${validationError}` },
              });
              break;
            }
            // The webview has already switched. Once the write lands, the
            // configuration listener below tells every open canvas the
            // effective value (a workspace value wins over the user's, and
            // puts this toolbar back); a failed write puts it back here.
            try {
              await writeLineStyle(payload.lineStyle);
            } catch (err) {
              hostErrorLog.record('setLineStyle', err);
              this.postLineStyle(panelWebview);
              this.post(panelWebview, {
                type: 'error',
                payload: { message: 'ERD Studio could not save the line style in your settings.' },
              });
            }
            break;
          }
          case 'setTableSubtitle': {
            const payload = (message as SetTableSubtitleMessage).payload;
            const validationError = validateSetTableSubtitlePayload(payload);
            if (validationError) {
              this.post(panelWebview, {
                type: 'error',
                payload: { message: `Failed to change the line under the table names: ${validationError}` },
              });
              break;
            }
            // As `setLineStyle`: the webview has already switched, the
            // configuration listener tells every open canvas the value in
            // force once the write lands, and a failed write puts it back.
            try {
              await writeTableSubtitle(payload.tableSubtitle);
              // A workspace value outranks the user's: the canvas goes back to it, and says why.
              if (readTableSubtitle() !== payload.tableSubtitle) {
                this.postTableSubtitle(panelWebview);
                this.post(panelWebview, { type: 'canvasNotice', payload: { message: TABLE_SUBTITLE_WORKSPACE_NOTE } });
              }
            } catch (err) {
              hostErrorLog.record('setTableSubtitle', err);
              this.postTableSubtitle(panelWebview);
              this.post(panelWebview, {
                type: 'error',
                payload: { message: 'ERD Studio could not save the line under the table names in your settings.' },
              });
            }
            break;
          }
          case 'setFeedbackProvider': {
            const payload = (message as SetFeedbackProviderMessage).payload;
            const validationError = validateSetFeedbackProviderPayload(payload);
            if (validationError) {
              this.post(panelWebview, {
                type: 'error',
                payload: { message: `Failed to switch the analysis provider: ${validationError}` },
              });
              break;
            }
            try {
              await setAnalysisProviderChoice(payload.provider);
              // Reply with a whole fresh context, not just the new label: the
              // switch can change whether a tier resolves at all and whether
              // the first request has to be asked for by a click, and the
              // dialog reads both from `capabilities`.
              await this.sendFeedbackContext(panelWebview, {
                webviewErrors: payload.webviewErrors,
                domain: payload.domain,
              });
            } catch (err) {
              hostErrorLog.record('setFeedbackProvider', err);
              this.post(panelWebview, {
                type: 'error',
                payload: { message: describeProviderWriteFailure(err) },
              });
            }
            break;
          }
          case 'submitFeedback': {
            const payload = (message as SubmitFeedbackMessage).payload;
            const validationError = validateSubmitFeedbackPayload(payload);
            if (validationError) {
              this.post(panelWebview, {
                type: 'feedbackSubmitted',
                payload: { ok: false, error: validationError },
              });
              break;
            }
            try {
              const result = await submitFeedback(this.context, payload, payload.domain, { previewedLog: this.feedbackLogShown.get(panelWebview) });
              // The issue is filed in the user's own browser, so all we can
              // record is that a form was opened; the tracker reconciles it
              // against GitHub later. A comment on an existing thread files
              // nothing new and is deliberately not tracked.
              if (result.ok && result.commentedOn === undefined) {
                // Tracking is a convenience on top of a submission that has
                // already happened — a failed globalState write must never be
                // reported back as a failed report.
                try {
                  await this.reportTracking?.recordPending(payload.title, payload.kind);
                } catch (err) {
                  hostErrorLog.record('submitFeedback.recordPending', err);
                }
              }
              // `failure` is host-only; the dialog's message carries the sentence.
              const { ok, commentedOn, error } = result;
              this.post(panelWebview, {
                type: 'feedbackSubmitted',
                payload: { ok, ...(commentedOn !== undefined ? { commentedOn } : {}), ...(error !== undefined ? { error } : {}) },
              });
            } catch (err) {
              // Never the raw exception (#285): it is recorded for the next report.
              hostErrorLog.record('submitFeedback', err);
              this.post(panelWebview, {
                type: 'feedbackSubmitted',
                payload: { ok: false, error: reportNotOpenedMessage(false) },
              });
            }
            break;
          }
          case 'copyFeedbackReport': {
            const payload = (message as CopyFeedbackReportMessage).payload;
            const validationError = validateCopyFeedbackReportPayload(payload);
            if (validationError) {
              this.post(panelWebview, {
                type: 'error',
                payload: { message: `Failed to copy the report: ${validationError}` },
              });
              break;
            }
            try {
              await copyFeedbackReport(this.context, payload, payload.domain, { previewedLog: this.feedbackLogShown.get(panelWebview) });
            } catch (err) {
              hostErrorLog.record('copyFeedbackReport', err);
              this.post(panelWebview, {
                type: 'error',
                payload: {
                  message: `Failed to copy the report: ${err instanceof Error ? err.message : String(err)}`,
                },
              });
            }
            break;
          }
          case 'openFeedbackLink': {
            const payload = (message as OpenFeedbackLinkMessage).payload;
            const validationError = validateOpenFeedbackLinkPayload(payload);
            if (validationError) {
              this.post(panelWebview, {
                type: 'error',
                payload: { message: `Failed to open the link: ${validationError}` },
              });
              break;
            }
            try {
              if (payload.target === 'extension') {
                await vscode.commands.executeCommand(
                  'workbench.extensions.search',
                  '@id:liamwynne.erd-studio',
                );
                break;
              }
              const anchor = payload.comment ? '#issuecomment-new' : '';
              await vscode.env.openExternal(
                vscode.Uri.parse(`https://github.com/${GITHUB_REPO}/issues/${payload.issue}${anchor}`),
              );
            } catch (err) {
              hostErrorLog.record('openFeedbackLink', err);
              this.post(panelWebview, {
                type: 'error',
                payload: {
                  message: `Failed to open the link: ${err instanceof Error ? err.message : String(err)}`,
                },
              });
            }
            break;
          }
          case 'undo':
          case 'redo': {
            // Behind the edits already asked for: an Undo pressed while an edit is still being planned
            // (a relationship edit first reads the rest of a large library, #397) rewinds that edit, not
            // the one before it, which the edit would then leave unredoable.
            const command = message.type;
            await this.queueEdit(panelKey, () => this.handleUndoRedo(command, document, panelWebview, panelKey));
            break;
          }
          case 'updateModelRationale': {
            const payload = (message as { payload?: { modelName: string; rationale: Rationale } }).payload;
            const rationaleError = validateRationalePayload(payload);
            if (rationaleError || !payload) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to update design rationale: ${rationaleError ?? 'Missing payload.'}` } });
              break;
            }
            await this.queueEdit(panelKey, () =>
              this.handleUpdateModelRationale(document, panelWebview, payload, activeStage));
            break;
          }
          case 'updateModelDescription': {
            const payload = (message as { payload?: { modelName: string; description: string } }).payload;
            if (payload) {
              await this.queueEdit(panelKey, () =>
                this.handleUpdateModelDescription(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'updateModelGrain': {
            const payload = (message as { payload?: { modelName: string; grain: string } }).payload;
            if (payload) {
              await this.queueEdit(panelKey, () =>
                this.handleUpdateModelGrain(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'updateModelAlias': {
            const payload = (message as { payload?: { modelName: string; alias: string } }).payload;
            if (payload) {
              const aliasError = validateModelAliasPayload(payload);
              if (aliasError) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to update warehouse name: ${aliasError}` } });
                break;
              }
              await this.queueEdit(panelKey, () =>
                this.handleUpdateModelAlias(panelWebview, document, payload));
            }
            break;
          }
          case 'updateMeta': {
            const payload = (message as { payload?: UpdateMetaMessage['payload'] }).payload;
            const metaError = validateMetaPayload(payload);
            if (metaError || !payload) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to update metadata: ${metaError ?? 'Missing payload.'}` } });
              break;
            }
            await this.queueEdit(panelKey, () =>
              this.handleUpdateMeta(panelWebview, document, payload));
            break;
          }
          case 'updateModelRole': {
            const payload = (message as { payload?: { modelName: string; modelRole: string | null } }).payload;
            if (payload) {
              if (payload.modelRole != null && !isValidTableRole(payload.modelRole)) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to update table role: unknown role "${String(payload.modelRole)}".` } });
                break;
              }
              await this.queueEdit(panelKey, () =>
                this.handleUpdateModelRole(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'switchStage': {
            const payload = (message as { payload?: { stage: Stage; requestId?: number } }).payload;
            if (payload) {
              if (!isValidStage(payload.stage)) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to switch stage: unknown stage "${String(payload.stage)}".` } });
                break;
              }
              const requestId = typeof payload.requestId === 'number' && Number.isFinite(payload.requestId)
                ? payload.requestId
                : undefined;
              if (payload.stage === 'physical') { telemetry.feature('physicalStage'); telemetry.stage('physical'); }
              await this.handleSwitchStage(panelKey, document, panelWebview, payload.stage, requestId);
            }
            break;
          }
          case 'toggleDiscrepancy': {
            const payload = (message as { payload?: { enabled: boolean; compareAgainst?: Stage } }).payload;
            if (payload) {
              if (payload.enabled) telemetry.feature('compare');
              await this.handleToggleDiscrepancy(panelKey, document, panelWebview, payload);
            }
            break;
          }
          case 'applyCompareChanges': {
            const payload = (message as { payload?: unknown }).payload;
            const payloadError = validateApplyCompareChangesPayload(payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to change your design: ${payloadError}` } });
              break;
            }
            await this.queueEdit(panelKey, () =>
              this.handleApplyCompareChanges(panelKey, document, panelWebview, payload as ApplyCompareChangesMessage['payload']));
            break;
          }
          case 'requestDbtChanges': {
            const payload = (message as { payload?: unknown }).payload;
            const payloadError = validateRequestDbtChangesPayload(payload);
            if (payloadError) {
              this.post(panelWebview, { type: 'error', payload: { message: `Failed to write the request: ${payloadError}` } });
              break;
            }
            await this.handleRequestDbtChanges(panelKey, document, panelWebview, payload as RequestDbtChangesMessage['payload']);
            break;
          }
          case 'runDbtCompile': {
            telemetry.feature('dbtCompile');
            // Awaits only the start; the run's follow-up settles on its own.
            await runDbtCompile(this.workspaceRoot);
            break;
          }
          case 'runDbtParse': {
            // Records the `dbtParse` feature itself; the manifest watcher
            // refreshes this canvas once manifest.json appears, and a parse
            // that wrote it offers Open Physical view for this canvas.
            await runDbtParse(this.workspaceRoot, { origin: document.uri });
            break;
          }
          case 'reorderColumns': {
            const payload = (message as { payload?: { modelName: string; orderedNames: string[] } }).payload;
            if (payload) {
              await this.queueEdit(panelKey, () =>
                this.handleReorderColumns(document, panelWebview, payload, activeStage));
            }
            break;
          }
          case 'addAnnotation': {
            const payload = (message as { payload?: { id: string; text: string; x: number; y: number; color?: string } }).payload;
            if (payload) {
              const pointError = validatePoint(payload);
              if (pointError) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to add annotation: ${pointError}` } });
                break;
              }
              telemetry.feature('annotation');
              await this.queueEdit(panelKey, () =>
                this.handleAddAnnotation(document, panelWebview, payload));
            }
            break;
          }
          case 'updateAnnotation': {
            const payload = (message as { payload?: { id: string; text?: string; color?: string; linkedModel?: string | null; width?: number; height?: number } }).payload;
            if (payload) {
              const updateError = validateAnnotationUpdate(payload);
              if (updateError) {
                this.post(panelWebview, { type: 'error', payload: { message: `Failed to update annotation: ${updateError}` } });
                break;
              }
              await this.queueEdit(panelKey, () =>
                this.handleUpdateAnnotation(document, panelWebview, payload));
            }
            break;
          }
          case 'removeAnnotation': {
            const payload = (message as { payload?: { id: string } }).payload;
            if (payload && typeof payload.id === 'string') {
              await this.queueEdit(panelKey, () =>
                this.remove(document, panelWebview, panelKey, { annotationIds: [payload.id] }));
            }
            break;
          }
          case 'removeAnnotations': {
            const payload = (message as { payload?: { ids: string[] } }).payload;
            if (payload && Array.isArray(payload.ids) && payload.ids.length > 0) {
              await this.queueEdit(panelKey, () =>
                this.remove(document, panelWebview, panelKey, { annotationIds: payload.ids }));
            }
            break;
          }
          default:
            // A message type this host does not know — most likely webview /
            // host version skew after an update. Log rather than drop silently.
            telemetry.error('messageUnknownType');
            log.warn(`[SemanticEditorProvider] Ignoring unknown webview message type "${message.type}"`);
            break;
        }
      }),
    );

    const changeSubscription = vscode.workspace.onDidChangeTextDocument(async (e) => {
      // Any change to the diagram after a removal: the toast's Undo would rewind that change instead.
      if (e.contentChanges.length > 0 && e.document.uri.toString() === document.uri.toString()) this.withdrawRemoval(panelKey);
      // Cmd+Z / Cmd+Shift+Z on the canvas is VS Code's own undo, not the
      // toolbar's message: it rewinds the domain file and the model files the
      // edit wrote in memory only. Flush them as the toolbar's Undo does.
      const undoRedo = e.reason === vscode.TextDocumentChangeReason.Undo
        || e.reason === vscode.TextDocumentChangeReason.Redo;
      // A hold's mark (holdRefreshes) is not this canvas's undo.
      const heldByHold = this.heldPanels.has(panelKey);
      if (this.pendingUpdates.get(panelKey)) {
        const ours = undoRedo && (e.document.uri.toString() === document.uri.toString()
          || (webviewPanel.active && this.editedTablePaths.get(panelKey)?.has(e.document.uri.fsPath)));
        if (!ours) return;
        if (heldByHold) {
          // Pending only because a hold marked it (Convert, a bulk change), not
          // for an edit of this canvas: a native undo/redo it would flush below
          // is flushed when the hold releases, never dropped.
          this.undoWhileHeld.add(panelKey);
        } else if (!this.toolbarUndoRedo.has(panelKey)) {
          // A Cmd+Z while this canvas's own edit or flush is under way (a
          // second Cmd+Z during the first one's save, or one straight after a
          // drag): flushed once that work is done, never dropped. Dropped, it
          // left the documents it rewound dirty. The toolbar's own
          // Undo / Redo flushes what its command rewinds.
          this.scheduleNativeUndoFlush(document, panelWebview, panelKey);
        }
        return;
      }
      if (e.document.uri.toString() !== document.uri.toString()) {
        // A model file this canvas wrote — while the canvas has focus, so an
        // undo typed in that file's own tab stays the user's to save.
        if (undoRedo && webviewPanel.active && this.editedTablePaths.get(panelKey)?.has(e.document.uri.fsPath)) {
          this.scheduleNativeUndoFlush(document, panelWebview, panelKey);
        }
        return;
      }
      if (undoRedo) {
        this.scheduleNativeUndoFlush(document, panelWebview, panelKey);
        return;
      }
      // No text changed: the dirty state did (a save, including the flush's
      // own after an undo). Nothing to save or send again.
      if (e.contentChanges.length === 0) return;
      // A file deleted outside ERD Studio is not saved back into existence (#161).
      if (document.isDirty && fs.existsSync(document.uri.fsPath)) {
        // `save()` resolves false rather than throwing. The canvas is drawn
        // from the file on disk, so an unsaved document is not what it shows:
        // say so on the canvas until the document is saved or reverted.
        const saved = await saveWithoutFormatting(document);
        const entry = this.openPanels.get(panelKey);
        if (entry?.webview === panelWebview) entry.saveFailed = !saved && document.isDirty;
        if (!saved) log.warn(`[SemanticEditorProvider] ${document.uri.fsPath} could not be saved after a change: the canvas shows the file on disk`);
      }
      // The user (or a tool) just changed this very file: a file that is still
      // broken says so again, even with the message it had before.
      await this.sendSubjectAreaData(document, panelWebview, panelKey, { reshowError: true });
    });

    // The onboarding trail: the canvas went behind another tab and came back, or closed.
    const viewStateSubscription = webviewPanel.onDidChangeViewState((e) => {
      telemetry.canvasVisible(panelKey, e.webviewPanel.visible);
      readyWatch.visibility(e.webviewPanel.visible);
      // A gentle reveal waits for the canvas to be on screen before it measures what is in sight.
      this.post(panelWebview, { type: 'canvasVisibility', payload: { visible: e.webviewPanel.visible } } satisfies CanvasVisibilityMessage);
      if (e.webviewPanel.active && this.openPanels.get(panelKey)?.webview === panelWebview) {
        this.lastActivePanelKey = panelKey;
        // The safety net under the watchers: a canvas that gets the focus checks it still shows its files.
        void this.revalidateAgainstDisk(panelKey).catch((err) => {
          log.warn(`[SemanticEditorProvider] Check against the disk failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    });
    // The line style is the reader's setting: every open canvas follows a change, wherever it was made.
    const lineStyleSubscription = vscode.workspace.onDidChangeConfiguration((e) => {
      if (affectsLineStyle(e)) this.postLineStyle(panelWebview);
      if (affectsTableSubtitle(e)) this.postTableSubtitle(panelWebview);
      // erdStudio.dbml.offerConvert turned on or off: the Convert information button follows.
      if (e.affectsConfiguration(`erdStudio.${DBML_OFFER_CONVERT_SETTING}`)) void this.sendConvertOffer(panelKey);
    });
    webviewPanel.onDidDispose(() => {
      messageSubscription.dispose();
      changeSubscription.dispose();
      viewStateSubscription.dispose();
      lineStyleSubscription.dispose();
      readyWatch.dispose();
      // An open the close cut short is over: left running, its span would take the blame for every later hold (#474).
      openSpan.end('stopped: the tab was closed');
      telemetry.canvasClosed(panelKey);
      // Never `webviewPanel.webview` here: it throws once disposed, and the closed canvas
      // would stay in openPanels, where the next Table Library drag threw on its `visible`.
      this.forgetPanel(panelKey, panelWebview);
      this.backwardsDrawn.delete(document.uri.toString());
    });
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Extract the logical stage section from parsed domain JSON.
   * Returns a reference — mutations to the returned object mutate the parent.
   */
  private getStageSection(
    parsed: Record<string, unknown>,
    _stage: 'logical',
  ): Record<string, unknown> {
    if (!parsed.logical || typeof parsed.logical !== 'object') {
      parsed.logical = { models: [], relationships: [] };
    }
    return parsed.logical as Record<string, unknown>;
  }

  /**
   * Detect whether a parsed domain document uses v5 format (model name references).
   *
   * Delegates to the shared {@link detectSubjectAreaFormat} so reads and writes agree.
   * Throws for `legacy`/`hybrid` documents so a mutation never silently casts a
   * mixed or pre-v4 file into one branch — every caller runs inside a try/catch
   * that reports the error to the webview.
   */
  private isSubjectAreaV5(parsed: Record<string, unknown>): boolean {
    // A v6 file (#162) is held under the v5 keys: it is edited as v5 and written back as v6.
    if (isTableNamingDocument(parsed)) return true;
    const format = detectSubjectAreaFormat(parsed);
    const unsupported = describeUnsupportedSubjectAreaFormat(format, 'being edited', parsed);
    if (unsupported) {
      throw new EditRefused(unsupported);
    }
    return format === 'v5' || format === 'v6';
  }

  /**
   * Where a table created from this diagram goes. A DBML diagram: its layer
   * `L` and the schema folder `L` as `L/tables/` lists it (case aside), else
   * `L` (§2.4 step 2). A JSON diagram in a project that writes DBML
   * (a mixed one): its layer too, as for a DBML diagram, whatever
   * `groupsByFolder` says of the YAML tables. A JSON diagram whose new
   * tables are YAML: the layer folder, or undefined for the top level — only
   * when the diagram's directory is a configured layer AND the library has
   * opted into layer folders (see `groupsByFolder`).
   */
  /**
   * The schema folder a table created on the canvas of `document` goes to
   * when it is a DBML table (`schemaFolder`, the dialog's Schema field, when
   * it is a folder name; else the diagram's home, as the planner decides);
   * undefined where new tables are YAML.
   */
  private newDbmlTableSchema(document: vscode.TextDocument, schemaFolder: string | undefined): string | undefined {
    let home: string | DbmlTableHome | undefined;
    try {
      home = this.newTableFolder(document.uri.fsPath);
    } catch {
      return undefined;
    }
    if (home === undefined || typeof home === 'string') return undefined;
    return schemaFolder !== undefined && isSchemaFolderName(schemaFolder) ? schemaFolder : home.schema;
  }

  private newTableFolder(domainFilePath: string): string | DbmlTableHome | undefined {
    // One rule with the sync plan's new-table paths (syncPlanLibraryLookups).
    return this.tableLibraryService.newTableHomeFor(domainFilePath, new Set(this.layerService.getAllLayers().map((l) => l.id)));
  }

  /** {@link newTableFolder} for a JSON diagram's YAML table: the layer folder, or undefined for the top level (the same rule, `yamlTableFolderFor`). */
  private newYamlTableFolder(domainFilePath: string): string | undefined {
    return this.tableLibraryService.yamlTableFolderFor(domainFilePath, new Set(this.layerService.getAllLayers().map((l) => l.id)));
  }

  /**
   * A table's file relative to the semantic dir, for messages: the file that
   * holds it, else where the project puts a new one (`tables/…/x.dbml` in a
   * DBML project, `logical-models/…/x.yml` or `tables/…/x.yml` in a YAML one).
   */
  private libraryRelativePath(name: string): string {
    const filePath = this.tableLibraryService.findTableFile(name);
    if (filePath) return this.tableLibraryService.libraryRelativePath(filePath);
    try {
      return this.tableLibraryService.libraryRelativePath(this.tableLibraryService.pathForNewTable(name));
    } catch {
      return name;
    }
  }

  /**
   * Apply a mutation to a model stored in logical-models/{name}.yml (v5 path).
   * Reads the model, applies the mutator callback, and writes it back through
   * the same WorkspaceEdit as the domain file so both files form one undo step
   * (see `applySubjectAreaEdit` / `addTableFileEdits`). Nothing touches disk until
   * `vscode.workspace.applyEdit` succeeds.
   *
   * For handlers that also need to modify the domain file (e.g., cascade column rename
   * into relationships), pass a domainMutator callback.
   *
   * Throws if the model is not in the library (callers' catch blocks surface it).
   * Returns false when the WorkspaceEdit was rejected — callers must report that.
   */
  /**
   * Open a model's `logical-models` file in a text editor, with the cursor on
   * its load error when it has one.
   */
  private async handleOpenModelFile(modelName: string, webview: vscode.Webview, document: vscode.TextDocument): Promise<void> {
    let table: CanvasTable;
    try {
      table = this.canvasTable(document, modelName.trim());
    } catch (err) {
      this.post(webview, { type: 'error', payload: { message: err instanceof Error ? err.message : String(err) } });
      return;
    }
    // The member's own file (two schema folders may each hold a table of its name), else the table by name.
    const filePath = table.filePath ?? this.tableLibraryService.findTableFile(table.name);
    if (!filePath) {
      this.post(webview, { type: 'error', payload: { message: `Table "${modelName}" not found in the Table Library.` } });
      return;
    }
    const error = table.filePath !== undefined
      ? this.tableLibraryService.getTableFileErrorAt(table.filePath, table.name)
      : this.tableLibraryService.getTableFileError(table.name);
    await openTableFileAt(filePath, error?.line, error?.column);
  }

  /**
   * A table's canvas context menu: Show on Other Diagrams…, Move Table…,
   * Copy Path and Reveal in Table Library. Each acts on the table's library
   * file; a table with none (a dbt model the library does not have) is named
   * in the toast. Only Move Table writes, through its own command.
   */
  private async handleTableAction(
    action: 'showTableOnOtherDiagrams' | 'moveTable' | 'copyTablePath' | 'revealTableInLibrary',
    modelName: string,
    document: vscode.TextDocument,
    webview: vscode.Webview,
  ): Promise<void> {
    let table: CanvasTable;
    try {
      table = this.canvasTable(document, modelName);
    } catch (err) {
      this.post(webview, { type: 'error', payload: { message: err instanceof Error ? err.message : String(err) } });
      return;
    }
    if (action === 'showTableOnOtherDiagrams') {
      // The member's own file, where another schema folder has a table of its name: the other diagrams are those
      // that show that file's table. A name only one table has finds it by name, as always.
      const node = table.filePath !== undefined && this.tableLibraryService.isAmbiguousName(table.name)
        ? { type: 'model', name: table.name, filePath: table.filePath }
        : { type: 'model', name: modelName };
      await vscode.commands.executeCommand('erdStudio.openInDiagram', node, { excludeDiagram: document.uri.fsPath });
      return;
    }
    // The member's own file (two schema folders may each hold a table of its name), else the table by name.
    const filePath = table.filePath ?? this.tableLibraryService.findTableFile(table.name);
    if (!filePath) {
      this.post(webview, { type: 'error', payload: { message: `Table "${modelName}" not found in the Table Library.` } });
      return;
    }
    if (action === 'moveTable') {
      await vscode.commands.executeCommand(MOVE_TABLE_COMMAND, filePath);
    } else if (action === 'copyTablePath') {
      const shown = projectRelativePath(this.workspaceRoot, filePath);
      await vscode.env.clipboard.writeText(shown);
      vscode.window.setStatusBarMessage(`ERD Studio: Copied ${shown}`, 4000);
    } else if (table.filePath !== undefined && this.tableLibraryService.isAmbiguousName(table.name)) {
      // That member's own row: another schema folder has a table of its name.
      await vscode.commands.executeCommand(REVEAL_IN_TABLE_LIBRARY_COMMAND, table.name, table.filePath);
    } else {
      await vscode.commands.executeCommand(REVEAL_IN_TABLE_LIBRARY_COMMAND, table.name);
    }
  }

  /**
   * The toolbar's dbt menu (`copyDbtCommand`, GitHub #378): put
   * `dbt <verb> --select …` on the clipboard for the selected tables, or for
   * every table on the diagram, and say what was copied (`canvasNotice`).
   * Each table's dbt model, and whether it is in dbt at all, is the node the
   * physical stage finds it as (`dbtNodeNamesOf`, the lookup
   * `buildPhysicalSubjectArea` uses), in dbt's own spelling: `--select`
   * compares names exactly. Past `DBT_COMMAND_MAX_LENGTH`, with nothing
   * selected, the diagram's selector is copied while selectors.yml is current
   * and selects every model the list names (`selectorNameGaps`). Runs
   * nothing and writes no file, on either stage; in a folder without dbt it
   * says so and copies nothing.
   */
  private async handleCopyDbtCommand(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: CopyDbtCommandMessage['payload'],
  ): Promise<void> {
    const notice = (message: string): void => {
      this.post(webview, { type: 'canvasNotice', payload: { message } } satisfies CanvasNoticeMessage);
    };
    if (this.logicalOnly) {
      notice(DBT_COMMAND_NEEDS_DBT_MESSAGE);
      return;
    }
    try {
      const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
      const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
      const catalog = await this.loadCatalog();
      const unified = this.subjectAreaService.getSubjectArea(document.uri.fsPath, { dbtKeyIndex: dbtKeyIndexOf(ymlData, manifest) });
      const dbtNodes = this.subjectAreaService.dbtNodeNamesOf(unified, ymlData, manifest, catalog);
      const tables: DbtCommandTable[] = unified.logical.models.map((model) => ({
        name: model.name,
        dbtModel: dbtNodes.get(model.name.toLowerCase()) ?? null,
      }));
      const result = buildDbtCommand({
        verb: payload.verb,
        tables,
        selected: payload.tables?.map((name) => name.trim()),
        // selectors.yml lists a table by its name on the diagram: its selector
        // stands in for the list only when it selects every model the list
        // names (the rule Regenerate dbt selectors.yml reports by).
        currentSelector: () => {
          const selector = this.selectorsService.currentSelectorMembersFor(document.uri.fsPath);
          return selector && selectorNameGaps(tables, selector.members).length === 0 ? selector.name : undefined;
        },
      });
      if (result.kind === 'copy') await vscode.env.clipboard.writeText(result.text);
      notice(result.message);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Copying a dbt command failed: ${message}`, err);
      this.post(webview, { type: 'error', payload: { message: `Failed to copy a dbt command: ${message}` } });
    }
  }

  /**
   * The one way a handler turns a canvas message's table name into a table
   * (the diagram boundary). On a DBML diagram, `text` is resolved among the
   * diagram's own members (`DiagramMemberTable`: its reference, its
   * `<schema>.<name>`, or a bare name one member has), and the table is the
   * file that member's `use` line reads: `id` and `filePath`. Text that names
   * no member is the table's name, as it always was (a table removed in
   * another tab, one the library does not have), unless two schema folders
   * each hold a table of that name: then it is refused ("not on this
   * diagram"), never answered with one of them. A member whose `use` line
   * names no listed file is named by its bare name, and only while no other
   * table has that name. Anywhere else the text is the table's name.
   * `members` is the diagram's member table when the caller already parsed
   * it (a handler resolving many names parses the diagram once).
   */
  private canvasTable(document: vscode.TextDocument, text: string, members?: DiagramMemberTable): CanvasTable {
    if (!this.schemaScoped() || !this.isDbmlDocument(document)) return { ref: text, name: text, library: text };
    const row = (members ?? this.parseSubjectAreaFile(document).members)?.resolve(text);
    if (!row) {
      // A name no other table shares acts by name; a shared name, or another table's `<schema>.<name>`, would pick one.
      const found = this.tableLibraryService.resolveLibraryRef(text);
      if (found.kind === 'missing' || (found.kind === 'found' && sameName(found.entry.name, text))) return { ref: text, name: text, library: text };
      throw new EditRefused(`Table "${text}" is not on this diagram.`);
    }
    const filePath = row.path !== undefined && !row.path.startsWith('../') ? this.tableLibraryService.semanticAbsolute(row.path) : undefined;
    const entry = filePath !== undefined ? this.tableLibraryService.tableEntryAt(filePath) : undefined;
    if (entry?.id !== undefined && !entry.shadowedBy) {
      return { ref: row.ref, name: row.name, id: entry.id, filePath: entry.filePath, library: this.tableLibraryService.libraryRef(entry.id) ?? row.name };
    }
    if (row.path !== undefined && this.tableLibraryService.isAmbiguousName(row.name)) {
      throw new EditRefused(`Can't edit "${row.ref}": its file ${row.path} is not in the Table Library, and more than one table is named ${row.name}.`);
    }
    return { ref: row.ref, name: row.name, library: row.name };
  }

  /**
   * The identities of the DBML diagram `document`'s members (the table files
   * their `use` lines read), and the names of members read by name alone.
   */
  private memberIdentities(document: vscode.TextDocument): { ids: Set<string>; names: Set<string> } {
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const row of this.parseSubjectAreaFile(document).members?.rows ?? []) {
      if (row.id !== undefined) ids.add(tableIdKey(row.id));
      else names.add(row.name.toLowerCase());
    }
    return { ids, names };
  }

  /**
   * What another diagram calls the canvas table `table` (`storage` its
   * format, `members` its members when it is DBML), for the relationship
   * copies it keeps of its own: told apart by identity, a DBML diagram by
   * the member whose `use` line reads the table's file (undefined where it
   * shows none), a JSON diagram by the table's name only where that name
   * reads this table (the library's first file of it). Anywhere else the
   * name the canvas gave, as always.
   */
  private nameOnOtherDiagram(table: CanvasTable, storage: 'json' | 'dbml', members?: DiagramMemberTable): string | undefined {
    if (table.id === undefined) return table.ref;
    if (storage === 'dbml') return members?.memberOf(table.id)?.ref;
    const byName = this.tableLibraryService.findTableFile(table.name);
    return table.filePath === undefined || (byName !== null && samePath(byName, table.filePath)) ? table.name : undefined;
  }

  /**
   * Refuse an edit from a JSON diagram that names `name` when two schema
   * folders each hold a table of that name (owner decision F): a JSON
   * diagram names tables by name alone, so it cannot say which one to change.
   * The sentence names both schema folders and says where the edit can be made.
   */
  private refuseSharedNameOnJsonDiagram(name: string): void {
    if (!this.tableLibraryService.isAmbiguousName(name)) return;
    throw new EditRefused(`Can't change "${name}" from this diagram: the schema folders ${this.foldersNamed(name)} each have a table called ${name}, and a JSON diagram names tables by name alone. Make the change on a DBML diagram that shows the table.`);
  }

  /** The schema folders that each have a table called `name`, in words ("bqs and ccc"). */
  private foldersNamed(name: string): string {
    const folders = this.tableLibraryService.tablesNamed(name).map((entry) => entry.folder);
    return folders.length > 2 ? `${folders.slice(0, -1).join(', ')} and ${folders[folders.length - 1]}` : folders.join(' and ');
  }

  /**
   * Why the table files `files` (absolute, index for index with `names`)
   * cannot be added to the JSON diagram they are being added to, or null
   * (owner decision F): a JSON diagram names tables by name alone, and a
   * name two schema folders share reads the library's first table of it, so
   * any other table of that name cannot join it.
   */
  private sharedNameAddRefusal(names: readonly string[], files: readonly string[]): string | null {
    const i = names.findIndex((name, at) => {
      if (!this.tableLibraryService.isAmbiguousName(name)) return false;
      const byName = this.tableLibraryService.findTableFile(name);
      return byName === null || files[at] === undefined || !samePath(byName, files[at]);
    });
    if (i < 0) return null;
    const name = names[i];
    return `Can't add "${name}" to this diagram: the schema folders ${this.foldersNamed(name)} each have a table called ${name}, and a JSON diagram names tables by name alone. Add it to a DBML diagram.`;
  }

  /**
   * Whether the canvas resolves tables through the diagram boundary (by the
   * files its members' `use` lines read): always, for the Table Library; a
   * library double in a test that has no identity lookups names tables by
   * name alone.
   */
  private schemaScoped(): boolean {
    return typeof (this.tableLibraryService as Partial<Pick<import('../services/logicalModelService').TableLibraryService, 'hasSharedNames'>>).hasSharedNames === 'function';
  }

  /** Whether two schema folders each hold a table of one name (false for a library double without the lookup). */
  private librarySharesNames(): boolean {
    return (this.tableLibraryService as Partial<Pick<import('../services/logicalModelService').TableLibraryService, 'hasSharedNames'>>).hasSharedNames?.() === true;
  }

  /** The library model of a canvas table: by its identity where it has one, else by its name. */
  private canvasModel(table: CanvasTable): SemanticTable | null {
    return this.tableLibraryService.getTable(table.id ?? table.name);
  }

  /**
   * Every library table as the library's relationship lookups name it, for
   * the one relationship planner (`planRelationshipWrite`) and the cascades
   * that rewrite other tables' relationships: told apart by identity, each
   * is named by its library reference (`<schema>.<name>` where two schema
   * folders share its name), and `save` turns a model those change back
   * into a save of its own file under its own name (by its identity).
   * Otherwise the library's tables by name, saved by name, as always.
   * `only` (library references) limits it, where a name is shared, to the
   * tables those name: a caller that needs a few tables reads only them.
   */
  private libraryTables(only?: Iterable<string>): { models: SemanticTable[]; save: (model: SemanticTable) => TableFileSave } {
    // While no two schema folders share a name, every table's library reference is its name.
    if (!this.librarySharesNames()) return { models: this.tableLibraryService.listTables(), save: (model) => ({ model }) };
    const ids = new Map<string, TableId>();
    const models: SemanticTable[] = [];
    const entries = only === undefined
      ? this.tableLibraryService.listTableFiles()
      : [...new Set([...only].map((ref) => ref.toLowerCase()))].flatMap((ref) => {
        const found = this.tableLibraryService.resolveLibraryRef(ref);
        return found.kind === 'found' ? [found.entry] : [];
      });
    for (const entry of entries) {
      if (entry.shadowedBy || entry.id === undefined) continue;
      const model = this.tableLibraryService.getTable(entry.id);
      if (!model) continue;
      const ref = this.tableLibraryService.libraryRef(entry.id) ?? model.name;
      ids.set(ref.toLowerCase(), entry.id);
      models.push(ref === model.name ? model : { ...model, name: ref });
    }
    return {
      models,
      save: (model) => {
        const id = ids.get(model.name.toLowerCase());
        return id !== undefined ? { model: { ...model, name: id.name }, from: id } : { model };
      },
    };
  }

  /**
   * {@link libraryTables}' models (every library table, named as the
   * library's relationships name it), read a slice at a time with a yield
   * between slices (`listTablesWithFilesSliced`): for the relationship survey,
   * which only counts. Null when the library changed meanwhile. A large
   * DBML library's files are parsed in the parse pool first (`prefetchPlan`
   * over `libraryReadPlan`), so a large relationships file is never parsed
   * in this thread; the slices are then served from the caches.
   */
  private async libraryTablesSliced(reason = 'the relationship survey'): Promise<SemanticTable[] | null> {
    const library = this.tableLibraryService;
    await this.prefetchWholeLibrary(reason);
    const tables = await library.listTablesWithFilesSliced(yieldToEventLoop);
    if (tables === null) return null;
    if (!this.librarySharesNames()) return tables.map(({ model }) => model);
    return library.withIndexSnapshot(() => tables.flatMap(({ model, entry }) => {
      if (entry.id === undefined) return [];
      const ref = library.libraryRef(entry.id) ?? model.name;
      return [ref === model.name ? model : { ...model, name: ref }];
    }));
  }

  /**
   * The two names of the DBML diagram `document`'s tables, where the library
   * tells tables apart by identity: `toLibrary` turns what the diagram calls a
   * member into what the library's relationships call it, `toDiagram` back.
   * A name that is not a member's passes as it is. Undefined anywhere else
   * (the two names are one).
   */
  private diagramLibraryRefs(document: vscode.TextDocument): { toLibrary: (ref: string) => string; toDiagram: (ref: string) => string } | undefined {
    if (!this.schemaScoped() || !this.isDbmlDocument(document)) return undefined;
    const members = this.parseSubjectAreaFile(document).members;
    if (!members) return undefined;
    const toDiagram = new Map<string, string>();
    const toLibrary = new Map<string, string>();
    for (const row of members.rows) {
      const entry = row.path !== undefined && !row.path.startsWith('../')
        ? this.tableLibraryService.tableEntryAt(this.tableLibraryService.semanticAbsolute(row.path))
        : undefined;
      const library = entry?.id !== undefined && !entry.shadowedBy ? this.tableLibraryService.libraryRef(entry.id) : undefined;
      if (library === undefined) continue;
      if (!toDiagram.has(library.toLowerCase())) toDiagram.set(library.toLowerCase(), row.ref);
      if (!toLibrary.has(row.ref.toLowerCase())) toLibrary.set(row.ref.toLowerCase(), library);
    }
    return {
      toLibrary: (ref) => toLibrary.get(ref.toLowerCase()) ?? toLibrary.get(members.resolve(ref)?.ref.toLowerCase() ?? '') ?? ref,
      toDiagram: (ref) => toDiagram.get(ref.toLowerCase()) ?? ref,
    };
  }

  /**
   * Why a model cannot be edited: its file has a YAML error (the file exists
   * but is broken), else the old "not found" wording.
   */
  private tableUnavailableMessage(modelName: string, table?: CanvasTable): string {
    const error = table?.filePath !== undefined
      ? this.tableLibraryService.getTableFileErrorAt(table.filePath, table.name)
      : this.tableLibraryService.getTableFileError(modelName);
    if (error) {
      const where = error.line !== undefined ? ` on line ${error.line}` : '';
      if (error.kind === 'read') return `Can't edit "${modelName}": its file could not be read.`;
      // A file started by hand (#416): nothing in it to edit yet.
      if (isNoTableError(error)) return `Can't edit "${modelName}": its file has no Table in it yet.`;
      return error.mergeConflict
        ? `Can't edit "${modelName}": its file has an unresolved git merge conflict${where}.`
        : `Can't edit "${modelName}": its file has a ${error.kind.startsWith('dbml') ? 'DBML' : 'YAML'} error${where}.`;
    }
    return `Table "${modelName}" not found in the Table Library.`;
  }

  /**
   * Whether this project keeps relationships in the model library (#126) —
   * see `usesLibraryRelationships` for the opt-in rule.
   *
   * `models` may be a function that lists the library's tables. Listing them
   * reads every table file, so a caller that has not read them yet passes the
   * function, and it runs only when the rule needs it: never in a DBML
   * library (the rule's first clause, answered from the file listing), and
   * never in a project whose diagrams hold no relationships. A first canvas
   * open asks this through `maybeOfferRelationshipMove`, straight after the
   * diagram is posted; reading the library there held the extension host for
   * as long as every table takes to parse.
   */
  private relationshipsInLibrary(
    models: readonly SemanticTable[] | (() => readonly SemanticTable[]),
    document?: vscode.TextDocument,
  ): boolean {
    // A DBML diagram holds no relationships (D5): they live in the table library.
    if (document && this.isDbmlDocument(document)) return true;
    // The rule's DBML clause decides it alone, so nothing is read for the other clauses.
    const dbmlLibrary = this.libraryHoldsDbml();
    const semanticDir = path.relative(this.workspaceRoot, path.dirname(this.tableLibraryService.getTablesDir()));
    return usesLibraryRelationships(
      models,
      dbmlLibrary ? 0 : this.subjectAreaService.countSubjectAreaFileRelationships(this.workspaceRoot, semanticDir),
      dbmlLibrary ? false : this.tableLibraryService.hasUnreadableRelationships(),
      dbmlLibrary,
    );
  }

  /**
   * Whether the table library holds a DBML table or relationships file. A
   * library double without the method (older tests) holds none.
   */
  private libraryHoldsDbml(): boolean {
    const lib = this.tableLibraryService as Partial<Pick<import('../services/logicalModelService').TableLibraryService, 'hasDbmlLibrary'>>;
    return typeof lib.hasDbmlLibrary === 'function' ? lib.hasDbmlLibrary.call(this.tableLibraryService) : false;
  }

  /**
   * Why `name` cannot join the DBML diagram `document`, or null (D20): an
   * existing YAML table cannot (a `use` line cannot point at a `.yml`), and a
   * new table's name must be safe as a file name. Null for a JSON diagram.
   */
  private dbmlMemberProblem(document: vscode.TextDocument, name: string): string | null {
    if (!this.isDbmlDocument(document)) return null;
    // A name two schema folders share names neither table (owner decision H): only its file says which.
    if (this.schemaScoped() && this.tableLibraryService.isAmbiguousName(name)) {
      return `"${name}" cannot be added by its name: the schema folders ${this.foldersNamed(name)} each have a table called ${name}. ` +
        `Add the one you mean with ${ADD_EXISTING_TABLES_LABEL}, which lists each by its file.`;
    }
    const storage = this.tableLibraryService.tableStorage(name);
    if (storage === 'yaml') return `"${name}" is a YAML table, and a DBML diagram can only show DBML tables. ${DBML_CONVERT_FIRST_MESSAGE}.`;
    return storage === undefined ? validateNewDbmlTableName(name) : null;
  }

  /**
   * The table file a dbt model called `name` is on the DBML diagram
   * `document`, where tables in two or more schema folders have its name:
   * the one in the schema folder its table goes to (its dbt custom schema,
   * else the diagram layer's own), the rule Draw from dbt resolves it by
   * (owner decision H, `dbtModelTableOfSharedName`). Undefined for a JSON
   * diagram, a name one table has (added by its name, as always), and a
   * shared name no schema folder agrees with ({@link dbmlMemberProblem}
   * refuses that one).
   */
  private dbtModelFileOnDiagram(document: vscode.TextDocument, name: string, ymlData: YmlData, manifest: ManifestData): TableFileEntry | undefined {
    if (!this.schemaScoped() || !this.isDbmlDocument(document) || !this.tableLibraryService.isAmbiguousName(name)) return undefined;
    const home = this.newDbmlTableSchema(document, undefined);
    if (home === undefined) return undefined;
    const entry = dbtModelTableOfSharedName(name, home, this.tableLibraryService, ymlData, manifest);
    return entry !== undefined && entry.storage === 'dbml' && entry.id !== undefined && !entry.shadowedBy ? entry : undefined;
  }

  /**
   * The own names of the DBML diagram `document`'s members (`addresse` for a
   * member the diagram calls `ccc.addresse`, because another member has its
   * name), for the lookups that name a changed table by its name alone. Empty
   * for a JSON diagram, and for one that does not parse.
   */
  private dbmlMemberNames(document: vscode.TextDocument): string[] {
    if (!this.isDbmlDocument(document)) return [];
    try {
      return (this.parseSubjectAreaFile(document).members?.rows ?? []).map((row) => row.name);
    } catch {
      return [];
    }
  }

  /** Whether `document` is a DBML diagram (`.dbml`). */
  private isDbmlDocument(document: vscode.TextDocument): boolean {
    return codecFor(document.uri.fsPath).storage === 'dbml';
  }

  /**
   * Relationships an add-models edit would put in this domain file, sent to
   * their from-models' library files instead when the project keeps them
   * there (#126). `newModels` are the models the same edit creates.
   */
  private routeAddedRelationships(
    document: vscode.TextDocument,
    added: readonly Relationship[],
    newModels: readonly SemanticTable[],
  ): { kept: Relationship[]; saves: SemanticTable[]; unstored?: string } {
    if (this.isDbmlDocument(document)) {
      // A DBML diagram holds no relationships (D5): every one goes to the
      // library. One whose many-side table cannot be read has nowhere to go:
      // the edit says so (`unstored`) rather than drop it without a word.
      const { kept, changed } = routeToLibrary(added, newModels, (name) => this.tableLibraryService.getTable(name), []);
      const unstored = describeUnstoredRelationships(kept);
      return { kept: [], saves: [...newModels, ...changed.filter((m) => !newModels.includes(m))], ...(unstored ? { unstored } : {}) };
    }
    if (added.length === 0 || !this.relationshipsInLibrary(() => this.tableLibraryService.listTables())) {
      return { kept: [...added], saves: [...newModels] };
    }
    // A link another diagram still draws from its own copy stays in this
    // file: a library entry would take that diagram's drawing over (#133).
    const semanticDir = path.relative(this.workspaceRoot, path.dirname(this.tableLibraryService.getTablesDir()));
    const here = path.resolve(document.uri.fsPath);
    const others = drawnDiagramCopies(readSubjectAreaRelationships(this.subjectAreaService, this.workspaceRoot, semanticDir)
      .filter((d) => path.resolve(d.filePath) !== here));
    const { kept, changed } = routeToLibrary(added, newModels, (name) => this.tableLibraryService.getTable(name), others);
    const saves = [...newModels, ...changed.filter((m) => !newModels.includes(m))];
    return { kept, saves };
  }

  /**
   * Offer an existing project the move to shared relationships (#126): once a
   * session, never after "Don't Ask Again", and only where it helps — the
   * project still keeps relationships per diagram, and at least one of them
   * has its two models together in more than one diagram. Writes nothing; the
   * command it opens explains the move and asks before changing a file.
   */
  private async maybeOfferRelationshipMove(): Promise<boolean> {
    if (this.relationshipMoveOffered) return false;
    this.relationshipMoveOffered = true;
    try {
      if (this.context.workspaceState?.get<boolean>(RELATIONSHIP_MOVE_DECLINED_KEY)) return false;
      if (this.relationshipsInLibrary(() => this.tableLibraryService.listTables())) return false;
      const semanticDir = path.relative(this.workspaceRoot, path.dirname(this.tableLibraryService.getTablesDir()));
      const shared = sharedRelationshipCount(readSubjectAreaRelationships(this.subjectAreaService, this.workspaceRoot, semanticDir));
      if (shared === 0) return false;
      telemetry.feature('relMoveOffered');
      const choice = await vscode.window.showInformationMessage(
        `Relationships can now be defined once and shared. ${shared === 1 ? '1 relationship here is' : `${shared} relationships here are`} ` +
        'kept as a separate copy in each diagram that shows it. Move them to the Table Library so each is defined once?',
        'Review the Move…',
        'Not Now',
        "Don't Ask Again",
      );
      if (choice === 'Review the Move…') {
        telemetry.feature('relMoveReview');
        try {
          await vscode.commands.executeCommand('erdStudio.moveRelationshipsToLibrary');
        } catch (err) {
          // The move reports its own failures; anything that escapes it is
          // still the user's to see, never only a console line.
          telemetry.error('relMoveFailed');
          log.error('[SemanticEditorProvider] Move Relationships to Table Library failed:', err);
          // Never the raw exception (#204): the move never started, and the failure is ours.
          const title = 'Move Relationships to Table Library';
          const doing = 'while starting the move';
          const choice = await vscode.window.showErrorMessage(oursMessage(title, doing, 'nothing was changed'), SEND_FEEDBACK_BUTTON, SHOW_LOGS_BUTTON);
          if (choice === SEND_FEEDBACK_BUTTON) {
            void vscode.commands.executeCommand('erdStudio.reportBug', feedbackPrefill(title, doing, err));
          } else if (choice === SHOW_LOGS_BUTTON) {
            void vscode.commands.executeCommand(SHOW_LOGS_COMMAND);
          }
        }
      } else if (choice === "Don't Ask Again") {
        telemetry.feature('relMoveDeclined');
        await this.context.workspaceState?.update(RELATIONSHIP_MOVE_DECLINED_KEY, true);
      } else {
        telemetry.feature('relMoveNotNow');
      }
      // Only the move itself turns backwards copies round; after Not Now the next offer may still ask.
      return choice === 'Review the Move…';
    } catch (err) {
      log.warn('[SemanticEditorProvider] Relationship move offer skipped:', err);
      return false;
    }
  }

  /**
   * The relationship offers a canvas's `ready` may make, one at a time: the
   * move to the model library first — it also turns backwards copies round —
   * and, unless the user chose the move, the offer to turn round this
   * diagram's relationships drawn backwards (#163).
   */
  private async offerRelationshipPrompts(...args: Parameters<SemanticEditorProvider['offerRelationshipPromptsNow']>): ReturnType<SemanticEditorProvider['offerRelationshipPromptsNow']> {
    return inSpan(canvasLog, 'Relationship offers and survey', () => this.offerRelationshipPromptsNow(...args), { group: 'open' });
  }

  /** {@link offerRelationshipPrompts}, without its span. */
  private async offerRelationshipPromptsNow(document: vscode.TextDocument, webview: vscode.Webview, panelKey: string): Promise<void> {
    // At most one prompt per canvas open (#182): the DBML conversion's (§6.4)
    // first, then the naming migration's; either, when it is made, leaves
    // #126's and #163's offers for a later open.
    if (await this.maybeOfferDbmlConversion()) return;
    if (await this.maybeOfferNamingMigration()) return;
    if (await this.maybeOfferRelationshipMove()) return;
    // Just imported with no relationships: the suggestion offer, instead of the turn-round one (it has none to offer).
    if (await this.maybeOfferSuggestionsAfterImport(document, panelKey)) return;
    await this.maybeOfferTurnRound(document, webview, panelKey);
  }

  /** Wire the background read of the table library, which steps aside while a canvas is busy. */
  setLibraryWarmUp(warmUp: { noteForegroundWork(): void } | undefined): void {
    this.libraryWarmUp = warmUp;
  }

  /** The onboarding guide's host (Show Me Around, `src/providers/guideWiring.ts`); the extension sets it once. */
  private onboardingGuide: {
    takeCanvas(): CanvasGuideStart | undefined;
    startOnCanvas(): CanvasGuideStart;
    onCanvasAction(action: GuideActionPayload): void;
  } | undefined;

  /** Wire the onboarding guide (phase B runs on a canvas); the extension calls it once. */
  setOnboardingGuide(guide: SemanticEditorProvider['onboardingGuide']): void {
    this.onboardingGuide = guide;
  }

  /**
   * Show Me Around on the active canvas: phase B starts there now. False when
   * no canvas of ours is the active tab, or it has not loaded its diagram yet.
   */
  startGuideOnActiveCanvas(): boolean {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (!(input instanceof vscode.TabInputCustom) || !this.onboardingGuide) return false;
    const panel = this.openPanels.get(input.uri.toString());
    if (!panel?.loaded) return false;
    this.post(panel.webview, { type: 'guideStart', payload: this.onboardingGuide.startOnCanvas() });
    return true;
  }

  /** Wire the window session's one-prompt gate; the extension calls it once. */
  setSessionPrompts(gate: { claim(kind: SessionPromptKind): boolean }): void {
    this.sessionPrompts = gate;
  }

  /** Wire Convert Project to DBML's offer (§6.4); the extension calls it once. */
  setDbmlConversion(
    candidates: DbmlConversionHooks['candidates'],
    run: DbmlConversionHooks['run'],
    goesNowhere?: DbmlConversionHooks['goesNowhere'],
  ): void {
    this.dbmlConversion = { candidates, run, ...(goesNowhere ? { goesNowhere } : {}) };
  }

  /**
   * Whether the canvas's information button about converting shows
   * (`convertOffer`): exactly the Convert offer's checks
   * (`convertOfferApplies`): YAML or mixed, not declined with Don't Ask Again
   * here, `erdStudio.dbml.offerConvert` on, something to convert, no layer
   * called `tables`, and not a run that was refused or left only files to fix
   * with nothing changed since (its button would only lead to the same
   * refusal; the sidebar row still offers it, and the button comes back once a
   * file changes). Never the once-a-session flag or the window's one prompt:
   * the button is not a prompt. False when Convert is not wired, or on a
   * failure (the canvas works without it).
   */
  private convertInfoShows(): boolean {
    const hooks = this.dbmlConversion;
    if (!hooks) return false;
    try {
      return convertOfferApplies({
        storage: this.tableLibraryService.projectStorage(),
        declined: this.context.workspaceState?.get<boolean>(DBML_CONVERSION_DECLINED_KEY) === true,
        offerSetting: getErdStudioSetting<boolean>(DBML_OFFER_CONVERT_SETTING, true) !== false,
        candidates: hooks.candidates,
        goesNowhere: () => hooks.goesNowhere?.() === true,
      });
    } catch (err) {
      log.warn(`[SemanticEditorProvider] The Convert information button skipped: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Post `convertOffer` to one canvas on the logical stage (never the physical one). */
  private postConvertOffer(panelKey: string, show: boolean): void {
    const entry = this.openPanels.get(panelKey);
    if (!entry || entry.activeStage !== 'logical' || this.disposedWebviews.has(entry.webview)) return;
    this.post(entry.webview, { type: 'convertOffer', payload: { show } });
  }

  /**
   * After a logical-stage diagram has gone out: tell the canvas whether to
   * show the Convert information button, off the paint's path (the answer
   * may list the project's files). Nothing when Convert is not wired.
   */
  private async sendConvertOffer(panelKey: string): Promise<void> {
    if (!this.dbmlConversion) return;
    await yieldToEventLoop();
    this.postConvertOffer(panelKey, this.convertInfoShows());
  }

  /**
   * Work the Convert information button's answer out again and post it to
   * every open canvas on the logical stage: after a Convert run (from the
   * canvas, the sidebar or the palette), after Don't Ask Again, and when
   * `erdStudio.dbml.offerConvert` changes. Reads only; writes nothing.
   */
  refreshConvertOffer(): void {
    if (!this.dbmlConversion || this.openPanels.size === 0) return;
    const show = this.convertInfoShows();
    // A canvas still loading gets its answer after its diagram, as every canvas does.
    for (const [panelKey, entry] of this.openPanels) if (entry.loaded) this.postConvertOffer(panelKey, show);
  }

  /**
   * Offer, once a session, to convert a YAML or mixed project to DBML
   * (§6.4), in a modal dialog. Nothing is written without the user's choice:
   * Convert… runs the command, whose panel lists the whole plan. It decides
   * from the file listing alone, so opening a canvas never waits for a plan:
   * not made when there is no YAML table or JSON diagram, when a layer is
   * called `tables` (Convert would refuse), when the last run was refused or
   * left only files to fix and none of the files changed since (a project
   * Convert left mixed is not offered again until they are fixed), after
   * "Don't Ask Again" in this workspace, or with `erdStudio.dbml.offerConvert`
   * off. True when it was shown.
   */
  private async maybeOfferDbmlConversion(): Promise<boolean> {
    const hooks = this.dbmlConversion;
    if (!hooks || this.dbmlConversionOffered) return false;
    this.dbmlConversionOffered = true;
    try {
      const declined = this.context.workspaceState?.get<boolean>(DBML_CONVERSION_DECLINED_KEY) === true;
      const offerSetting = getErdStudioSetting<boolean>(DBML_OFFER_CONVERT_SETTING, true) !== false;
      // Checked before the storage is worked out: a turned-down offer costs nothing.
      if (declined || !offerSetting) return false;
      const storage = this.tableLibraryService.projectStorage();
      if (storage === 'dbml') return false;
      let candidates: DbmlConversionCandidates = { files: 0, tablesDirIsLayer: false };
      // The rule activation's opening notice uses too (src/services/convertOffer.ts).
      if (!convertOfferApplies({
        storage, declined, offerSetting,
        candidates: () => (candidates = hooks.candidates()),
        goesNowhere: () => hooks.goesNowhere?.() === true,
      })) return false;
      this.dbmlConversionEligible = true;
      // Another prompt already showed in this window: ask in the next one.
      if (this.sessionPrompts && !this.sessionPrompts.claim('dbmlConversion')) return false;
      telemetry.feature('convertToDbmlOffered');
      const message = dbmlConversionOfferDetail(storage, candidates.files);
      // A dialog the user must answer (after pre-release 1.9.0): VS Code adds
      // its own Cancel, and Cancel, Escape or closing it is Not Now.
      const choice = await vscode.window.showInformationMessage(
        DBML_CONVERSION_OFFER_TITLE,
        { modal: true, detail: message },
        DBML_CONVERSION_OFFER_CONVERT,
        DBML_CONVERSION_OFFER_DECLINE,
      );
      if (choice === DBML_CONVERSION_OFFER_CONVERT) {
        await hooks.run();
        // Converted, refused or cancelled: the information button follows.
        this.refreshConvertOffer();
      } else if (choice === DBML_CONVERSION_OFFER_DECLINE) {
        telemetry.feature('convertToDbmlDeclined');
        await this.context.workspaceState?.update(DBML_CONVERSION_DECLINED_KEY, true);
        // Don't Ask Again takes the canvas's information button away too.
        this.refreshConvertOffer();
      } else {
        telemetry.feature('convertToDbmlNotNow');
      }
      return true;
    } catch (err) {
      log.warn('[SemanticEditorProvider] DBML conversion offer skipped:', err);
      return false;
    }
  }

  /** Wire the naming migration's offer (#182); the extension calls it once. */
  setNamingMigration(
    plan: NamingMigrationHooks['plan'],
    naming: NamingMigrationHooks['naming'],
    run: NamingMigrationHooks['run'],
    version: string,
  ): void {
    this.namingMigration = { plan, naming, run, version };
  }

  /**
   * Hold every open canvas's refresh while the naming migration applies
   * (#182): half-way through, a table can be in both folders or in neither,
   * and a canvas redrawn then would warn about it. The returned function
   * lets them refresh again; the migration then redraws each once. It
   * returns whether a canvas refresh was asked for while this hold was open:
   * a holder that does not redraw on its own (the watcher's bulk change,
   * whose burst may be another command's own writes) redraws when it was.
   */
  holdRefreshes(): () => boolean {
    const held = [...this.openPanels.keys()].filter((key) => !this.pendingUpdates.get(key));
    for (const key of held) {
      this.pendingUpdates.set(key, true);
      this.heldPanels.add(key);
    }
    // Watcher-driven refreshes and the duplicate warning wait too: they read
    // the disk half-way through, when a converted table's .yml and .dbml
    // both exist, and a warning shown then is never taken back.
    this.refreshHolds++;
    const droppedAtHold = this.droppedRefreshes;
    let released = false;
    return () => {
      if (released) return false;
      released = true;
      this.refreshHolds--;
      for (const key of held) {
        this.pendingUpdates.delete(key);
        this.heldPanels.delete(key);
        // A Cmd+Z on this canvas while held (a bulk change can start under
        // any edit): flushed now, as it would have been then.
        const open = this.undoWhileHeld.delete(key) ? this.openPanels.get(key) : undefined;
        if (open && !this.disposedWebviews.has(open.webview)) this.scheduleNativeUndoFlush(open.document, open.webview, key);
      }
      return this.droppedRefreshes > droppedAtHold;
    };
  }

  /**
   * Offer, once a session, to move a v5 or mixed project to the new file
   * naming (#182). Nothing is written without the user's choice: Review
   * opens the command's dialog, which shows the whole plan. Not made when the
   * migration would be refused (a layer called `tables`, a name in both
   * libraries…): the command says why when it is run. True when the offer
   * was shown, whatever the answer.
   */
  private async maybeOfferNamingMigration(): Promise<boolean> {
    const hooks = this.namingMigration;
    if (!hooks || this.namingMigrationOffered) return false;
    // Never in a session where the DBML conversion was offered (§6.4).
    if (this.dbmlConversionEligible) return false;
    this.namingMigrationOffered = true;
    try {
      if (this.context.workspaceState?.get<boolean>(NAMING_MIGRATION_DECLINED_KEY)) return false;
      if (hooks.naming() === 'v6') return false;
      // A DBML or mixed project is not offered the YAML naming migration (§5.7).
      if (this.tableLibraryService.projectStorage() !== 'yaml') return false;
      const plan = hooks.plan();
      // A v4 file is no refusal here: the command runs the v5 migration first.
      const refused = plan.v4SubjectAreas.length > 0 ? plan.refusals.length > 1 : plan.refusals.length > 0;
      if (refused || (namingMigrationIsEmpty(plan) && plan.v4SubjectAreas.length === 0)) return false;
      // Another prompt already showed in this window: ask in the next one.
      if (this.sessionPrompts && !this.sessionPrompts.claim('namingMigration')) return false;
      const choice = await vscode.window.showInformationMessage(
        'ERD Studio now says "table" where it said "model", and this project\'s files can say so too: .erd-studio/tables/ ' +
          `instead of logical-models/, "subjectArea" instead of "domain". Teammates will need ERD Studio ${hooks.version} or later ` +
          'to open the files afterwards. Review the migration?',
        'Review the Migration…',
        'Not Now',
        "Don't Ask Again",
      );
      if (choice === 'Review the Migration…') {
        await hooks.run();
      } else if (choice === "Don't Ask Again") {
        await this.context.workspaceState?.update(NAMING_MIGRATION_DECLINED_KEY, true);
      }
      return true;
    } catch (err) {
      log.warn('[SemanticEditorProvider] Naming migration offer skipped:', err);
      return false;
    }
  }

  /**
   * Offer to turn round the relationships in this diagram that look drawn
   * backwards (#163, `keysContradictedRelationships`): once a session, never
   * after "Don't Ask Again", on the logical stage only. Writes nothing until
   * the user picks; **Turn Round** (all) and **Review…** (those ticked) are
   * one edit and one undo step, through `commitRelationshipWrite`.
   */
  private async maybeOfferTurnRound(document: vscode.TextDocument, webview: vscode.Webview, panelKey: string): Promise<void> {
    if (this.relationshipBackwardsOffered) return;
    try {
      if (this.context.workspaceState?.get<boolean>(RELATIONSHIP_BACKWARDS_DECLINED_KEY)) return;
      if (this.openPanels.get(panelKey)?.activeStage === 'physical') return;
      const groups = this.backwardsRelationshipGroups(document);
      if (groups.length === 0) return;
      this.relationshipBackwardsOffered = true;
      const one = groups.length === 1;
      const choice = await vscode.window.showInformationMessage(
        `${one ? '1 relationship in this diagram looks' : `${groups.length} relationships in this diagram look`} drawn backwards ` +
        `(${one ? 'it starts' : 'they start'} at a table's key). Turn ${one ? 'it' : 'them'} round?`,
        'Turn Round',
        'Review…',
        'Not Now',
        "Don't Ask Again",
      );
      let chosen: Relationship[][] = [];
      if (choice === 'Turn Round') {
        chosen = groups;
      } else if (choice === 'Review…') {
        const picked = await vscode.window.showQuickPick(
          groups.map((members) => ({
            label: `${members[0].fromModel}.${members.map((m) => m.fromColumn).join(', ')} \u2192 ${members[0].toModel}.${members.map((m) => m.toColumn).join(', ')}`,
            detail: backwardsRelationshipNote(members[0], members),
            picked: true,
            members,
          })),
          { canPickMany: true, title: 'Turn these relationships round', placeHolder: 'Untick any you drew this way on purpose' },
        );
        chosen = (picked ?? []).map((item) => item.members);
      } else if (choice === "Don't Ask Again") {
        await this.context.workspaceState?.update(RELATIONSHIP_BACKWARDS_DECLINED_KEY, true);
      }
      // The toast may have waited a while: turn round only what the canvas still draws backwards, as it was.
      const still = new Set(this.backwardsRelationshipGroups(document).map((members) => backwardsGroupId(members)));
      chosen = chosen.filter((members) => still.has(backwardsGroupId(members)));
      if (chosen.length === 0) return;
      // ⇄ on each: a backwards many-to-one becomes the one-to-many it reads as, stored the right way round.
      const ops: RelationshipWriteOp[] = chosen.map((members) => ({
        kind: 'update',
        ends: { fromModel: members[0].fromModel, fromColumn: members[0].fromColumn, toModel: members[0].toModel, toColumn: members[0].toColumn },
        cardinality: members[0].cardinality === 'many-to-one' ? 'one-to-many' : 'many-to-one',
      }));
      await this.queueEdit(panelKey, async () => {
        // Set once VS Code applies the edit: a library-only turn round leaves this diagram's text (and version) as it was.
        let applied = false;
        try {
          await this.commitRelationshipWrite(
            document, webview, ops, 'logical',
            "Couldn't turn the relationships round: VS Code didn't accept the change, so nothing was changed.",
            () => { applied = true; },
          );
        } catch (err) {
          this.recordRelationshipFailure(err);
          if (isExplainedRefusal(err)) {
            // A refusal already says, in plain words, what in the user's files stopped it.
            const message = err instanceof Error ? err.message : String(err);
            webview.postMessage({ type: 'error', payload: { message: `Couldn't turn the relationships round: ${message}` } });
            return;
          }
          // Anything else is ours (#219): never the raw exception, which goes to the log and the report.
          log.error('[SemanticEditorProvider] Turn round failed:', err);
          const doing = applied ? 'after turning the relationships round' : 'while turning the relationships round';
          // Not awaited: the edit queue must not wait on the toast.
          showErrorWithActions(
            (m, ...items) => vscode.window.showErrorMessage(m, ...items),
            applied
              ? 'Turning the relationships round hit a problem in ERD Studio, not in your diagram. The change was made; Edit > Undo puts it back.'
              : "Couldn't turn the relationships round: that's a problem in ERD Studio, not your diagram. Nothing was changed.",
            { [SEND_FEEDBACK_BUTTON]: () => vscode.commands.executeCommand('erdStudio.reportBug', feedbackPrefill('Turn Round', doing, err)) },
            (choice, actionErr) => log.error(`[SemanticEditorProvider] Turn Round: "${choice}" failed:`, actionErr),
          );
        }
      });
    } catch (err) {
      log.warn('[SemanticEditorProvider] Turn-round offer skipped:', err);
    }
  }

  // --- Suggest Relationships (src/providers/suggestRelationshipsFlow.ts) ---

  /** The review's UI; a test swaps in a fake ({@link useSuggestionUi}). */
  private suggestionUi: SuggestRelationshipsUi = vscodeSuggestRelationshipsUi();
  /** Diagrams an import just wrote, by path, waiting for their canvas's `ready` to make the offer once. */
  private readonly pendingSuggestionOffers = new Map<string, number>();
  /** Diagrams offered suggestions this session: never twice. */
  private readonly suggestionsOffered = new Set<string>();
  /** The canvas the onboarding guide (phase B) started on, and the offer held back until it ends there. */
  private guideCanvas?: string;
  private offerAfterGuide?: string;

  /** Swap the review's UI (tests). */
  useSuggestionUi(ui: SuggestRelationshipsUi): void {
    this.suggestionUi = ui;
  }

  /**
   * ERD Studio: Suggest Relationships… on the diagram `uri` (the editor title
   * menu passes it), else the active canvas. The physical stage writes
   * nothing. Every accepted relationship goes through
   * `commitRelationshipWrite` in the diagram's edit queue: one
   * WorkspaceEdit, one save, one undo step.
   */
  async suggestRelationships(uri?: vscode.Uri): Promise<SuggestOutcome | 'noCanvas'> {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const panelKey = uri ? uri.toString() : input instanceof vscode.TabInputCustom ? input.uri.toString() : undefined;
    const panel = panelKey ? this.openPanels.get(panelKey) : undefined;
    const ui = this.suggestionUi;
    if (!panelKey || !panel) {
      ui.info(NO_CANVAS_MESSAGE);
      return 'noCanvas';
    }
    const { document, webview } = panel;
    return runSuggestRelationships({
      stage: panel.activeStage,
      dbt: !this.logicalOnly,
      ui,
      read: () => this.readForSuggestions(document),
      inQueue: (fn) => this.queueEdit(panelKey, fn),
      write: async (ops) => {
        let applied = false;
        try {
          const written = await this.commitRelationshipWrite(
            document, webview, ops, 'logical',
            "Couldn't add the suggested relationships: VS Code didn't accept the change, so nothing was changed.",
            () => { applied = true; },
          );
          return written !== null;
        } catch (err) {
          this.recordRelationshipFailure(err);
          if (isExplainedRefusal(err)) {
            // The planner's or the writer's refusal, in plain words: nothing was written.
            ui.error(notAddedMessage(err instanceof Error ? err.message : String(err)));
            return false;
          }
          // Anything else is ours (#219): never the raw exception, which goes to the log and the report.
          log.error('[SemanticEditorProvider] Suggest Relationships failed:', err);
          const doing = applied ? 'after adding the suggested relationships' : 'while adding the suggested relationships';
          showErrorWithActions(
            (m, ...items) => vscode.window.showErrorMessage(m, ...items),
            applied
              ? 'Adding the suggested relationships hit a problem in ERD Studio, not in your diagram. The change was made; Edit > Undo takes it back.'
              : "Couldn't add the suggested relationships: that's a problem in ERD Studio, not your diagram. Nothing was changed.",
            { [SEND_FEEDBACK_BUTTON]: () => vscode.commands.executeCommand('erdStudio.reportBug', feedbackPrefill('Suggest Relationships', doing, err)) },
            (choice, actionErr) => log.error(`[SemanticEditorProvider] Suggest Relationships: "${choice}" failed:`, actionErr),
          );
          return false;
        }
      },
    });
  }

  /**
   * What the engine reads for one diagram, as it is now: its tables
   * (unreadable ones left out) and the relationships it draws, with dbt's key
   * evidence and relationships tests in a dbt project — the same cached reads
   * the canvas and every relationship write already make.
   */
  private async readForSuggestions(document: vscode.TextDocument): Promise<SuggestionRead> {
    const fsPath = document.uri.fsPath;
    const fileName = path.basename(fsPath).replace(/\.(json|dbml)$/i, '');
    try {
      const dbtKeyIndex = await this.loadDbtKeyIndex();
      const domain = this.subjectAreaService.getSubjectArea(fsPath, { dbtKeyIndex });
      let dbtTests: ReturnType<typeof dbtTestsOf>['relationshipTests'] = [];
      if (!this.logicalOnly) {
        try {
          const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
          const manifest = await this.manifestService.loadManifest(this.workspaceRoot).catch(() => undefined);
          dbtTests = dbtTestsOf(ymlData, manifest).relationshipTests;
        } catch (err) {
          log.warn(`[SemanticEditorProvider] Suggest Relationships: dbt's tests not read: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return {
        ok: true,
        diagramName: domain.domain || fileName,
        tables: domain.logical.models.filter((t) => !tableLoadErrorOf(t)),
        relationships: domain.logical.relationships ?? [],
        dbtKeyIndex,
        dbtTests,
      };
    } catch (err) {
      return { ok: false, message: unreadableDiagramMessage(fileName, err instanceof Error ? err.message : String(err)) };
    }
  }

  /**
   * An import's Keep wrote `domainPath` and is opening it: when its canvas
   * says `ready`, offer the review once (the import itself writes no
   * suggestion). Never on a plain open.
   */
  offerSuggestionsWhenOpened(domainPath: string): void {
    this.pendingSuggestionOffers.set(path.resolve(domainPath), Date.now());
  }

  /**
   * The after-import offer, from a canvas's `ready`: once per diagram per
   * session, never after Don't Ask Again, only on the logical stage of a
   * diagram with no relationship and at least one suggestion that is likely
   * or stronger. Held back while the onboarding guide runs on this canvas.
   * True when it took this open's one prompt.
   */
  private async maybeOfferSuggestionsAfterImport(document: vscode.TextDocument, panelKey: string): Promise<boolean> {
    const fsPath = path.resolve(document.uri.fsPath);
    const at = this.pendingSuggestionOffers.get(fsPath);
    if (at === undefined) return false;
    this.pendingSuggestionOffers.delete(fsPath);
    if (Date.now() - at > PENDING_REVEAL_MS) return false;
    if (this.guideCanvas === panelKey) {
      // Held back only when there could be an offer: a diagram that already has relationships
      // never gets one, so this open's other prompt (Turn Round) goes ahead as it would without the import.
      const read = await this.readForSuggestions(document);
      if (!read.ok || read.relationships.length > 0) return false;
      this.offerAfterGuide = panelKey;
      return true;
    }
    return this.showSuggestionOffer(document, panelKey);
  }

  /** The guide ended on `panelKey`: a suggestion offer it held back is made now. */
  private guideEnded(panelKey: string): void {
    if (this.guideCanvas === panelKey) this.guideCanvas = undefined;
    if (this.offerAfterGuide !== panelKey) return;
    this.offerAfterGuide = undefined;
    const panel = this.openPanels.get(panelKey);
    if (panel) void this.showSuggestionOffer(panel.document, panelKey);
  }

  private async showSuggestionOffer(document: vscode.TextDocument, panelKey: string): Promise<boolean> {
    const fsPath = path.resolve(document.uri.fsPath);
    try {
      if (this.suggestionsOffered.has(fsPath)) return false;
      if (this.context.workspaceState?.get<boolean>(RELATIONSHIP_SUGGESTIONS_DECLINED_KEY)) return false;
      if (this.openPanels.get(panelKey)?.activeStage !== 'logical') return false;
      const read = await this.readForSuggestions(document);
      if (!read.ok) return false;
      const suggestions = computeSuggestions(read);
      if (!offerAfterImport(read.relationships.length, suggestions)) return false;
      this.suggestionsOffered.add(fsPath);
      // Not awaited: the canvas's `ready` must not wait on the toast.
      void Promise.resolve(vscode.window.showInformationMessage(
        importOfferMessage(offerCount(suggestions)), REVIEW_SUGGESTIONS_BUTTON, NOT_NOW_BUTTON, DONT_ASK_AGAIN_BUTTON,
      )).then(async (choice) => {
        if (choice === REVIEW_SUGGESTIONS_BUTTON) await this.suggestRelationships(document.uri);
        else if (choice === DONT_ASK_AGAIN_BUTTON) await this.context.workspaceState?.update(RELATIONSHIP_SUGGESTIONS_DECLINED_KEY, true);
      }).catch((err: unknown) => log.warn('[SemanticEditorProvider] The suggestion offer failed:', err));
      return true;
    } catch (err) {
      log.warn('[SemanticEditorProvider] Suggestion offer skipped:', err);
      return false;
    }
  }

  /** This diagram's relationships drawn backwards, a composite's members together, as its canvas last drew them. */
  private backwardsRelationshipGroups(document: vscode.TextDocument): Relationship[][] {
    const groups = new Map<string, Relationship[]>();
    for (const rel of this.backwardsDrawn.get(document.uri.toString()) ?? []) {
      const id = rel.compositeKey ? [rel.fromModel, rel.toModel, rel.compositeKey].join('\u0000').toLowerCase() : `\u0001${groups.size}`;
      groups.set(id, [...(groups.get(id) ?? []), rel]);
    }
    return [...groups.values()];
  }


  /**
   * What dbt's tests say about keys (#133 L1), from the cached yml and
   * manifest. Never throws: without dbt it is empty, and only flags count.
   */
  private async loadDbtKeyIndex(): Promise<DbtKeyIndex> {
    try {
      const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
      const manifest = await this.manifestService.loadManifest(this.workspaceRoot).catch(() => undefined);
      return dbtKeyIndexOf(ymlData, manifest);
    } catch {
      return EMPTY_DBT_KEY_INDEX;
    }
  }

  /** Every library model except `exclude`, fresh copies an edit may change. */
  private otherLibraryTables(exclude: string): SemanticTable[] {
    return this.tableLibraryService.listTables().filter((m) => !sameName(m.name, exclude));
  }

  /**
   * The saves of a cascade over every library table but `exclude` (the
   * relationships of other tables that point at it): `change` is given the
   * other tables named as the library's relationships name them
   * ({@link libraryTables}) and returns the ones it changed, each saved as
   * its own file.
   */
  private otherLibrarySaves(exclude: CanvasTable, change: (others: SemanticTable[]) => SemanticTable[]): TableFileSave[] {
    const library = this.libraryTables();
    return change(library.models.filter((m) => !sameName(m.name, exclude.library))).map(library.save);
  }

  /**
   * Run `change` over `model` (the canvas table `table`, as the library
   * read it, under its own name) named as the library's relationships name
   * it (`table.library`: `<schema>.<name>` where another schema folder has a
   * table of its name), so its own relationships are matched by the same
   * name as every other table's; their changes are kept on `model`.
   */
  private asLibraryNamed(model: SemanticTable, table: CanvasTable, change: (named: SemanticTable) => void): void {
    if (sameName(model.name, table.library)) {
      change(model);
      return;
    }
    const named: SemanticTable = { ...model, name: table.library };
    change(named);
    if (named.relationships) model.relationships = named.relationships;
    else delete model.relationships;
  }

  private async applyTableEdit(...args: Parameters<SemanticEditorProvider['applyTableEditNow']>): ReturnType<SemanticEditorProvider['applyTableEditNow']> {
    return inSpan(canvasLog, 'Edit a table file', () => this.applyTableEditNow(...args), { group: 'edit' });
  }

  /** {@link applyTableEdit}, without its span. */
  private async applyTableEditNow(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    modelName: string,
    modelMutator: (model: import('../types/semantic').SemanticTable) => void,
    domainMutator?: (section: Record<string, unknown>, parsed: Record<string, unknown>) => void,
    /** Other library models changed alongside (relationships pointing at this one), each a model or its save. */
    alsoSave: ReadonlyArray<SemanticTable | TableFileSave> = [],
    /** Other diagrams' own relationship copies to rewrite in the same edit (see applySubjectAreaEdit). */
    otherDomains?: (parsed: Record<string, unknown>, storage: 'json' | 'dbml', members?: DiagramMemberTable) => boolean,
  ): Promise<boolean> {
    // The member's own file (two schema folders may each hold a table of its name), saved by its identity.
    const table = this.canvasTable(document, modelName);
    // A JSON diagram names tables by name alone (owner decision F): it reads the library's first file of a
    // shared name, and an edit that would have to pick between them is refused.
    if (this.schemaScoped() && !this.isDbmlDocument(document)) this.refuseSharedNameOnJsonDiagram(table.name);
    const model = this.canvasModel(table);
    if (!model) {
      throw new EditRefused(this.tableUnavailableMessage(modelName, table));
    }

    try {
      modelMutator(model);
    } catch (err) {
      tagEditFailure(err, { stage: 'mutate', storage: this.isDbmlDocument(document) ? 'dbml' : 'json', applied: false });
      throw err;
    }

    // Even when there is no domain-level change, the domain document is still
    // re-written (with identical content) so its undo stack gains an element
    // grouped with the yml edit — the custom editor's undo/redo operate on the
    // domain resource, and the group pulls the yml change along with it.
    return this.applySubjectAreaEdit(
      document,
      domainMutator ?? (() => { /* no domain change */ }),
      {
        refreshWebview: true,
        webview,
        stage: 'logical',
        modelFiles: { save: [{ model, ...(table.id ? { from: table.id } : {}) }, ...alsoSave.map((other) => ('model' in other ? other : { model: other }))] },
        ...(otherDomains ? { otherDomains } : {}),
      },
    );
  }

  /**
   * Add logical-models/*.yml operations to a WorkspaceEdit so they are applied
   * (and undone / redone) together with the domain file change.
   *
   * - Existing files are replaced in full via their TextDocument (text edit).
   * - New files are created with contents (file edit).
   * - Deletions use deleteFile (VS Code snapshots the content for undo).
   *
   * A save may name a different `fromName` (renames): the YAML text is then
   * rendered from the OLD file's document, so comments, key order and unknown
   * keys travel to the new file instead of being regenerated away.
   *
   * Returns the TextDocuments that were edited in place (so the caller can
   * save them after `applyEdit` succeeds — new/deleted files need no save)
   * plus the paths created and deleted, which the caller records as own writes.
   *
   * Where a NEW file goes: a rename keeps the old file's folder; any other new
   * model lands in `logical-models/{layerFolder}/` — the layer of the domain
   * being edited — when the caller passes one (only once the library already
   * uses folders), else at the top level. An existing file is always edited
   * where it already is.
   */
  private async addTableFileEdits(
    edit: vscode.WorkspaceEdit,
    ops: TableFileOps | undefined,
    layerFolder?: string,
  ): Promise<{ docs: vscode.TextDocument[]; created: string[]; deleted: string[] }> {
    const docs: vscode.TextDocument[] = [];
    const created: string[] = [];
    const deleted: string[] = [];
    if (!ops) return { docs, created, deleted };

    // A YAML project's tables are named by name (a TableId names a DBML table, which never reaches here).
    for (const name of (ops.delete ?? []).filter((d): d is string => typeof d === 'string')) {
      if (!this.tableLibraryService.tableExists(name)) continue;
      const deletePath = this.tableLibraryService.tablePath(name);
      edit.deleteFile(vscode.Uri.file(deletePath), { ignoreIfNotExists: true });
      deleted.push(deletePath);
    }

    for (const { model, fromName } of ops.save ?? []) {
      // A renamed file stays in its own library and folder (#182).
      const renamed = fromName !== undefined && fromName !== model.name;
      const modelPath = renamed
        ? this.tableLibraryService.renamedTablePath(fromName, model.name)
        : this.tableLibraryService.tablePath(model.name, layerFolder);
      const uri = vscode.Uri.file(modelPath);
      const yamlText = this.tableLibraryService.serializeTable(model, fromName);
      if (this.tableLibraryService.tableExists(model.name)) {
        const modelDoc = await vscode.workspace.openTextDocument(uri);
        const range = new vscode.Range(
          modelDoc.positionAt(0),
          modelDoc.positionAt(modelDoc.getText().length),
        );
        edit.replace(uri, range, yamlText);
        docs.push(modelDoc);
      } else {
        this.tableLibraryService.ensureDir(modelPath);
        edit.createFile(uri, { overwrite: false, contents: Buffer.from(yamlText, 'utf-8') });
        created.push(modelPath);
      }
    }

    return { docs, created, deleted };
  }

  /** The library path of a model file `ops` would rewrite or delete that is open with unsaved edits. */
  private dirtyTableFile(ops: TableFileOps | undefined): string | null {
    const names = [
      ...(ops?.delete ?? []).filter((d): d is string => typeof d === 'string'),
      ...(ops?.save ?? []).flatMap(({ model, fromName }) => (fromName ? [model.name, fromName] : [model.name])),
    ];
    for (const name of names) {
      // The file addTableFileEdits would replace, read from or delete.
      if (!this.tableLibraryService.tableExists(name)) continue;
      const filePath = this.tableLibraryService.tablePath(name);
      if (dirtyFiles([filePath]).length > 0) {
        return this.tableLibraryService.libraryRelativePath(filePath);
      }
    }
    return null;
  }

  /**
   * After an undo/redo the in-memory yml documents we edited via WorkspaceEdit
   * are reverted but dirty; SubjectAreaService reads the library from disk, so
   * flush them before re-rendering.
   *
   * ONLY documents this provider itself wrote through a WorkspaceEdit for this
   * domain are saved (`editedTablePaths`). A logical-models/*.yml the user has
   * open in another tab with unsaved hand edits is never force-saved — those
   * bytes are theirs to keep or discard.
   *
   * Returns the paths that could not be saved (and, in `saved`, those that were).
   */
  private async saveDirtyTableDocuments(
    panelKey: string,
    onFailure: (reason: SaveFailure) => void,
    saved: string[] = [],
  ): Promise<string[]> {
    const ourPaths = new Set(this.editedTablePaths.get(panelKey) ?? []);
    if (ourPaths.size === 0) return [];
    const unsaved: string[] = [];
    for (const doc of vscode.workspace.textDocuments) {
      if (!ourPaths.has(doc.uri.fsPath)) continue;
      if (!doc.isDirty) continue;
      if (await saveDocument(doc, onFailure)) {
        this.ownWriteTracker.recordWrite(doc.uri.fsPath);
        saved.push(doc.uri.fsPath);
      } else {
        unsaved.push(doc.uri.fsPath);
      }
    }
    return unsaved;
  }

  /**
   * Undo / redo requested from the webview toolbar.
   *
   * `pendingUpdates` is held for the whole operation so the
   * `onDidChangeTextDocument` listener (which fires while VS Code rewinds the
   * document) does not save + re-send on its own — this handler is the single
   * save and the single `domainLoaded` for an undo/redo.
   */
  private async handleUndoRedo(
    command: 'undo' | 'redo',
    document: vscode.TextDocument,
    webview: vscode.Webview,
    panelKey: string,
  ): Promise<void> {
    this.refuseIfSubjectAreaFileGone(document);
    this.pendingUpdates.set(panelKey, true);
    try {
      // What this command rewinds is flushed just below; a Cmd+Z that
      // arrives during that flush is the user's and gets its own.
      this.toolbarUndoRedo.add(panelKey);
      try {
        await vscode.commands.executeCommand(command);
      } finally {
        this.toolbarUndoRedo.delete(panelKey);
      }
      await this.flushUndoRedo(document, webview, panelKey);
    } finally {
      this.pendingUpdates.delete(panelKey);
    }
  }

  /**
   * After an undo/redo has rewound the documents: save the domain file and
   * the model files this canvas wrote, then redraw — one refresh for the step.
   */
  private async flushUndoRedo(document: vscode.TextDocument, webview: vscode.Webview, panelKey: string): Promise<void> {
    this.undoRedoFlushedAt = Date.now();
    // Cmd+Z on a canvas whose file was deleted outside ERD Studio rewinds the
    // document in memory only; saving it would recreate the file (#161).
    if (!fs.existsSync(document.uri.fsPath)) return;
    // A save that fails is reported, never ignored, as after a canvas edit (#126).
    const saveFailures = new Set<SaveFailure>();
    const onSaveFailure = (reason: SaveFailure) => saveFailures.add(reason);
    const unsaved: string[] = [];
    const expected = [document.uri.fsPath, ...(this.editedTablePaths.get(panelKey) ?? [])];
    const isDbml = this.isDbmlDocument(document);
    // What the diagram held before this step: its members decide whether selectors.yml is updated.
    const membersFrom = this.diskTextOf(document.uri.fsPath);
    const diskText = isDbml ? membersFrom : undefined;
    // The undo of a drag rewinds the diagram's erd_layout and nothing else
    // (a minimal-range edit of the diagram alone): nothing the library or
    // the trees show changed.
    const layoutOnlyRewind = isDbml && diskText !== undefined
      && sameOutsideErdLayout(diskText, document.getText());
    // An undo VS Code refused across files ("Could not undo 'Workspace Edit'
    // across all files because changes were made to …") is split, not
    // dropped: VS Code rewinds this diagram's own part alone. When that is a
    // one-character anchor, its text stays as on disk (and the document
    // dirty): nothing the canvas, the library or the trees show changed —
    // unless a file this canvas created is gone (the undo of a create deletes
    // it, with no text event).
    const diagramUnchanged = isDbml && document.getText() === diskText;
    // Nor when this canvas deleted a table file: its undo brings the file back, also with no text event.
    const deletedHere = [...(this.deletedTablePaths.get(panelKey) ?? [])];
    const nothingRewound = diagramUnchanged && deletedHere.length === 0
      && [...(this.editedTablePaths.get(panelKey) ?? [])].every((p) => fs.existsSync(p));
    const savedOthers: string[] = [];
    const expectation = this.ownWriteTracker.expectWrite(expected);
    let unsavedTables: string[];
    try {
      if (await saveDocument(document, onSaveFailure)) {
        this.ownWriteTracker.recordWrite(document.uri.fsPath);
      } else {
        unsaved.push(document.uri.fsPath);
      }
      unsavedTables = await this.saveDirtyTableDocuments(panelKey, onSaveFailure, savedOthers);
    } finally {
      this.ownWriteTracker.settleWrites(expectation);
    }
    unsaved.push(...unsavedTables);
    if (unsaved.length > 0) {
      const modelFile = unsavedTables.some((p) => /\.(ya?ml|dbml)$/i.test(p));
      for (const code of saveFailureCodes(saveFailures, { modelFile, undoRedo: true })) telemetry.error(code);
      void webview.postMessage({ type: 'error', payload: { message: this.describeUnsaved(unsaved) } });
    }
    // Saving the anchor's rewind cleared the dirty mark; the canvas stays as is.
    if (nothingRewound && unsavedTables.length === 0 && savedOthers.length === 0) return;
    if (layoutOnlyRewind && unsavedTables.length === 0 && savedOthers.length === 0) {
      await this.sendSubjectAreaData(document, webview, panelKey);
      this._onDidWriteSubjectArea.fire({ uri: document.uri, modelLibraryChanged: false, layoutOnly: true });
      return;
    }
    // Only what this canvas wrote can have changed (an undo of a create
    // deletes, of a delete creates): those files' parses, and the library
    // index, which is rebuilt from one listing.
    this.tableLibraryService.invalidatePaths([document.uri.fsPath, ...(this.editedTablePaths.get(panelKey) ?? []), ...deletedHere]);
    this.tableLibraryService.invalidateIndex();
    await this.sendSubjectAreaData(document, webview, panelKey);
    this._onDidWriteSubjectArea.fire({ uri: document.uri, modelLibraryChanged: true });
    // selectors.yml lists the diagram's tables by name: only a step that adds,
    // removes or renames one (as the edit it rewinds did) updates an existing
    // file (never creates one). A drag, a colour or a column changes nothing there.
    if (deletedHere.length > 0 || !sameMemberNames(this.memberNamesOfText(document, membersFrom), this.memberNamesOfText(document, document.getText()))) {
      this.selectorsService.scheduleRegenerate();
    }
  }

  /** The diagram's member names as `text` has them, or undefined when it does not read. */
  private memberNamesOfText(document: vscode.TextDocument, text: string | undefined): string[] | undefined {
    if (text === undefined) return undefined;
    try {
      return parsedMemberNames(this.parseSubjectAreaFile(document, text).parsed);
    } catch {
      return undefined;
    }
  }

  /** What `filePath` holds on disk, or undefined when it cannot be read. */
  private diskTextOf(filePath: string): string | undefined {
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch {
      return undefined;
    }
  }

  /**
   * VS Code's own undo/redo (Cmd+Z on the canvas) changes each document of
   * the step in turn: wait until the burst settles, then flush once, exactly
   * as the toolbar's Undo / Redo does. A domain file whose text the step did
   * not change fires no event, so a model file's event schedules it too.
   */
  private scheduleNativeUndoFlush(document: vscode.TextDocument, webview: vscode.Webview, panelKey: string): void {
    clearTimeout(this.nativeUndoTimers.get(panelKey));
    this.nativeUndoTimers.set(panelKey, setTimeout(() => {
      this.nativeUndoTimers.delete(panelKey);
      void this.queueEdit(panelKey, async () => {
        if (this.disposedWebviews.has(webview)) return;
        // Work outside the edit queue still holds this canvas (a hold, or the
        // toolbar's Undo / Redo): flush after it, never under it.
        if (this.pendingUpdates.get(panelKey)) {
          if (this.heldPanels.has(panelKey)) this.undoWhileHeld.add(panelKey);
          else this.scheduleNativeUndoFlush(document, webview, panelKey);
          return;
        }
        this.pendingUpdates.set(panelKey, true);
        try {
          await this.flushUndoRedo(document, webview, panelKey);
        } catch (err) {
          log.error('[SemanticEditorProvider] Failed to save after undo/redo:', err);
        } finally {
          this.pendingUpdates.delete(panelKey);
        }
      });
    }, NATIVE_UNDO_SETTLE_MS));
  }

  /**
   * Generic helper to apply a stage-scoped mutation to the domain JSON and persist it.
   * This is the ONLY place a domain-file WorkspaceEdit is built: parse →
   * mutate → replace whole document → applyEdit → save → refresh webview, with
   * `pendingUpdates` held so the change listener never double-saves.
   *
   * - The mutator may `throw new EditAborted()` to abort without an edit (it
   *   has already reported the reason to the webview, or the request is a
   *   silent no-op); the helper then returns `false` without posting anything.
   *   Any other throw propagates — callers' catch blocks prefix the message
   *   with their own label.
   * - `options.errorLabel` is posted as an error when VS Code rejects the edit.
   * - `options.onSuccess` runs after the save + webview refresh (e.g.
   *   `selectorsService.scheduleRegenerate()`).
   * - `options.modelFiles` adds logical-models/*.yml writes/deletes to the same
   *   WorkspaceEdit so the domain change and the model file change are atomic
   *   and share one undo step.
   * - `options.otherDomains` is run on every OTHER v5 domain file of the
   *   project (parsed); each one it changes (returns true) is rewritten in the
   *   same WorkspaceEdit — how a rename reaches the copies other diagrams keep
   *   of their own (#133 L5). A file open with unsaved edits is refused by
   *   name, before anything is written; an unreadable one is left alone.
   */
  private async applySubjectAreaEdit(...args: Parameters<SemanticEditorProvider['applySubjectAreaEditNow']>): ReturnType<SemanticEditorProvider['applySubjectAreaEditNow']> {
    return inSpan(canvasLog, `Edit ${path.basename(args[0].uri.fsPath)}${args[2].errorLabel ? ` (${args[2].errorLabel})` : ''}`, () => this.applySubjectAreaEditNow(...args), { group: 'edit' });
  }

  /** {@link applySubjectAreaEdit}, without its span. */
  private async applySubjectAreaEditNow(
    document: vscode.TextDocument,
    mutator: (section: Record<string, unknown>, parsed: Record<string, unknown>) => void,
    options: {
      refreshWebview?: boolean;
      webview?: vscode.Webview;
      stage: 'logical';
      modelFiles?: TableFileOps;
      /** Rewrite another diagram in place (a rename cascade); `storage` says which kind of file it is. True when it changed. */
      otherDomains?: (parsed: Record<string, unknown>, storage: 'json' | 'dbml', members?: DiagramMemberTable) => boolean;
      errorLabel?: string;
      onSuccess?: () => void;
      /** Called when the edit applied but a file could not be saved (usage telemetry). */
      onUnsaved?: () => void;
      /** Called as soon as VS Code applies the edit, before anything is saved. */
      onApplied?: () => void;
      /** Called when the edit went through as a layout-only write (positions or sticky-note boxes alone). */
      onLayoutOnly?: () => void;
      /** DBML: members whose reference the mutator changed (old → new): a namesake joined or left. Each keeps its `use` line. */
      renamedMembers?: ReadonlyMap<string, string>;
      /** DBML: members the mutator adds by their files (reference → absolute table file): each is that file's table, never another of its name. */
      addedMembers?: ReadonlyMap<string, string>;
      /** How far this edit has got (#319). Set here, never by a caller. */
      at?: EditCursor;
    },
  ): Promise<boolean> {
    // Whatever this edit throws is tagged with how far it had got: usage
    // telemetry counts the stage beside handlerFailed, and the handler's
    // toast says whether the change had been made (#319).
    const at = newEditCursor();
    try {
      return await this.runSubjectAreaEdit(document, mutator, {
        ...options,
        at,
        onApplied: () => {
          at.applied = true;
          at.stage = 'save';
          // Also where the diagram's own text stays the same (a column edit): the undo step is this edit's now.
          this.withdrawRemoval(document.uri.toString());
          options.onApplied?.();
        },
      });
    } catch (err) {
      tagEditFailure(err, at);
      throw err;
    }
  }

  /** {@link applySubjectAreaEdit}'s work; `options.at` follows it stage by stage. */
  private async runSubjectAreaEdit(
    document: vscode.TextDocument,
    mutator: (section: Record<string, unknown>, parsed: Record<string, unknown>) => void,
    options: Parameters<SemanticEditorProvider['applySubjectAreaEdit']>[2],
  ): Promise<boolean> {
    const at = options.at ?? newEditCursor();
    const panelKey = document.uri.toString();

    // The open document outlives its file: saving this edit would bring back a
    // diagram an AI assistant, git or the file explorer just removed (#161).
    this.refuseIfSubjectAreaFileGone(document);
    const text = document.getText();
    const file = this.parseSubjectAreaFile(document, text);
    const parsed = file.parsed;
    at.storage = file.storage;
    const section = this.getStageSection(parsed, options.stage);

    at.stage = 'mutate';
    // Positions this canvas draws but the file does not store ride along when the edit writes the layout.
    const unstored = this.openPanels.get(panelKey)?.unstoredPositions;
    try {
      if (unstored && !this.holdsBackUnstoredPositions(file)) {
        foldUnstoredPositions(file.snapshot, parsed, unstored.positions, () => mutator(section, parsed), file.storage === 'dbml');
      } else {
        mutator(section, parsed);
      }
    } catch (err) {
      if (err instanceof EditAborted) return false;
      throw err;
    }
    // The panel keeps holding what it drew: the fold never overrides a stored
    // position, the next payload replaces or clears the hold
    // (`placeUnstoredTables`), and the undo of this edit draws it again
    // instead of laying a fresh diagram out a second time.
    return this.writeSubjectAreaEdit(document, file, text, options, at);
  }

  /** {@link runSubjectAreaEdit} once the mutator has run: the write, in the storage's own way. */
  private async writeSubjectAreaEdit(
    document: vscode.TextDocument,
    file: ParsedSubjectArea,
    text: string,
    options: Parameters<SemanticEditorProvider['applySubjectAreaEdit']>[2],
    at: EditCursor,
  ): Promise<boolean> {
    const { refreshWebview = true, webview, modelFiles, errorLabel, onSuccess } = options;
    const panelKey = document.uri.toString();
    // Only positions or sticky-note boxes moved (a drag, a layout, a resize):
    // the layout is all that is written, in either storage, and the sidebar
    // trees are told nothing they show changed.
    const layoutOnly = !modelFiles?.save?.length && !modelFiles?.delete?.length && !modelFiles?.qualify?.length && options.otherDomains === undefined
      && isLayoutOnlyChange(file.snapshot, file.parsed);
    if (layoutOnly && (file.storage === 'json' || (file.writable !== false && !file.holdsOwnTables))) {
      at.stage = 'layoutWrite';
      const written = await this.applyLayoutOnlyEdit(document, file, text, options);
      if (written) options.onLayoutOnly?.();
      return written;
    }
    // A timed drop: what to add is worked out; the edit is planned next.
    this.dropTimer.mark('prepared', document.uri.fsPath);
    // A DBML diagram, or a project whose library holds DBML (native DBML
    // storage, §5.3): planned against the library and applied by
    // applyFileWrites. A YAML/JSON project keeps the path below unchanged.
    if (file.storage === 'dbml' || this.libraryHoldsDbml()
      || (options.otherDomains !== undefined && this.listOtherSubjectAreas(document.uri.fsPath).some((s) => s.storage === 'dbml'))) {
      at.stage = 'storageWrite';
      return this.applyStorageEdit(document, file, text, options, layoutOnly);
    }
    at.stage = 'jsonWrite';
    // A model file open with unsaved edits would be replaced by text rendered
    // from disk: refuse by name (the handler reports it), before anything is written.
    const dirty = this.dirtyTableFile(modelFiles);
    if (dirty) throw new EditRefused(`${dirty} has unsaved changes. Save or revert it, then try again.`);
    const otherDomains = options.otherDomains ? this.rewriteOtherSubjectAreas(document.uri.fsPath, options.otherDomains) : [];

    // Re-rendered as before, in the file's own naming (#182) and line endings.
    const [primary] = codecFor(document.uri.fsPath).render(file, text, document.uri.fsPath);
    const updatedText = primary.kind === 'delete' ? text : primary.text;
    const edit = new vscode.WorkspaceEdit();
    const fullRange = new vscode.Range(
      document.positionAt(0),
      document.positionAt(text.length),
    );
    edit.replace(document.uri, fullRange, updatedText);
    const { docs: modelDocs, created, deleted } = await this.addTableFileEdits(
      edit,
      modelFiles,
      // Layer folders are opt-in: a flat library stays flat (see groupsByFolder).
      modelFiles?.save?.length ? this.newYamlTableFolder(document.uri.fsPath) : undefined,
    );
    const otherDomainDocs: vscode.TextDocument[] = [];
    for (const { filePath, text: newText } of otherDomains) {
      const otherDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      edit.replace(otherDoc.uri, new vscode.Range(otherDoc.positionAt(0), otherDoc.positionAt(otherDoc.getText().length)), newText);
      otherDomainDocs.push(otherDoc);
    }

    // The watchers wait for these saves instead of taking one for an external change.
    const expected = [document.uri.fsPath, ...created, ...deleted, ...modelDocs.map((d) => d.uri.fsPath), ...otherDomainDocs.map((d) => d.uri.fsPath)];
    const expectation = this.ownWriteTracker.expectWrite(expected);
    this.pendingUpdates.set(panelKey, true);
    this.dropTimer.mark('planned', document.uri.fsPath);
    try {
      const success = await vscode.workspace.applyEdit(edit);
      if (!success) {
        telemetry.error('editRejected');
        if (errorLabel && webview) {
          webview.postMessage({ type: 'error', payload: { message: errorLabel } });
        }
        return false;
      }
      options.onApplied?.();
      this.dropTimer.mark('applied', document.uri.fsPath);
      // A save that fails is reported, never ignored: the edit is applied in
      // memory, so without a word the file would sit open and unsaved (#126).
      const unsaved: string[] = [];
      const saveFailures = new Set<SaveFailure>();
      const onSaveFailure = (reason: SaveFailure) => saveFailures.add(reason);
      let modelFileUnsaved = false;
      if (await saveDocument(document, onSaveFailure)) {
        // Own writes are recorded only once the bytes are on disk — the tracker
        // reads what the file holds — so the logical-model / semantic watchers can tell
        // this save apart from an external edit and skip the extra refresh.
        this.ownWriteTracker.recordWrite(document.uri.fsPath);
      } else {
        unsaved.push(document.uri.fsPath);
      }
      for (const filePath of created) {
        this.ownWriteTracker.recordWrite(filePath);
      }
      for (const filePath of deleted) {
        this.ownWriteTracker.recordDelete(filePath);
      }
      const ourPaths = this.editedTablePaths.get(panelKey) ?? new Set<string>();
      for (const [index, modelDoc] of [...modelDocs, ...otherDomainDocs].entries()) {
        // Remember which yml (and other domain) documents WE edited for this
        // domain, so an undo/redo only ever flushes those (never a buffer the
        // user is hand-editing in another tab).
        ourPaths.add(modelDoc.uri.fsPath);
        // Re-fetched by URI: VS Code may have disposed the handle opened
        // before the edit, and the edit then landed in a fresh copy (#126).
        if (await saveDocumentByUri(modelDoc.uri, onSaveFailure)) {
          this.ownWriteTracker.recordWrite(modelDoc.uri.fsPath);
        } else {
          unsaved.push(modelDoc.uri.fsPath);
          if (index < modelDocs.length) modelFileUnsaved = true;
        }
      }
      if (unsaved.length > 0) {
        for (const code of saveFailureCodes(saveFailures, { modelFile: modelFileUnsaved })) telemetry.error(code);
        options.onUnsaved?.();
        webview?.postMessage({ type: 'error', payload: { message: this.describeUnsaved(unsaved) } });
      }
      for (const filePath of created) {
        ourPaths.add(filePath);
      }
      if (ourPaths.size > 0) {
        this.editedTablePaths.set(panelKey, ourPaths);
      }
      this.dropTimer.mark('saved', document.uri.fsPath);
      at.stage = 'other';
      // The table files this edit wrote, created or deleted: their parses, and
      // the library index when one appeared or went (the redraw below reads both).
      this.tableLibraryService.invalidatePaths([...created, ...deleted, ...modelDocs.map((d) => d.uri.fsPath)]);
      // Our own writes are suppressed at the watcher, so the refreshes it
      // used to drive are issued here instead: this panel via sendSubjectAreaData,
      // the sidebar/model library via onDidWriteSubjectArea, and any OTHER open
      // panel that shows a model we just wrote.
      if (refreshWebview && webview) {
        await this.sendSubjectAreaData(document, webview);
        this.postDropTrace(document, webview);
      }
    } finally {
      this.ownWriteTracker.settleWrites(expectation);
      this.pendingUpdates.delete(panelKey);
    }

    const touchedModels = [
      ...(modelFiles?.save ?? []).map((entry) => entry.model.name),
      ...(modelFiles?.delete ?? []).map((d) => (typeof d === 'string' ? d : d.name)),
    ];
    // By name is right here: this path runs only for a library that holds no DBML (applyStorageEdit drops
    // every file it writes by path), and YAML names are unique across the library.
    for (const name of new Set(touchedModels)) this.tableLibraryService.invalidateCache(name);
    await this.refreshSubjectAreasReferencingTables(new Set(touchedModels), panelKey);
    this._onDidWriteSubjectArea.fire({
      uri: document.uri,
      modelLibraryChanged: created.length > 0 || deleted.length > 0,
    });
    for (const otherDoc of otherDomainDocs) {
      this._onDidWriteSubjectArea.fire({ uri: otherDoc.uri, modelLibraryChanged: false });
      // An open canvas of that diagram shows the rewrite (its own save is suppressed at the watcher).
      const other = this.openPanels.get(otherDoc.uri.toString());
      if (other && !this.disposedWebviews.has(other.webview)) await this.sendSubjectAreaData(other.document, other.webview, otherDoc.uri.toString());
    }

    onSuccess?.();
    return true;
  }

  /**
   * Every diagram of the project except `currentPath`. The DBML ones come
   * from every DBML layer folder, listed in layers.json or not (as the batch
   * settle reads them): a cascade that skipped a diagram in an unlisted
   * folder, or behind an unreadable layers.json, would leave it a `use`
   * line to a file that is gone.
   */
  private listOtherSubjectAreas(currentPath: string): import('../types/semantic').SubjectAreaSummary[] {
    const semanticDir = path.relative(this.workspaceRoot, path.dirname(this.tableLibraryService.getTablesDir()));
    const listed = this.subjectAreaService.listSubjectAreas(this.workspaceRoot, semanticDir);
    const semanticRoot = this.semanticRootDir();
    for (const filePath of this.tableLibraryService.listDbmlDiagrams()) {
      if (listed.some((s) => samePath(s.filePath, filePath))) continue;
      const [layer] = path.relative(semanticRoot, filePath).split(path.sep);
      listed.push({ domain: path.basename(filePath).replace(/\.dbml$/i, ''), layer, filePath, storage: 'dbml' });
    }
    return listed.filter((s) => !samePath(s.filePath, currentPath));
  }

  /** A file's text: an open document's (unsaved edits included), else the disk's without a byte-order mark; null when there is none. */
  private openOrDiskText(filePath: string): string | null {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && samePath(d.uri.fsPath, filePath));
    if (doc) return doc.getText();
    try {
      // A byte-order mark is the document's encoding, not its text: VS Code
      // keeps it on save, so a text with one would be written with two (D7).
      return fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
    } catch {
      return null;
    }
  }

  /** A writer's refusal (`DbmlEditRefused`) as the toast the handlers show; anything else as it is. */
  private refusalOf(err: unknown): unknown {
    // The sample-rows safety net keeps its file, line and reason for the toast's buttons (#409).
    if (isSampleRowsRefusal(err)) return err;
    if (err instanceof DbmlEditRefused) return new EditRefused(err.message, err.reason === 'overlap');
    return err;
  }

  /**
   * Whether `filePath` is a table library file: inside `logical-models/` or
   * a YAML `tables/`, or a DBML table or relationships file of a layer
   * (`<L>/tables/**`, `<L>/relationships/*`, by the classifier).
   */
  private isLibraryPath(filePath: string): boolean {
    const semanticRoot = path.dirname(this.tableLibraryService.getTablesDir());
    const rel = path.relative(semanticRoot, filePath).split(path.sep);
    if (rel.length < 2 || rel[0] === '..' || path.isAbsolute(rel[0])) return false;
    if (rel[0] === 'tables' || rel[0] === 'logical-models') return true;
    const kind = classifySemanticFile(rel.join('/'), { tablesDirIsLayer: this.tableLibraryService.tablesDirIsLayer() }).kind;
    return kind === 'table' || kind === 'relationships';
  }

  /** The semantic dir, absolute. */
  private semanticRootDir(): string {
    return path.dirname(this.tableLibraryService.getTablesDir());
  }

  /** The project's fields.yml reader, for the semantic dir in use (it changes only with a reload). */
  private fieldsReader: FieldsService | undefined;
  /** The problems last logged for fields.yml, so one broken file is logged once, not on every redraw. */
  private loggedFieldsReading: unknown;

  private fieldsService(): FieldsService {
    const root = this.semanticRootDir();
    if (!this.fieldsReader || this.fieldsReader.semanticRoot !== root) this.fieldsReader = new FieldsService(root);
    return this.fieldsReader;
  }

  /**
   * The field list a DisplaySubjectArea carries (both stages): the project's
   * fields.yml, only when it has one, so a project without the file posts
   * exactly what it did before. A broken file is logged (doctor reports it in
   * full) and its readable part, or the starting set, is used. Reads only.
   */
  private displayFields(): FieldList | undefined {
    try {
      const service = this.fieldsService();
      const reading = service.read();
      if (reading.problems.length > 0 && this.loggedFieldsReading !== reading) {
        this.loggedFieldsReading = reading;
        for (const problem of reading.problems) {
          log.warn(`[SemanticEditorProvider] ${projectRelative(this.workspaceRoot, reading.filePath)}${problem.line !== undefined ? ` (line ${problem.line})` : ''}: ${problem.message}`);
        }
      }
      return service.displayFields();
    } catch (err) {
      log.warn(`[SemanticEditorProvider] Could not read fields.yml: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** The resolved field list (the starting set without a file), for an edit that depends on a field's type. */
  private fieldList(): FieldList | undefined {
    try {
      return this.fieldsService().getList();
    } catch {
      return undefined;
    }
  }

  /**
   * fields.yml was created, changed or deleted outside ERD Studio: drop the
   * cached list and redraw every open canvas, on whichever stage it shows.
   * A refresh path: it never writes.
   */
  async onFieldsFileChanged(): Promise<void> {
    this.fieldsReader?.invalidate();
    await this.refreshAllOpenSubjectAreas();
  }

  /**
   * The {@link SubjectAreaResolver} of a library plan: tables, the
   * relationships files a diagram imports and file existence as the plan
   * leaves them, and the tables whose file moved, was renamed, was deleted
   * or was created (old and new names).
   */
  private resolverOf(plan: DbmlLibraryWritePlan): SubjectAreaResolver {
    return dbmlResolverOf(plan, this.semanticRootDir());
  }

  /**
   * The rows of the DBML diagram `file`'s members as read that its edited
   * object still lists, by their reference before the edit or the one
   * `renamedMembers` gives it. Undefined for a file with no member table.
   */
  private membersAfterEdit(file: ParsedSubjectArea, renamedMembers: ReadonlyMap<string, string> | undefined): DiagramMemberTable['rows'] | undefined {
    if (!file.members) return undefined;
    const logical = (file.parsed.logical ?? {}) as { models?: unknown };
    const listed = new Set((Array.isArray(logical.models) ? logical.models : [])
      .filter((m): m is string => typeof m === 'string')
      .map((m) => m.toLowerCase()));
    return file.members.rows.filter((r) => listed.has(r.ref.toLowerCase()) || listed.has((renamedMembers?.get(r.ref) ?? r.ref).toLowerCase()));
  }

  /** The references the edited object of `file` lists that none of `kept` (its members as read, renamed) has: the members the edit adds. */
  private membersAdded(file: ParsedSubjectArea, kept: DiagramMemberTable['rows'], renamedMembers: ReadonlyMap<string, string> | undefined): string[] {
    const known = new Set(kept.flatMap((r) => [r.ref, renamedMembers?.get(r.ref) ?? r.ref]).map((r) => r.toLowerCase()));
    const logical = (file.parsed.logical ?? {}) as { models?: unknown };
    return (Array.isArray(logical.models) ? logical.models : []).filter((m): m is string => typeof m === 'string' && !known.has(m.toLowerCase()));
  }

  /**
   * {@link applySubjectAreaEdit} for a DBML diagram, or a project whose
   * library holds DBML (§2.6): the library writes are planned
   * (`planTableWrites`), the diagram is rendered against the library as the
   * edit leaves it (its relationships imports recomputed on every edit,
   * which also heals one it lacked), other diagrams the edit renames in are
   * re-rendered, and every other DBML diagram whose `use` lines the edit
   * invalidates is settled — all in ONE WorkspaceEdit applied by
   * `applyFileWrites`, with the primary's replace first so the step undoes
   * as one.
   */
  private async applyStorageEdit(...args: Parameters<SemanticEditorProvider['applyStorageEditNow']>): ReturnType<SemanticEditorProvider['applyStorageEditNow']> {
    return inSpan(canvasLog, 'Edit the library files', () => this.applyStorageEditNow(...args), { group: 'edit' });
  }

  /** {@link applyStorageEdit}, without its span. */
  private async applyStorageEditNow(
    document: vscode.TextDocument,
    file: ParsedSubjectArea,
    text: string,
    options: Parameters<SemanticEditorProvider['applySubjectAreaEdit']>[2],
    layoutOnly = false,
  ): Promise<boolean> {
    const { refreshWebview = true, webview, modelFiles, onSuccess } = options;
    const panelKey = document.uri.toString();
    const fsPath = document.uri.fsPath;
    const readText = (filePath: string): string | null => this.openOrDiskText(filePath);

    let primaryText: string;
    let writes: FileWrite[];
    let plan: DbmlLibraryWritePlan;
    let tableWrites: FileWrite[];
    try {
      const lib = this.tableLibraryService.planTableWrites(
        modelFiles,
        modelFiles?.save?.length ? this.newTableFolder(fsPath) : undefined,
        { dbml: file.storage === 'dbml', readText },
      );
      tableWrites = lib.writes;
      plan = lib.plan ?? this.tableLibraryService.planTableWrites(undefined, undefined, { dbml: true, readText }).plan!;
      const resolver = this.resolverOf(plan);
      // §2.6 step 1: the diagram being edited gets its imports recomputed on every edit but a layout-only one.
      // Told apart by identity, each of its members is the table its own `use` line reads, never the
      // library's first of its name, and a member whose reference the edit changed keeps its line.
      // The members are those the edit leaves (a removed one must not keep its name shared with the one left).
      const kept = this.membersAfterEdit(file, options.renamedMembers);
      const own = plan.identities && kept
        ? diagramResolverOf(plan, { members: kept.map((r) => r.ref), memberPaths: kept.map((r) => r.path ?? '') }, resolver, {
          refs: this.membersAdded(file, kept, options.renamedMembers),
          files: new Map([...(options.addedMembers ?? [])].map(([ref, file]) => [ref, this.tableLibraryService.libraryRelativePath(file)])),
        })
        : resolver;
      const [primary] = codecFor(fsPath).render(file, text, fsPath, {
        ...own,
        refreshRelationshipsUses: !layoutOnly,
        ...(options.renamedMembers && options.renamedMembers.size > 0 ? { renamedMembers: options.renamedMembers } : {}),
      });
      primaryText = primary.kind === 'delete' ? text : primary.text;
      const others = options.otherDomains ? this.rewriteOtherSubjectAreaWrites(fsPath, options.otherDomains, resolver, { plan }) : [];
      const rewritten = new Set(others.map((w) => path.resolve(w.path)));
      const settled = this.settleDbmlDiagrams(fsPath, rewritten, plan);
      writes = [...tableWrites, ...others, ...settled];
    } catch (err) {
      throw this.refusalOf(err);
    }
    // A diagram or relationships file this edit would make import two tables under one spelling (two
    // `Table adresse` files with no schema, from bqs/ and ccc/): every DBML parser refuses the second line
    // ([3003]) and a Ref end of that spelling names neither. Offered once: declare them in their schema
    // folders' schemas in this same edit, else nothing is written.
    const shared = this.sharedSpellingsAdded(document, primaryText, writes);
    if (shared.length > 0) {
      const ids = this.qualifiableTablesOf(shared);
      if (modelFiles?.qualify === undefined && ids.length > 0) {
        if (await this.askToQualifyTables(shared, ids)) {
          const qualifyEnds = await this.chooseSharedSpellingEnds(ids);
          if (qualifyEnds !== undefined) {
            return this.applyStorageEdit(document, file, text, { ...options, modelFiles: { ...(modelFiles ?? {}), qualify: ids, qualifyEnds } }, layoutOnly);
          }
        }
        // Nothing written: the canvas goes back to what the files say.
        if (refreshWebview && webview && !this.disposedWebviews.has(webview)) await this.sendSubjectAreaData(document, webview);
        return false;
      }
      const group = shared[0];
      throw new EditRefused(`${this.shownSubjectAreaPath(this.semanticAbsoluteOf(group.file))}: ${sharedUseSpellingMessage(group, group.uses[group.uses.length - 1])}`);
    }
    // Any file this edit writes that is open with unsaved changes would be
    // replaced under the user's work: refused by name, before anything is written.
    const dirty = dirtyFiles(writes.map((w) => w.path).filter((p) => !samePath(p, fsPath)));
    if (dirty.length > 0) {
      const name = path.relative(this.workspaceRoot, dirty[0]).split(path.sep).join('/');
      throw new EditRefused(`${name} has unsaved changes. Save or revert it, then try again.`);
    }

    this.pendingUpdates.set(panelKey, true);
    this.dropTimer.mark('planned', fsPath);
    let applied: AppliedFileWrites;
    try {
      const result = await this.applyAndSaveWrites(document, primaryText, writes, options);
      if (!result) return false;
      applied = result;
      if (options.at) options.at.stage = 'other';
      // Only the files this edit wrote: every other table keeps its parse,
      // and the attach memo its result unless a relationships file or a
      // table's columns or keys changed. The relationships files it wrote
      // are read once more, from disk, so the next edit's snapshot reads none.
      const written = writtenPaths(applied);
      this.tableLibraryService.invalidatePaths(written);
      await this.primeWrittenRelationships(written);
      if (refreshWebview && webview) {
        await this.sendSubjectAreaData(document, webview);
        this.postDropTrace(document, webview);
      }
    } finally {
      this.pendingUpdates.delete(panelKey);
    }

    const touchedModels = [
      ...(modelFiles?.save ?? []).map((entry) => entry.model.name),
      ...(modelFiles?.delete ?? []).map((d) => (typeof d === 'string' ? d : d.name)),
    ];
    await this.refreshSubjectAreasReferencingTables(new Set(touchedModels), panelKey);
    this._onDidWriteSubjectArea.fire({
      uri: document.uri,
      modelLibraryChanged: applied.created.length > 0 || applied.deleted.length > 0,
      ...(layoutOnly ? { layoutOnly: true } : {}),
    });
    // Other diagrams this edit wrote (never a table or relationships file).
    const otherDiagrams = new Set<string>();
    for (const w of writes) {
      if (w.kind === 'delete' || this.isLibraryPath(w.path)) continue;
      if (!samePath(w.path, fsPath)) otherDiagrams.add(w.path);
    }
    for (const diagram of otherDiagrams) {
      const uri = vscode.Uri.file(diagram);
      this._onDidWriteSubjectArea.fire({ uri, modelLibraryChanged: false });
      const other = this.openPanels.get(uri.toString());
      if (other && !this.disposedWebviews.has(other.webview)) await this.sendSubjectAreaData(other.document, other.webview, uri.toString());
    }

    onSuccess?.();
    return true;
  }

  /**
   * Apply `writes` with the primary document's new text as ONE WorkspaceEdit
   * (`applyFileWrites`), then save every document it touched and record each
   * file as an own write once its bytes are on disk. Every path is announced
   * to the own-write tracker first, so a watcher that fires before a save
   * completes waits for it. Reports a rejected edit or an unsaved file to the
   * webview; returns what was applied, or null when VS Code rejected it.
   * The caller holds `pendingUpdates`.
   */
  private async applyAndSaveWrites(
    document: vscode.TextDocument,
    primaryText: string,
    writes: readonly FileWrite[],
    options: Parameters<SemanticEditorProvider['applySubjectAreaEdit']>[2],
    /** Replace only the primary's changed range: the DBML layout-only path alone. */
    minimalPrimary = false,
  ): Promise<AppliedFileWrites | null> {
    const { webview, errorLabel } = options;
    const panelKey = document.uri.toString();
    const fsPath = document.uri.fsPath;
    const expected = [fsPath, ...writes.map((w) => w.path)];
    const expectation = this.ownWriteTracker.expectWrite(expected);
    try {
      const applied = await applyFileWrites(writes, {
        primary: { document, text: primaryText },
        ...(minimalPrimary ? { minimalPrimary: true } : {}),
        semanticRoot: this.semanticRootDir(),
        ensureDir: (filePath) => { if (this.isLibraryPath(filePath)) this.tableLibraryService.ensureDir(filePath); },
      });
      if (!applied.ok) {
        telemetry.error('editRejected');
        // Put back: the caller's label, else the plain refusal (§5.3 step 7).
        // Not put back: the reconcile's modal already lists the files, and a
        // toast saying nothing changed would contradict it.
        if (webview && applied.unrestored.length === 0) {
          webview.postMessage({ type: 'error', payload: { message: errorLabel ?? EDIT_NOT_APPLIED_MESSAGE } });
        }
        return null;
      }
      options.onApplied?.();
      this.dropTimer.mark('applied', fsPath);
      const unsaved: string[] = [];
      const saveFailures = new Set<SaveFailure>();
      const onSaveFailure = (reason: SaveFailure) => saveFailures.add(reason);
      let modelFileUnsaved = false;
      if (await saveDocument(document, onSaveFailure)) {
        this.ownWriteTracker.recordWrite(fsPath);
      } else {
        unsaved.push(fsPath);
      }
      for (const filePath of applied.created) this.ownWriteTracker.recordWrite(filePath);
      for (const filePath of applied.deleted) this.ownWriteTracker.recordDelete(filePath);
      for (const { from, to } of applied.renamed) {
        this.ownWriteTracker.recordDelete(from);
        this.ownWriteTracker.recordWrite(to);
      }
      const ourPaths = this.editedTablePaths.get(panelKey) ?? new Set<string>();
      for (const uri of applied.replaced) {
        // Remember what WE edited for this diagram, so an undo/redo only ever
        // flushes those.
        ourPaths.add(uri.fsPath);
        if (await saveDocumentByUri(uri, onSaveFailure)) {
          this.ownWriteTracker.recordWrite(uri.fsPath);
        } else {
          unsaved.push(uri.fsPath);
          if (this.isLibraryPath(uri.fsPath)) modelFileUnsaved = true;
        }
      }
      for (const filePath of applied.created) ourPaths.add(filePath);
      if (ourPaths.size > 0) this.editedTablePaths.set(panelKey, ourPaths);
      this.dropTimer.mark('saved', fsPath);
      if (unsaved.length > 0) {
        for (const code of saveFailureCodes(saveFailures, { modelFile: modelFileUnsaved })) telemetry.error(code);
        options.onUnsaved?.();
        webview?.postMessage({ type: 'error', payload: { message: this.describeUnsaved(unsaved) } });
      }
      return applied;
    } finally {
      this.ownWriteTracker.settleWrites(expectation);
    }
  }

  /**
   * {@link applySubjectAreaEdit} for an edit that changed only the layout
   * (table positions, sticky-note boxes; {@link isLayoutOnlyChange}): a drag,
   * an auto layout, a note moved or resized. Nothing in the table library
   * can change, so nothing is planned against it: no `planTableWrites`, no
   * library plan or attachment, no settle pass, no diagram render.
   *
   * - A DBML diagram rewrites its Project's `erd_layout` and nothing else
   *   ({@link layoutOnlyText}, never formatted), sent as the diagram's
   *   minimal-range replace: native Cmd+Z then rewinds that one edit. A
   *   conflicted `erd_layout` refuses it (a toast). The reading of the text
   *   it wrote is remembered (`primeLayoutOnlyReading`), so the next drag
   *   compiles nothing.
   * - A JSON diagram holds its positions, so its own text is rendered as on
   *   any edit (cheap: no library involved), as a full-range replace.
   *
   * Still one WorkspaceEdit, one save, one undo step, own writes recorded
   * after the bytes land. Nothing in the library is invalidated, and
   * `onDidWriteSubjectArea` carries `layoutOnly`, so the sidebar trees are
   * not refreshed.
   */
  private async applyLayoutOnlyEdit(
    document: vscode.TextDocument,
    file: ParsedSubjectArea,
    text: string,
    options: Parameters<SemanticEditorProvider['applySubjectAreaEdit']>[2],
  ): Promise<boolean> {
    const { refreshWebview = true, webview, onSuccess } = options;
    const panelKey = document.uri.toString();
    const fsPath = document.uri.fsPath;
    const dbml = file.storage === 'dbml';
    let primaryText: string;
    try {
      if (dbml) {
        primaryText = layoutOnlyText(file, text, fsPath, path.dirname(this.tableLibraryService.getTablesDir()));
      } else {
        const [primary] = codecFor(fsPath).render(file, text, fsPath);
        primaryText = primary.kind === 'delete' ? text : primary.text;
      }
    } catch (err) {
      throw this.refusalOf(err);
    }
    // Nothing moved (a drop where it was): no edit, no save, no undo step.
    if (primaryText === text) {
      onSuccess?.();
      return true;
    }

    this.pendingUpdates.set(panelKey, true);
    try {
      const applied = await this.applyAndSaveWrites(document, primaryText, [], options, dbml);
      if (!applied) return false;
      if (options.at) options.at.stage = 'other';
      if (dbml) primeLayoutOnlyReading(text, primaryText, fsPath, file.parsed);
      if (refreshWebview && webview) {
        await this.sendSubjectAreaData(document, webview);
      }
    } finally {
      this.pendingUpdates.delete(panelKey);
    }
    this._onDidWriteSubjectArea.fire({ uri: document.uri, modelLibraryChanged: false, layoutOnly: true });
    onSuccess?.();
    return true;
  }

  /**
   * {@link rewriteOtherSubjectAreas} for every diagram format (§2.6): each
   * other diagram, parsed from its open document or the disk, run through
   * `rewrite`, and the ones it changes rendered against the library as the
   * edit leaves it — a DBML one with its imports recomputed and a conflicted
   * `erd_layout` kept as it is (§1.6). Throws, naming it, when a file it
   * would change is open with unsaved edits, and when a DBML diagram that
   * names a table whose path the edit changes (`changed`) cannot be read or
   * rendered: it would keep a `use` line to a file that is gone. Any other
   * DBML diagram that does not read is left as it is.
   */
  private rewriteOtherSubjectAreaWrites(
    currentPath: string,
    rewrite: (parsed: Record<string, unknown>, storage: 'json' | 'dbml', members?: DiagramMemberTable) => boolean,
    resolver: SubjectAreaResolver,
    options: {
      /** Only DBML diagrams: JSON ones are neither parsed nor dirty-checked. */
      dbmlOnly?: boolean;
      /** The plan whose path changes refuse an unreadable diagram (default: the resolver's). */
      plan?: DbmlLibraryWritePlan;
    } = {},
  ): FileWrite[] {
    const semanticRoot = this.semanticRootDir();
    // The tables whose file the edit renames, moves, deletes or re-qualifies (not the ones it creates).
    const changed = options.plan ? settleSignalsOf(options.plan) : { pathChanged: resolver.pathChanged };
    const out: FileWrite[] = [];
    for (const summary of this.listOtherSubjectAreas(currentPath)) {
      if (summary.storage !== 'dbml') {
        if (options.dbmlOnly) continue;
        for (const { filePath, text } of this.rewriteOtherSubjectAreas(currentPath, rewrite, [summary])) {
          out.push({ kind: 'replace', path: filePath, text });
        }
        continue;
      }
      const original = this.openOrDiskText(summary.filePath);
      if (original === null) continue;
      const rel = path.relative(semanticRoot, summary.filePath).split(path.sep).join('/');
      // What it imports, from a syntax-only read: whether a member's path changes decides refuse-or-skip.
      const memberPath = (): string | undefined => {
        const imports = diagramSummaryForFile(rel, summary.filePath, this.openDocumentText(summary.filePath));
        return changedMemberPath(rel, original, imports === 'unreadable' ? null : imports, changed);
      };
      let rendered: FileWrite[];
      try {
        const file = codecFor(summary.filePath).parse(original, summary.filePath);
        // With the diagram's own names for its members (a DBML diagram's member may be `<schema>.<name>`).
        if (!rewrite(file.parsed, 'dbml', file.members)) continue;
        // Not the diagram being edited: its imports are recomputed, a conflicted erd_layout stays as it is (§1.6).
        rendered = codecFor(summary.filePath).render(file, original, summary.filePath, { ...resolver, refreshRelationshipsUses: true, keepLayoutIfConflicted: true });
      } catch (err) {
        const oldPath = memberPath();
        if (oldPath !== undefined) throw unsettledDiagramRefusal(rel, problemOf(err, rel, summary.filePath), oldPath);
        log.warn(`[SemanticEditorProvider] ${summary.filePath} left as it is: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const changedWrites = rendered.filter((w, i) => i > 0 || (w.kind !== 'delete' && w.text !== original));
      if (changedWrites.length === 0) continue;
      const dirty = dirtyFiles(changedWrites.map((w) => w.path));
      if (dirty.length > 0) {
        const name = path.relative(this.workspaceRoot, dirty[0]).split(path.sep).join('/');
        throw new UnsavedFilesRefused(dirty, `${name} has unsaved changes. Save or revert it, then try again.`);
      }
      out.push(...changedWrites);
    }
    return out;
  }

  /** An open document's text (unsaved edits included), else undefined. */
  private openDocumentText(filePath: string): string | undefined {
    return vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && samePath(d.uri.fsPath, filePath))?.getText();
  }

  /**
   * The settle (§2.6): every other DBML diagram whose `use` lines the plan
   * invalidates (`needsSettle`), re-rendered with no change of its own in
   * the same WorkspaceEdit, through the one settle every write path shares
   * (`settleDbmlDiagramWrites`). An edit that changes no path, creates no
   * table, re-qualifies nothing and moves no Ref pair lists and reads
   * nothing. `skip` holds the diagrams the caller already writes (resolved
   * paths). Throws, naming it, when a diagram it would change is open with
   * unsaved edits.
   */
  private settleDbmlDiagrams(currentPath: string, skip: ReadonlySet<string>, plan: DbmlLibraryWritePlan): FileWrite[] {
    if (settlesNothing(plan)) return [];
    const diagrams = this.listOtherSubjectAreas(currentPath)
      .filter((s) => s.storage === 'dbml' && !skip.has(path.resolve(s.filePath)))
      .map((s) => s.filePath);
    const out = settleDbmlDiagramWrites({
      semanticRoot: this.semanticRootDir(),
      diagrams,
      plan,
      readText: (filePath) => this.openOrDiskText(filePath),
      openText: (filePath) => this.openDocumentText(filePath),
    });
    if (out.length > 0) {
      const dirty = dirtyFiles(out.map((w) => w.path));
      if (dirty.length > 0) {
        const name = path.relative(this.workspaceRoot, dirty[0]).split(path.sep).join('/');
        throw new UnsavedFilesRefused(dirty, `${name} has unsaved changes. Save or revert it, then try again.`);
      }
    }
    return out;
  }

  /**
   * The other v5 domain files `rewrite` changes, with their new text (#133
   * L5). Read from disk, as the next canvas load would; a file that does not
   * parse is left alone. Throws, naming it, when a file it would change is
   * open with unsaved edits.
   */
  private rewriteOtherSubjectAreas(
    currentPath: string,
    rewrite: (parsed: Record<string, unknown>, storage: 'json' | 'dbml', members?: DiagramMemberTable) => boolean,
    summaries?: readonly import('../types/semantic').SubjectAreaSummary[],
  ): Array<{ filePath: string; text: string }> {
    const semanticDir = path.relative(this.workspaceRoot, path.dirname(this.tableLibraryService.getTablesDir()));
    const out: Array<{ filePath: string; text: string }> = [];
    for (const summary of summaries ?? this.subjectAreaService.listSubjectAreas(this.workspaceRoot, semanticDir)) {
      if (samePath(summary.filePath, currentPath)) continue;
      // A `.dbml` diagram is never JSON.parse'd here (rewriteOtherSubjectAreaWrites renders it).
      if (summary.storage === 'dbml') continue;
      let original: string;
      let parsed: Record<string, unknown>;
      try {
        original = fs.readFileSync(summary.filePath, 'utf-8');
        parsed = JSON.parse(original) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      const format = detectSubjectAreaFormat(parsed);
      if (format !== 'v5' && format !== 'v6') continue;
      // A v6 diagram (#162) is rewritten under the v5 keys and written back in its own naming (#182).
      if (format === 'v6') {
        parsed = normaliseSubjectAreaDocument(parsed);
        markTableNamingDocument(parsed);
      }
      if (!rewrite(parsed, 'json')) continue;
      if (dirtyFiles([summary.filePath]).length > 0) {
        const name = path.relative(this.workspaceRoot, summary.filePath).split(path.sep).join('/');
        throw new EditRefused(`${name} has unsaved changes. Save or revert it, then try again.`);
      }
      // Only the renamed strings change: the file keeps its layout and line endings.
      const text = rewriteJsonScalars(original, subjectAreaFileObject(parsed))
        ?? serialiseSubjectArea(parsed, original);
      out.push({ filePath: summary.filePath, text });
    }
    return out;
  }

  /** The error shown when files an edit changed could not be saved. */
  private describeUnsaved(filePaths: string[]): string {
    const names = filePaths.map((p) => path.relative(this.workspaceRoot, p).split(path.sep).join('/'));
    return `Could not save ${names.join(', ')} — the change is open in the editor but not on disk. ` +
      'Save the file from its tab (or revert it), then try again.';
  }

  /**
   * The open domain document, parsed for an edit or a handler that reads it
   * (#151). Core's `parseSubjectAreaJson` reads it — the load path's parser — so a
   * document that is empty, not JSON, or holds git conflict markers (written
   * while the canvas was open, before its refresh) refuses with the load
   * path's plain message ("…has unresolved git merge conflicts (first at
   * line N)…") instead of a raw SyntaxError, naming the file project-relative
   * as other toasts do. It throws `EditRefused` before any edit is built, so
   * nothing is written. Telemetry sniffs and refresh paths keep their own
   * tolerant `JSON.parse`: a bad document there is not the user's error.
   */
  private parseSubjectAreaDocument(document: vscode.TextDocument, text: string = document.getText()): Record<string, unknown> {
    return this.parseSubjectAreaFile(document, text).parsed;
  }

  /**
   * {@link parseSubjectAreaDocument} with what the codec knows besides the
   * object (§5.2): the storage, and for a DBML diagram its version and
   * writable flag. A `.dbml` diagram reads into a plain v5 object (D8).
   */
  private parseSubjectAreaFile(document: vscode.TextDocument, text: string = document.getText()): ParsedSubjectArea {
    const shown = this.shownSubjectAreaPath(document.uri.fsPath);
    const codec = codecFor(document.uri.fsPath);
    try {
      // Messages name the file project-relative.
      return codec.parse(text, shown);
    } catch (err) {
      if (err instanceof SubjectAreaFileError) {
        const fileProblem = this.subjectAreaFileProblemPayload(err, document.uri.fsPath);
        if (!fileProblem) throw new EditRefused(err.message);
        const next = fileProblem.fileProblem === 'empty' ? 'Restore its content, then try again.' : 'Fix it and save, then try again.';
        throw new EditRefused(`${fileProblem.message} ${next}`);
      }
      if (err instanceof NotASubjectAreaObject) {
        throw new EditRefused(`Diagram file ${shown} does not contain a JSON object.`);
      }
      if (err instanceof SubjectAreaValidationError) throw new EditRefused(err.message);
      throw err;
    }
  }

  /** A path relative to the semantic dir, made absolute. */
  private semanticAbsoluteOf(rel: string): string {
    return path.join(this.semanticRootDir(), ...rel.split('/'));
  }

  /**
   * The `use` spellings the DBML diagram and relationships files of an edit
   * would import from two different table files (`sharedUseSpellings`) that
   * they do not already, or that a file already shares and the edit writes
   * a new line naming (a Ref end or `use` line spelled so, which no table
   * would be drawn for): what the edit adds, never a file's lines left as
   * they were.
   */
  private sharedSpellingsAdded(document: vscode.TextDocument, primaryText: string, writes: readonly FileWrite[]): Array<SharedUseSpelling & { file: string }> {
    const root = this.semanticRootDir();
    const relOf = (p: string): string => path.relative(root, p).split(path.sep).join('/');
    const files: Array<{ abs: string; before: string | null; after: string }> = [];
    if (this.isDbmlDocument(document)) files.push({ abs: document.uri.fsPath, before: document.getText(), after: primaryText });
    for (const w of writes) {
      if (w.kind === 'delete' || !/\.dbml$/i.test(w.path) || samePath(w.path, document.uri.fsPath)) continue;
      const kind = classifySemanticFile(relOf(w.path), { tablesDirIsLayer: false }).kind;
      if (kind !== 'relationships' && kind !== 'diagram') continue;
      files.push({ abs: w.path, before: w.kind === 'create' ? null : this.openOrDiskText(w.path), after: w.text });
    }
    const out: Array<SharedUseSpelling & { file: string }> = [];
    for (const f of files) {
      if (f.before === f.after) continue;
      const rel = relOf(f.abs);
      const after = sharedUseSpellings(f.after, rel);
      if (after.length === 0) continue;
      const before = new Set(f.before === null ? [] : sharedUseSpellings(f.before, rel).map(sharedUseSpellingKey));
      for (const group of after) {
        if (!before.has(sharedUseSpellingKey(group)) || addsLineNamingSpelling(f.before ?? '', f.after, group.spelling)) out.push({ ...group, file: rel });
      }
    }
    return out;
  }

  /** The tables of `groups` that Qualify can declare in their folder's schema: every one outside `public/`, once. */
  private qualifiableTablesOf(groups: readonly SharedUseSpelling[]): TableId[] {
    const ids = new Map<string, TableId>();
    for (const group of groups) {
      for (const use of group.uses) {
        if (use.id === undefined || use.id.schema.toLowerCase() === 'public') continue;
        ids.set(tableIdKey(use.id), { schema: use.id.schema, name: use.id.name });
      }
    }
    return [...ids.values()];
  }

  /** Ask before Qualify rewrites table files: true to qualify, false to write nothing. */
  private async askToQualifyTables(groups: readonly SharedUseSpelling[], ids: readonly TableId[]): Promise<boolean> {
    const group = groups[0];
    const name = group.uses[0].id?.name ?? group.spelling;
    const files = [...new Set(groups.flatMap((g) => g.uses.map((u) => u.resolved)))];
    const choice = await vscode.window.showWarningMessage(
      `${listInWords(files)} ${files.length === 2 ? 'both' : 'all'} declare Table ${group.spelling} with no schema. DBML reads them as one table, so dbdiagram.io and other DBML tools show only one ${name}.`,
      {
        modal: true,
        detail: `Qualify Tables declares ${listInWords(ids.map((id) => `Table ${id.schema}.${id.name}`))} and spells every use line and Ref that names them the same way, in this edit (one undo). Cancel changes nothing.`,
      },
      QUALIFY_TABLES_BUTTON,
    );
    return choice === QUALIFY_TABLES_BUTTON;
  }

  /**
   * Whether a relationships file (relative to the semantic dir) may import
   * two table files under one spelling, by the library's cached reading of
   * it (no read when it is current); true when there is no reading to ask.
   */
  private mayShareUseSpelling(file: string): boolean {
    const abs = this.semanticAbsoluteOf(file);
    const open = vscode.workspace.textDocuments.some((d) => d.uri.scheme === 'file' && samePath(d.uri.fsPath, abs) && d.isDirty);
    const reading = open ? undefined : this.tableLibraryService.readRelationshipsFile?.(abs);
    if (!reading) return true;
    const folder = path.posix.dirname(file);
    const paths = new Map<string, Set<string>>();
    for (const u of reading.useTables ?? []) {
      const key = `${(u.qualifier ?? '').toLowerCase()}\0${u.table.toLowerCase()}`;
      const resolved = path.posix.normalize(path.posix.join(folder, u.path.toLowerCase().endsWith('.dbml') ? u.path : `${u.path}.dbml`)).toLowerCase();
      const set = paths.get(key) ?? new Set<string>();
      set.add(resolved);
      paths.set(key, set);
      if (set.size > 1) return true;
    }
    return false;
  }

  /**
   * Before Qualify Tables: ask which table each Ref end means whose spelling
   * two `use` lines of its file give to different tables and whose columns
   * both tables have (`TableLibraryService.sharedSpellingEndsToDecide`), one
   * question per end. Undefined when the user cancels one: nothing is written.
   */
  private async chooseSharedSpellingEnds(ids: readonly TableId[]): Promise<SharedSpellingEndChoice[] | undefined> {
    const ends = this.tableLibraryService.sharedSpellingEndsToDecide?.(ids, (filePath) => this.openOrDiskText(filePath)) ?? [];
    const choices: SharedSpellingEndChoice[] = [];
    for (const [i, end] of ends.entries()) {
      const picked = await vscode.window.showQuickPick(
        end.candidates.map((id, j) => ({ label: `${id.schema}.${id.name}`, description: end.paths[j], id })),
        {
          title: `Which ${end.spelling} does this relationship mean?${ends.length > 1 ? ` (${i + 1} of ${ends.length})` : ''}`,
          placeHolder: `${end.file} line ${end.line}: ${end.refText}. ${end.fitting === 0
            ? `No ${end.spelling} has ${end.endText.slice(end.spelling.length + 1)}: pick the table it was meant for.`
            : `Every ${end.spelling} has ${end.endText.slice(end.spelling.length + 1)}, so only you can say which ${end.endText} means.`}`,
          ignoreFocusOut: true,
        },
      );
      if (picked === undefined) return undefined;
      choices.push({ file: end.file, line: end.line, side: end.side, table: picked.id });
    }
    return choices;
  }

  /**
   * Say so, once per session per file, when an opened DBML diagram (or a
   * relationships file it imports) already imports two tables under one
   * spelling: written by hand, by another tool, or by ERD Studio 2.0.4 or
   * older. Offers Qualify Tables, which fixes every such file in one edit.
   */
  private warnAboutSharedUseSpellings(document: vscode.TextDocument, webview: vscode.Webview): void {
    if (this.refreshHolds > 0 || !this.isDbmlDocument(document)) return;
    const root = this.semanticRootDir();
    const rel = path.relative(root, document.uri.fsPath).split(path.sep).join('/');
    const files = [rel];
    const diagramText = document.getText();
    const relationships = /^[ \t]*use[ \t]*\*[ \t]*from[ \t]*(['"])(.*?)\1/gm;
    let m: RegExpExecArray | null;
    while ((m = relationships.exec(diagramText)) !== null) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[2].toLowerCase().endsWith('.dbml') ? m[2] : `${m[2]}.dbml`));
      if (classifySemanticFile(target, { tablesDirIsLayer: false }).kind === 'relationships') files.push(target);
    }
    const groups: Array<SharedUseSpelling & { file: string }> = [];
    for (const file of files) {
      // A relationships file is looked at through the library's cached reading first: its text is read
      // (for the lines to name) only when two of its `use` lines spell a table alike.
      if (file !== rel && !this.mayShareUseSpelling(file)) continue;
      const text = file === rel ? diagramText : this.openOrDiskText(this.semanticAbsoluteOf(file));
      if (text === null) continue;
      for (const group of sharedUseSpellings(text, file)) groups.push({ ...group, file });
    }
    if (groups.length === 0) return;
    const key = `${document.uri.fsPath}\0shared-use\0${groups.map((g) => `${g.file}:${sharedUseSpellingKey(g)}`).join('|')}`;
    if (this.duplicateWarningsShown.has(key)) return;
    this.duplicateWarningsShown.add(key);
    const first = groups[0];
    const ids = this.qualifiableTablesOf(groups);
    // The Refs nothing decides are not drawn until each says which table it means: say how many.
    let undecided = 0;
    try {
      undecided = ids.length > 0 ? this.tableLibraryService.sharedSpellingEndsToDecide?.(ids, (filePath) => this.openOrDiskText(filePath)).length ?? 0 : 0;
    } catch {
      undecided = 0;
    }
    const notDrawn = undecided === 0 ? ''
      : ` ${undecided} Ref end${undecided === 1 ? '' : 's'} spelled ${first.spelling} could mean either table, so ${undecided === 1 ? 'that relationship is' : 'those relationships are'} not drawn; Qualify Tables asks you which table each means.`;
    void vscode.window.showWarningMessage(
      `${first.file}: ${sharedUseSpellingMessage(first, first.uses[first.uses.length - 1], 'canvas')}${notDrawn}`,
      ...(ids.length > 0 ? [QUALIFY_TABLES_BUTTON] : []),
    ).then(async (choice) => {
      if (choice !== QUALIFY_TABLES_BUTTON || this.disposedWebviews.has(webview)) return;
      try {
        const qualifyEnds = await this.chooseSharedSpellingEnds(ids);
        if (qualifyEnds === undefined || this.disposedWebviews.has(webview)) return;
        await this.applySubjectAreaEdit(document, () => { /* the tables' headers, use lines and Refs only */ }, {
          stage: 'logical',
          webview,
          modelFiles: { qualify: ids, qualifyEnds },
          errorLabel: 'Failed to qualify the tables.',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A refusal keeps its own words; anything else is ours (#319): the exception goes to the log and the report, never the toast.
        logHandlerFailure(`[SemanticEditorProvider] Qualify Tables failed: ${message}`, err);
        this.postHandlerFailure(webview, err, { title: 'Qualifying the tables' });
      }
    });
  }

  /**
   * Say so — once per session per file — when this domain uses a name that
   * two files in the library define. Only one of them can be used (names are
   * identities), so without this a gold canvas would quietly show the silver
   * `date` table's columns. The warning names both files and offers the fix.
   */
  private warnAboutDuplicateTables(domain: UnifiedSubjectArea, document?: vscode.TextDocument): void {
    if (this.refreshHolds > 0) return;
    const used = new Set(domain.logical.models.map((m) => m.name.toLowerCase()));
    // Told apart by identity, a copy is a duplicate of the table of its schema folder and name, which a
    // DBML diagram may call `<schema>.<name>`: its members' identities are what it uses (and the names of
    // members read by name alone).
    const usedIds = document && this.schemaScoped() && this.isDbmlDocument(document) ? this.memberIdentities(document) : undefined;
    const uses = (entry: TableFileEntry): boolean => (usedIds
      ? usedIds.ids.has(tableIdKey(entry.id ?? tableIdOfEntry(entry))) || usedIds.names.has(entry.name.toLowerCase())
      : used.has(entry.name.toLowerCase()));
    const rel = (p: string): string => this.tableLibraryService.libraryRelativePath(p);
    for (const entry of this.tableLibraryService.listTableFiles()) {
      if (!entry.shadowedBy || !uses(entry)) continue;
      const key = `${domain.layer}/${domain.domain}\0${entry.filePath}`;
      if (this.duplicateWarningsShown.has(key)) continue;
      this.duplicateWarningsShown.add(key);
      // In both libraries (#162): a project half-way between the v5 and v6
      // naming, or a DBML copy of a YAML table (part-way through Convert).
      // Reported, never resolved here — the ignored copy is not written.
      const shadowedBy = entry.shadowedBy;
      if (this.tableLibraryService.isCrossLibraryDuplicate(entry)) {
        void vscode.window.showWarningMessage(
          `"${entry.name}" has a file in both the old and the new table folder. ${domain.layer}/${domain.domain} uses ` +
          `${rel(entry.shadowedBy)}; ${rel(entry.filePath)} is ignored. Delete the copy you don't want.`,
          OPEN_BOTH_FILES_BUTTON,
        ).then((choice) => {
          if (choice === OPEN_BOTH_FILES_BUTTON) void openBothFiles(shadowedBy, entry.filePath);
        });
        continue;
      }
      const meantThisCopy = entry.folder === domain.layer;
      const message = `"${entry.name}" is defined twice. ${domain.layer}/${domain.domain} uses ${rel(entry.shadowedBy)}` +
        (meantThisCopy
          ? `, not the ${domain.layer} copy ${rel(entry.filePath)}, which is ignored.`
          : `; ${rel(entry.filePath)} is ignored.`);
      // The fix rewrites files, so it is offered only inside logical-models/.
      const fixable = !entry.library && entry.layer === undefined;
      void vscode.window.showWarningMessage(
        fixable ? message : `${message} Rename or delete one copy.`,
        ...(fixable ? ['Fix…'] : []),
        OPEN_BOTH_FILES_BUTTON,
      ).then((choice) => {
        if (choice === 'Fix…') {
          void vscode.commands.executeCommand('erdStudio.resolveDuplicateModel', entry.filePath);
        } else if (choice === OPEN_BOTH_FILES_BUTTON) {
          void openBothFiles(shadowedBy, entry.filePath);
        }
      });
    }
  }

  /**
   * Convert a SemanticSubjectArea to a DisplaySubjectArea for the webview.
   * viewConfig is passed separately since it lives at the unified domain root level.
   */
  private buildDisplaySubjectArea(
    domain: import('../types/semantic').SemanticSubjectArea,
    manifest: ManifestData,
    ymlData: YmlData,
    viewConfig: import('../types/semantic').ViewConfig,
    stubColumns?: string[],
    /** The diagram's file: a DBML diagram's tables are badged with the layer each was read from. */
    diagramPath?: string,
  ): DisplaySubjectArea {
    const memberFiles = this.memberFilesOf(diagramPath);
    const editorPayload = this.buildWebviewPayload(domain, manifest, ymlData, domain.modelFolder, memberFiles ? { memberFiles } : {});
    const readOnly = domain.stage === 'physical';
    const dbtKeyIndex = dbtKeyIndexOf(ymlData, manifest);

    const fields = this.displayFields();
    const display = toDisplaySubjectArea(domain, {
      viewConfig,
      stubColumns,
      layerConfig: this.layerService.getLayer(domain.layer),
      readOnly,
      editorPayload,
      // A relationship drawn backwards is flagged on dbt's evidence too (#163).
      dbtKeyIndex,
      // The project's fields.yml, only when it has one.
      ...(fields ? { fields } : {}),
    });
    // dbt's key evidence orients new relationships on an editable canvas (#133 L1).
    return readOnly ? display : this.withWhereThingsLand(this.withOwnRelationships(this.withTableLayers(withDbtKeyHints(display, dbtKeyIndex), diagramPath), diagramPath), diagramPath);
  }

  /**
   * Where New Table puts a table, for its Schema field: the layer's schema
   * folders and the default (`newTableSchemaChoice`), only when the
   * diagram's new tables are DBML (`newTableFolder`); a YAML project is
   * unchanged. Lists table files; reads none.
   */
  private withWhereThingsLand(display: DisplaySubjectArea, diagramPath: string | undefined): DisplaySubjectArea {
    if (diagramPath === undefined) return display;
    try {
      const home = this.newTableFolder(diagramPath);
      if (home === undefined || typeof home === 'string') return display;
      const choice = newTableSchemaChoice({
        layer: home.layer,
        layerSchema: home.schema,
        members: display.models.map((m) => m.name),
        homes: tableHomesOf(this.tableLibraryService.listTableFiles()),
      });
      return { ...display, newTableSchemas: { dir: projectRelative(this.workspaceRoot, this.semanticRootDir()), ...choice } };
    } catch (err) {
      log.warn(`[SemanticEditorProvider] where new tables go: ${err instanceof Error ? err.message : String(err)}`);
      return display;
    }
  }

  /**
   * Answer `requestNewRelationshipFiles` (the New Relationship dialog
   * opening): the relationships file a new relationship of each of the
   * diagram's DBML tables goes to when that table holds the foreign key
   * (`placeNewRef`, through `newRelationshipPlacements`), project-relative,
   * and the files the dialog may save it in instead (`choices`: that file
   * first, then the layer's other readable relationships files; omitted when
   * empty). Asked for on demand, not sent with every payload: it reads every
   * relationships file. The member names come from the open document's
   * text (no table is resolved); a YAML project answers empty at once.
   */
  private sendNewRelationshipFiles(document: vscode.TextDocument, webview: vscode.Webview): void {
    const files: Record<string, string> = {};
    const choices: Record<string, NewRelationshipFileChoice[]> = {};
    try {
      // No DBML table in the project: no relationship of this diagram goes to a relationships file.
      const names = (this.tableLibraryService.writesDbml()
        ? subjectAreaTableNames(document.getText(), document.uri.fsPath)
        : null) ?? [];
      // Told apart by identity, each member is placed by the file its `use` line reads, and answered
      // under what the diagram calls it (the dialog looks each table up by its name on the canvas).
      const byRef = new Map<string, string>();
      const members = this.schemaScoped() && this.isDbmlDocument(document) ? this.parseSubjectAreaFile(document).members : undefined;
      const asked: Array<string | TableId> = this.schemaScoped() && this.isDbmlDocument(document)
        ? names.map((name) => {
          try {
            const table = this.canvasTable(document, name, members);
            if (!table.id) return name;
            byRef.set(tableIdKey(table.id), name.toLowerCase());
            return table.id;
          } catch {
            return name;
          }
        })
        : names;
      for (const [key, placed] of this.tableLibraryService.newRelationshipPlacements(asked)) {
        const name = byRef.get(key) ?? key;
        files[name] = projectRelative(this.workspaceRoot, placed.file);
        // The dialog's "Stored in" choice: the default first, then the layer's other readable files.
        choices[name] = placed.choices.map((rel) => ({
          path: rel,
          projectPath: projectRelative(this.workspaceRoot, this.tableLibraryService.semanticAbsolute(rel)),
        }));
      }
    } catch (err) {
      log.warn(`[SemanticEditorProvider] where new relationships go: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (this.disposedWebviews.has(webview)) return;
    this.post(webview, { type: 'newRelationshipFiles', payload: { files, ...(Object.keys(choices).length > 0 ? { choices } : {}) } });
  }

  /**
   * Which relationships the diagram file holds itself, so the detail panel's
   * Remove confirmation warns only about the ones that really go with a
   * table (`withRelationshipHomes`). Reads the open document's text when
   * there is one; a file that cannot be read is left unmarked.
   */
  private withOwnRelationships(display: DisplaySubjectArea, diagramPath: string | undefined): DisplaySubjectArea {
    if (diagramPath === undefined) return display;
    if (subjectAreaStorageOf(diagramPath) === 'dbml') return withRelationshipHomes(display, undefined, true);
    let own: unknown = null;
    try {
      const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === diagramPath);
      const text = open ? open.getText() : fs.readFileSync(diagramPath, 'utf-8');
      const logical = codecFor(diagramPath).parse(text, diagramPath).parsed.logical as { relationships?: unknown } | undefined;
      own = logical?.relationships;
    } catch {
      own = null;
    }
    return withRelationshipHomes(display, own, false);
  }

  /**
   * Each DBML table's own layer and every layer's config, so the canvas
   * badges a table borrowed from another layer with that layer, not the
   * diagram's. A DBML diagram's tables take the layer of the file each was
   * read from (its `use` path first, as core's loader reads it); a JSON
   * diagram's DBML tables, their file's. A project with no DBML tables is unchanged.
   */
  private withTableLayers(display: DisplaySubjectArea, diagramPath: string | undefined): DisplaySubjectArea {
    const read = diagramPath !== undefined ? this.subjectAreaService.dbmlMemberLayers(diagramPath) : undefined;
    const homes = read ? undefined : tableHomesOf(this.tableLibraryService.listTableFiles());
    const layerOf = (name: string): string | undefined => read ? read.get(name.toLowerCase()) : homes?.get(name.toLowerCase())?.layer;
    if (!display.models.some((m) => layerOf(m.name) !== undefined)) return display;
    return {
      ...display,
      layerConfigs: this.layerService.getAllLayers(),
      models: display.models.map((model) => {
        const layer = layerOf(model.name);
        return layer !== undefined ? { ...model, layer } : model;
      }),
    };
  }

  /**
   * A domain file's path as the user should see it: project-relative with `/`
   * separators, or just its name when it is outside the project (another
   * drive on Windows), so no screen or toast shows an absolute path.
   */
  private shownSubjectAreaPath(fsPath: string): string {
    return projectRelative(this.workspaceRoot, fsPath);
  }

  /**
   * The "isn't valid JSON" / "is empty" screens' payload (#186) for a domain
   * file the user has to fix, or `undefined` for any other failure (a merge
   * conflict keeps its own screen). The message is the plain sentence the
   * screen and the toast over a live canvas both show; it carries the line
   * and column, so a second mistake elsewhere is news to `postLoadError`.
   */
  private subjectAreaFileProblemPayload(err: SubjectAreaFileError, fsPath: string): ErrorMessage['payload'] | undefined {
    if (err.mergeConflict) return undefined;
    const shown = this.shownSubjectAreaPath(fsPath);
    if (err.reason === 'empty') {
      return { message: `${shown} has no content.`, kind: 'domain-file', fileProblem: 'empty' };
    }
    if (err.reason === 'invalid-dbml') {
      // A broken DBML diagram gets the same syntax screen, worded for DBML (§4.7).
      return {
        message: describeDbmlMistake(shown, err),
        kind: 'domain-file',
        fileProblem: 'syntax',
        ...(err.line !== undefined ? { line: err.line } : {}),
        ...(err.column !== undefined ? { column: err.column } : {}),
        fileType: 'DBML',
      };
    }
    if (err.reason !== 'invalid-json') return undefined;
    return {
      message: describeJsonMistake(shown, err),
      kind: 'domain-file',
      fileProblem: 'syntax',
      ...(err.line !== undefined ? { line: err.line } : {}),
      ...(err.column !== undefined ? { column: err.column } : {}),
    };
  }

  /** The "deleted or renamed" screen's payload (#161), naming the file project-relative. */
  private subjectAreaMissingPayload(document: vscode.TextDocument): ErrorMessage['payload'] {
    const shown = this.shownSubjectAreaPath(document.uri.fsPath);
    return { message: `${shown} was deleted or renamed outside ERD Studio.`, kind: 'domain-missing' };
  }

  /** Throws `EditRefused` when the domain file is no longer on disk, before anything is written (#161). */
  private refuseIfSubjectAreaFileGone(document: vscode.TextDocument): void {
    if (!fs.existsSync(document.uri.fsPath)) {
      throw new EditRefused(`${this.subjectAreaMissingPayload(document).message} Nothing was saved.`);
    }
  }

  /**
   * A domain file was deleted, created or changed outside ERD Studio (the
   * watcher's `onSemanticFileDeleted` / `onSemanticFileChanged`). Every open
   * canvas whose file is really gone switches to the "deleted or renamed"
   * screen now, rather than drawing a stale, editable diagram until an
   * unrelated refresh fails (#161); one showing that screen whose file is back
   * (a `git checkout` back, an assistant rewriting it) is re-read, since a
   * file restored with the same text fires no document change. Each panel is
   * checked on disk rather than matched against the event's paths: git's
   * delete-then-rename fires deletes for files that are still there, and
   * those canvases are left alone. Writes nothing.
   */
  syncSubjectAreaFilePresence(): void {
    for (const [panelKey, panel] of this.openPanels) {
      const { document, webview } = panel;
      if (document.uri.scheme !== 'file') continue;
      const missing = this.subjectAreaMissingPayload(document);
      if (!fs.existsSync(document.uri.fsPath)) {
        this.postLoadError(webview, panelKey, missing, undefined, 'missing');
      } else if (this.lastLoadError.get(panelKey) === missing.message) {
        void this.sendSubjectAreaData(document, webview, panelKey);
      }
    }
  }

  /**
   * Parse the document, build display domain for the active stage, and send to webview.
   * On parse failure, sends an error message instead.
   *
   * Models that lack a viewConfig position get one ({@link placeUnstoredTables}):
   * merged into the payload in memory and held by the panel, never written,
   * so neither opening a diagram nor a refresh (manifest / yml changes,
   * external edits, a branch switch) changes the domain file. The first user
   * edit that writes the layout saves them ({@link foldUnstoredPositions}).
   * `firstLoad` (the `ready` path) marks the first load for its timing and
   * telemetry; for a diagram the user just created in this window
   * ({@link saveFirstLayoutWhenOpened}) it also saves that load's layout.
   * `timing`, when given, is filled with the milliseconds each step took
   * (the `ready` path's #371 telemetry: which step held a slow open).
   */
  private async sendSubjectAreaData(...args: Parameters<SemanticEditorProvider['sendSubjectAreaDataNow']>): ReturnType<SemanticEditorProvider['sendSubjectAreaDataNow']> {
    const drawn = await inSpan(canvasLog, `Read and post ${path.basename(args[0].uri.fsPath)}${args[3]?.firstLoad ? ' (first load)' : ' (refresh)'}`, () => this.sendSubjectAreaDataNow(...args), { group: 'open' });
    const [document, webview, panelKey = document.uri.toString()] = args;
    const loadFailed = drawn === undefined ? (args[3]?.firstLoad ? 'opening' as const : 'redrawing' as const) : undefined;
    await this.refreshComparison(panelKey, document, webview, loadFailed);
    return drawn;
  }

  /**
   * Work out the comparison on screen again after the canvas was redrawn (an
   * edit, an undo, a change to dbt's files, Refresh dbt data): otherwise it,
   * the staleness note and the report Compare's buttons act on would still
   * describe the files before. Only one made from the stage on screen: a
   * stage switch closes it in the webview. `loadFailed`: the diagram did not
   * load, and an error saying why is on screen.
   */
  private async refreshComparison(panelKey: string, document: vscode.TextDocument, webview: vscode.Webview, loadFailed?: 'opening' | 'redrawing'): Promise<void> {
    // The live entry: Compare may have been closed, or the stage switched, while the redraw awaited.
    const live = this.openPanels.get(panelKey);
    if (!live?.lastCompareAgainst || live.lastCompareAgainst === live.activeStage || this.logicalOnly || this.disposedWebviews.has(webview)) return;
    await this.handleToggleDiscrepancy(panelKey, document, webview, { enabled: true, compareAgainst: live.lastCompareAgainst }, loadFailed);
  }

  /** {@link sendSubjectAreaData}, without its span. */
  private async sendSubjectAreaDataNow(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    panelKey?: string,
    options: {
      firstLoad?: boolean;
      reshowError?: boolean;
      timing?: Partial<Record<SubjectAreaLoadStep, number>>;
      /** Run once dbt's manifest, schema yml and catalog are read, before the diagram is (the first load's `loading` message). */
      afterDbtRead?: () => Promise<void>;
    } = {},
  ): Promise<number | undefined> {
    const errorKey = panelKey ?? document.uri.toString();
    const reshow = options.reshowError === true;

    // A JSON file under the semantic dir is not automatically a domain. The
    // custom editor's `**/.erd-studio/*/*.json` selector also matches
    // `templates/*.json` and the other reserved directories, and a glob cannot
    // express the exclusion, so the refusal lives here. Rendering a canvas for
    // one of those can only ever end in a parse error the user cannot act on.
    if (!isSubjectAreaFilePath(document.uri.fsPath) && document.uri.fsPath.toLowerCase().endsWith('.dbml')) {
      // The selector (`*/diagrams/*.dbml`) is case-insensitive in VS Code, a
      // tab restored from 1.9 keeps its editor, and `vscode.openWith` ignores
      // the selector: a table, relationships, 1.9 or other `.dbml` gets the
      // not-a-diagram page (§1.8), never a reroute.
      this.postLoadError(webview, errorKey, {
        message: `${notADiagramMessage(document.uri.fsPath, path.dirname(this.tableLibraryService.getTablesDir()))} ${REOPEN_AS_TEXT_SENTENCE}`,
        kind: 'not-a-domain',
      }, undefined, 'notDomain');
      return undefined;
    }
    if (!isSubjectAreaFilePath(document.uri.fsPath)) {
      const semanticDirName = path.basename(path.dirname(path.dirname(document.uri.fsPath)));
      this.postLoadError(webview, errorKey, {
        message:
          `${path.basename(document.uri.fsPath)} is not an ERD Studio diagram file — ` +
          `diagrams live in ${semanticDirName}/{layer}/diagrams/{name}.dbml or ${semanticDirName}/{layer}/{name}.json. ` +
          `Open it as text to edit it.`,
        kind: 'not-a-domain',
      }, undefined, 'notDomain');
      return undefined;
    }

    // Which step is running, for an internal failure's telemetry (#262).
    let step: SubjectAreaLoadStep = 'manifest';
    // How long each step ran (#371): `mark` closes the running step and starts `next`.
    const timing = options.timing;
    let since = Date.now();
    const mark = (next: SubjectAreaLoadStep): void => {
      if (timing) {
        const now = Date.now();
        timing[step] = (timing[step] ?? 0) + (now - since);
        since = now;
      }
      step = next;
    };
    const flight = { overlapped: this.loadsInFlight.size > 0 };
    for (const other of this.loadsInFlight) other.overlapped = true;
    this.loadsInFlight.add(flight);
    try {
      const key = panelKey ?? document.uri.toString();
      const panel = this.openPanels.get(key);
      // Logical-only: there is no Physical stage to restore into.
      if (panel && this.logicalOnly) { panel.activeStage = 'logical'; }
      const activeStage = panel?.activeStage ?? 'logical';
      // The first load's phases at info, a refresh's at debug.
      const timer = phaseTimer(canvasLog, `${options.firstLoad ? 'Open' : 'Refresh'} ${document.uri.fsPath}`,
        { level: options.firstLoad ? 'info' : 'debug' });

      // The tab closed while a step waited (#474): what is left would be read for nobody.
      const closed = (): boolean => {
        if (!this.disposedWebviews.has(webview)) return false;
        timer.end('stopped: the tab was closed');
        return true;
      };

      // One phase per dbt read, so the log names the slow one (#371).
      timer.phase('reading dbt manifest.json');
      const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
      if (closed()) return undefined;
      mark('yml');
      timer.phase('reading dbt schema yml');
      const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
      if (closed()) return undefined;
      mark('catalog');
      timer.phase('reading dbt catalog.json');
      const catalog = await this.loadCatalog();
      mark('read');
      await options.afterDbtRead?.();
      if (closed()) return undefined;
      const dbtKeyIndex = dbtKeyIndexOf(ymlData, manifest);

      timer.phase('reading the diagram and its tables');
      let unifiedDomain = await this.readSubjectAreaTolerantly(document.uri.fsPath, { dbtKeyIndex });
      if (closed()) return undefined;
      this.warnAboutDuplicateTables(unifiedDomain, document);
      this.warnAboutSharedUseSpellings(document, webview);

      // A fresh domain — models but not one stored position, typically written
      // by an AI assistant with `viewConfig: {}` — is laid out by the webview's
      // ELK auto layout. The simple placement below still goes out in the
      // payload so the first paint is never at (0,0). Neither is written: the
      // webview sends its layout back as `updatePositions` with `unsaved`,
      // which the panel holds and draws again on every refresh (no second
      // layout, no jump), until the user's first layout edit saves it. Only a
      // layout owed to the user's own create or add (`saveAutoLayout`) goes
      // out with `saveLayout`, and the webview saves it as the Layout button
      // does. A DBML diagram's positions live in its Project's `erd_layout`.
      const fresh = activeStage === 'logical' && isFreshLayout(unifiedDomain);

      // Place the models that lack a position (e.g. added by AI agents).
      mark('positions');
      const placed = this.placeUnstoredTables(key, unifiedDomain);
      const autoLayout = fresh && !placed?.laidOut;
      // A logical load with tables, every one placed or some stored: no auto layout is owed any more.
      if (panel && activeStage === 'logical' && unifiedDomain.logical.models.length > 0 && !fresh) panel.saveAutoLayout = undefined;
      const owed = options.firstLoad === true && this.takeOwedLayout(document.uri.fsPath);
      if (owed && autoLayout && panel) panel.saveAutoLayout = true;
      if (placed) {
        if (owed && !autoLayout) {
          // The diagram the user just made opens partly placed: its placement is saved with it.
          timer.phase(`saving positions for ${plural(Object.keys(placed.positions).length, 'new table')}`);
          const positionsWritten = await this.autoPositionNewTables(document, placed.positions);
          if (positionsWritten === 'full') {
            // The full edit path may have settled more than the positions: read the diagram again.
            unifiedDomain = this.subjectAreaService.getSubjectArea(document.uri.fsPath, { dbtKeyIndex });
          }
          // A layout-only write stored exactly the positions merged below: nothing to read again.
        }
        // The payload carries the positions so the canvas never renders a model at (0,0).
        unifiedDomain.viewConfig.positions = { ...(unifiedDomain.viewConfig.positions ?? {}), ...placed.positions };
      }
      const saveLayout = autoLayout && panel?.saveAutoLayout === true;

      timer.phase(`building the ${activeStage} canvas`);
      let postedTables: number;
      if (activeStage === 'physical') {
        mark('physical');
        const physicalDomain = this.subjectAreaService.buildPhysicalSubjectArea(unifiedDomain, ymlData, manifest, catalog);
        postedTables = physicalDomain.models.length;
        const layerConfig = this.layerService.getLayer(unifiedDomain.layer);
        if (layerConfig) { physicalDomain.layerConfig = layerConfig; }
        const fields = this.displayFields();
        if (fields) { physicalDomain.fields = fields; }
        this.post(webview, { type: 'domainLoaded', payload: physicalDomain });
        mark('other');
        this.cancelCanvasContext(webview);
        this.noteDrawn(key, unifiedDomain.logical.models.map((m) => m.name));
        if (options.firstLoad) this.recordCanvasOpen(document, 'physical', physicalDomain.models.length, catalog !== undefined);
      } else {
        mark('display');
        const domain = SubjectAreaService.toLogicalStage(unifiedDomain);
        const displayDomain = this.buildDisplaySubjectArea(domain, manifest, ymlData, unifiedDomain.viewConfig, unifiedDomain.stubColumns, document.uri.fsPath);
        postedTables = displayDomain.models.length;
        // What the turn-round offer asks about (#163): the lines this canvas flags, without reading the file again.
        this.backwardsDrawn.set(document.uri.toString(), displayDomain.relationships.filter((r) => r.keysContradict));
        this.post(webview, {
          type: 'domainLoaded',
          payload: displayDomain,
          ...(autoLayout ? { autoLayout: true } : {}),
          ...(saveLayout ? { saveLayout: true as const } : {}),
          ...this.manifestHintFlag(),
          ...this.logicalOnlyFlag(),
        });
        // Asked once: the webview saves the layout this payload asks for. A
        // later load (a watcher, a branch switch) is not the user's doing, so
        // if this layout never comes back it is held, not saved.
        if (saveLayout && panel) panel.saveAutoLayout = undefined;
        mark('other');
        // What the canvas knows beyond the diagram, once the diagram has gone out.
        void this.sendCanvasContext(webview, displayDomain.models.map((m) => m.name), unifiedDomain.layer, document);
        // What the files hold that this picture does not show ("not shown" notes), worked out after it has gone out.
        this.noteDrawn(key, displayDomain.models.map((m) => m.name));
        void this.sendFilesNotShown(webview, key, document, displayDomain.models.map((m) => m.name));
        // Whether this project can still be converted to DBML: the information button.
        void this.sendConvertOffer(key);
        if (subjectAreaStorageOf(document.uri.fsPath) === 'dbml' && this.holdsOwnTables(document)) {
          // A single-file DBML dropped into a layer folder (§2.5): offer Import.
          this.post(webview, { type: 'dbmlEmbeddedTables' });
        }
        if (options.firstLoad) {
          this.recordCanvasOpen(document, 'logical', displayDomain.models.length, catalog !== undefined);
          if (displayDomain.models.length === 0) telemetry.feature('emptyCanvas');
        }
        if (autoLayout) telemetry.feature('autoLayout');
      }
      // A payload went out, so the next failure is news again.
      this.lastLoadError.delete(errorKey);
      timer.end(`posted ${plural(postedTables, 'table')}${autoLayout ? ' (auto layout next)' : ''}`);
      // Close the last step (what ran after the post), so `timing` adds up to this call.
      mark('other');
      return postedTables;
    } catch (err) {
      // A restored tab, or a refresh, whose file is gone (#161): the same
      // screen as a delete seen live, so Retry and Open as Text never show.
      if (err instanceof SubjectAreaFileError && err.reason === 'missing') {
        this.postLoadError(webview, errorKey, this.subjectAreaMissingPayload(document), err, 'missing');
        return undefined;
      }
      const fileProblem = err instanceof SubjectAreaFileError ? this.subjectAreaFileProblemPayload(err, document.uri.fsPath) : undefined;
      if (fileProblem) {
        this.postLoadError(webview, errorKey, fileProblem, err, classifySubjectAreaLoadFailure(err), undefined, reshow);
        return undefined;
      }
      if (err instanceof SubjectAreaFileError) {
        // A merge conflict, or a file that stayed locked or unreadable.
        this.postLoadError(webview, errorKey, {
          message: err.message,
          kind: 'domain-file',
          ...(err.mergeConflict ? { mergeConflict: true as const } : {}),
        }, err, classifySubjectAreaLoadFailure(err), undefined, reshow);
        return undefined;
      }
      this.postLoadError(webview, errorKey, this.subjectAreaLoadFailurePayload(err, document.uri.fsPath), err, classifySubjectAreaLoadFailure(err), step, reshow);
    } finally {
      this.loadsInFlight.delete(flight);
      // Another load ran beside this one: no step's time is this load's own,
      // so leave none, and the caller's slowestLoadStep counts the span as `other`.
      if (timing && flight.overlapped) {
        for (const s of Object.keys(timing) as SubjectAreaLoadStep[]) delete timing[s];
      }
    }
    return undefined;
  }

  /**
   * The screen for a load failure that is not about reading the file (#261):
   * a file ERD Studio reads but can't accept (`invalid`: the user's to fix,
   * named project-relative, through the commands' `describeDiagramFileProblem`)
   * or anything else (`internal`: ERD Studio's, the exception with every local
   * path redacted). Core's wrapped TypeError is `describeDiagramFileProblem`'s
   * "ours" case, so it gets the internal screen.
   */
  private subjectAreaLoadFailurePayload(err: unknown, fsPath: string): ErrorMessage['payload'] {
    if (err instanceof SubjectAreaValidationError && err.kind === 'layerNotConfigured') {
      return this.layerNotConfiguredPayload(fsPath);
    }
    if (err instanceof SubjectAreaValidationError) {
      const problem = describeDiagramFileProblem(err, fsPath, this.shownSubjectAreaPath(fsPath));
      if (problem) {
        const newerSchema = err.kind === 'newerSchema' || !problem.openable;
        return { message: `${problem.reason}.`, kind: 'invalid', ...(newerSchema ? { newerSchema: true as const } : {}) };
      }
    }
    const raw = err instanceof Error ? err.message : String(err);
    return { message: redactPaths(raw), kind: 'internal' };
  }

  /**
   * The screen for a diagram whose folder is not one of the project's layers
   * (#439): the file is fine, the project's layers are not, so the words name
   * the folder and the layers that open (the sentence `doctor` shares), and
   * the screen offers New Layer… (when the folder can be one) and Open
   * layers.json (when it exists) in place of Open as Text.
   */
  private layerNotConfiguredPayload(fsPath: string): ErrorMessage['payload'] {
    const dbmlPath = diagramPathOf(fsPath);
    const folder = tableFolderForSubjectArea(fsPath);
    const hasConfig = this.layerService.configFileExists();
    const layers: ProjectLayers = {
      configured: this.layerService.getValidLayerIds(),
      hasConfig,
      ...(hasConfig && this.layerService.getLoadError() !== null ? { configBroken: true } : {}),
    };
    let layerValue: string | undefined;
    if (!dbmlPath) {
      // A JSON diagram: its own "layer" (not a layer either, or core would have taken it) is a fix too.
      try {
        const value = (JSON.parse(fs.readFileSync(fsPath, 'utf8')) as { layer?: unknown }).layer;
        if (typeof value === 'string' && value !== '') layerValue = value;
      } catch {
        // Read a moment ago; without it the sentence names the folder alone.
      }
    }
    const semanticRoot = this.semanticRootDir();
    const message = diagramLayerProblemMessage({
      folder,
      dbml: dbmlPath !== undefined,
      semanticDir: projectRelative(this.workspaceRoot, semanticRoot),
      ...(layerValue !== undefined ? { layerValue } : {}),
      layers,
    });
    const layersFile = hasConfig ? projectRelative(this.workspaceRoot, this.layerService.getConfigPath()) : undefined;
    const openableLayersFile = layersFile !== undefined && !path.isAbsolute(layersFile) && layersFile.includes('/');
    return {
      message,
      kind: 'invalid',
      layerProblem: {
        addable: folderCanBecomeLayer(folder, layers),
        ...(openableLayersFile ? { layersFile } : {}),
        ...(layers.configBroken ? { layersBroken: true as const } : {}),
      },
    };
  }

  /**
   * `{ manifestMissing: true }` for a logical payload when dbt has not written
   * a manifest yet and this workspace has not dismissed the hint (#113), else
   * nothing. Call only after `loadManifest`, which is what sets `isMissing`,
   * and only for logical payloads.
   */
  private manifestHintFlag(): { manifestMissing?: true } {
    if (this.logicalOnly) return {};
    if (!this.manifestService.isMissing) return {};
    // A folder that is not a dbt project (#111) will never have a manifest.
    if (!hasDbtProjectFile(this.workspaceRoot)) return {};
    if (this.context.workspaceState?.get<boolean>(MANIFEST_HINT_DISMISSED_KEY)) return {};
    return { manifestMissing: true };
  }

  /** Whether a DBML diagram declares Tables of its own and has no table `use` line (§2.5). Never throws. */
  private holdsOwnTables(document: vscode.TextDocument): boolean {
    try {
      return codecFor(document.uri.fsPath).parse(document.getText(), document.uri.fsPath).holdsOwnTables === true;
    } catch {
      return false;
    }
  }

  /** Usage telemetry for a canvas's first load: only the stage, format and counts. */
  private recordCanvasOpen(document: vscode.TextDocument, stage: Stage, modelCount: number, hasCatalog: boolean): void {
    let format: 'v4' | 'v5' = 'v5';
    if (subjectAreaStorageOf(document.uri.fsPath) === 'dbml') {
      // A DBML diagram counts as 'v5' (D21), plus the feature: never JSON-parsed.
      telemetry.featureOnce('dbmlProject');
    } else {
      try {
        const detected = detectSubjectAreaFormat(JSON.parse(document.getText()) as Record<string, unknown>);
        if (detected === 'v4') format = 'v4';
        // A JSON diagram in the v6 table naming (still counted as 'v5'): once a day, off the onboarding trail.
        if (detected === 'v6') telemetry.featureQuiet('canvasJsonV6', true);
      } catch {
        // Loaded a moment ago, so this cannot really fail; v5 is the only other loadable format.
      }
    }
    telemetry.canvasOpened(stage, format, modelCount);
    telemetry.diagramUsed(document.uri.toString(), 'open');
    // Without dbt the manifest service is disabled and reports neither missing
    // nor stale: recording that as 'ok' would count a plain folder as a fresh
    // manifest. The day's manifest state stays 'unknown' instead.
    if (!this.logicalOnly) {
      telemetry.manifest(this.manifestService.isMissing ? 'missing' : this.manifestService.isStale ? 'stale' : 'ok');
      // #113: where a missing manifest is met (once per day).
      if (this.manifestService.isMissing) {
        telemetry.featureOnce(stage === 'logical' ? 'manifestMissingCanvas' : 'manifestMissingPhysical');
      }
    }
    telemetry.catalog(hasCatalog);
    this.recordDiagramFlags(document);
    if (stage === 'logical') {
      this.scheduleRelationshipSurvey(document);
      this.scheduleEditWarmUp(document);
    }
  }

  /**
   * Usage telemetry for a canvas's first load (2.0 B14): how the diagram
   * renders degraded — the loader's warning codes (a table not found, DBML
   * from another tool) and, for a DBML diagram, what its reading found (the
   * remembered one: no compile). Presence flags, once a day each. Never throws.
   * Skipped when usage telemetry is off: its only use is telemetry.
   */
  private recordDiagramFlags(document: vscode.TextDocument): void {
    if (!telemetry.enabled()) return;
    try {
      const fsPath = document.uri.fsPath;
      const features = loaderWarningFeatures(this.subjectAreaService.loaderWarningCodes(fsPath));
      if (subjectAreaStorageOf(fsPath) === 'dbml') features.push(...dbmlDiagramFeatures(readDbmlDiagram(document.getText(), fsPath)));
      for (const feature of features) telemetry.featureOnce(feature);
    } catch (err) {
      log.debug(`[SemanticEditorProvider] Diagram flags not recorded: ${err instanceof Error ? err.name : 'unknown'}`);
    }
  }

  /**
   * Run the canvas open's relationship survey ({@link recordRelationshipState})
   * a little later, off the open's critical path: it reads every table in
   * the library, which on a large library opened cold is most of the cost
   * of the open. Skipped when usage telemetry is off (nothing would be sent)
   * or the diagram has been closed since.
   */
  private scheduleRelationshipSurvey(document: vscode.TextDocument): void {
    const timer = setTimeout(() => {
      if (!telemetry.enabled() || !this.openPanels.has(document.uri.toString())) return;
      // Decided before anything is read: a survey that could record nothing new today is not run.
      if (!this.relationshipSurveyDue(document)) return;
      this.libraryWarmUp?.noteForegroundWork();
      void this.recordRelationshipState(document);
    }, this.relationshipSurveyDelayMs);
    (timer as { unref?: () => void }).unref?.();
  }

  /**
   * After a DBML diagram's canvas loads in a library whose relationships
   * files are large (`PREFETCH_MIN_BYTES`, with a parse pool), get ready
   * for its first relationship edit or Delete Table a moment later, in the
   * background ({@link warmForEdits}). Without this, that first edit read
   * the rest of the library and formatted the whole relationships file to
   * learn its layout, so it held the host about twice as long as the edits
   * after it (#397).
   */
  private scheduleEditWarmUp(document: vscode.TextDocument): void {
    if (!this.isDbmlDocument(document) || !this.parsePoolOrNull()) return;
    const timer = setTimeout(() => { void this.warmForEdits(document); }, this.editWarmUpDelayMs);
    (timer as { unref?: () => void }).unref?.();
  }

  /** The library state ({@link TableLibraryService.libraryStateKey}) the last edit warm-up left ready, so a second canvas does not do it again. */
  private editWarmUpDone: string | undefined;
  /** An edit warm-up running now: a second one waits for it rather than doing the same work beside it. */
  private editWarmUpRunning: Promise<void> | undefined;

  /**
   * What the first relationship edit or Delete Table after an open would
   * otherwise do in its own planning, done ahead of it and off the host
   * thread where it can be, so that edit costs what the ones after it do
   * (#397). Each step changes only caches, never a file:
   *
   * - the layout of each large relationships file is checked in the parse
   *   pool (`'layout'` jobs, at background priority): one found canonical is
   *   noted (`noteCanonicalDbml`), so the edit lays out only the lines it
   *   touched instead of formatting the whole file twice in the host;
   * - every table and relationships file is read and the library's
   *   relationships attached ({@link libraryTablesSliced}: the pool first,
   *   then a slice at a time with a yield between, then the one attach),
   *   which is what the plan's `libraryTables()` reads.
   *
   * Background work: the pool's jobs wait for any open's, and nothing here
   * runs when the canvas closed first or the library is ready already. Never
   * throws.
   */
  private async warmForEdits(document: vscode.TextDocument): Promise<void> {
    if (!this.openPanels.has(document.uri.toString())) return;
    if (this.editWarmUpRunning) {
      await this.editWarmUpRunning;
      return;
    }
    const run = (async (): Promise<void> => {
      const pool = this.parsePoolOrNull();
      // Without workers it would only move the reading into this thread: the first edit does it then, as before.
      if (!pool || !pool.available()) return;
      const library = this.tableLibraryService;
      try {
        const key = library.libraryStateKey();
        if (key === this.editWarmUpDone) return;
        const sized = library.listRelationshipsFiles().map((filePath) => ({ filePath, size: fileSize(filePath) }));
        if (sized.reduce((sum, file) => sum + file.size, 0) < PREFETCH_MIN_BYTES) return;
        const started = Date.now();
        const layouts = Promise.all(sized.filter((file) => file.size >= SLICE_MIN_LENGTH).map(async ({ filePath }) => {
          const result = await pool.parse({ kind: 'layout', filePath }, undefined, 'background');
          if (result?.kind === 'layout' && result.canonicalText !== undefined) noteCanonicalDbml(result.canonicalText);
        }));
        const tables = await this.libraryTablesSliced('the first edit after opening a diagram');
        await layouts;
        if (tables !== null) this.editWarmUpDone = library.libraryStateKey();
        canvasLog.debug(`Ready for the first edit in ${elapsedMs(started)} ms (the library read and attached, ${sized.length} relationships file(s)' layout checked)`);
      } catch (err) {
        // The first edit reads what it needs itself, as before.
        log.debug(`[SemanticEditorProvider] Edit warm-up skipped: ${err instanceof Error ? err.name : 'unknown'}`);
      }
    })();
    this.editWarmUpRunning = run;
    try {
      await run;
    } finally {
      if (this.editWarmUpRunning === run) this.editWarmUpRunning = undefined;
    }
  }

  /** The last relationship survey of this session: its UTC day and {@link relationshipSurveyKey} after it. */
  private lastRelationshipSurvey: { day: string; key: string } | undefined;

  /**
   * Whether the relationship survey could record anything new for `document`
   * today: not when every state it flags is flagged today already (each is
   * once a day), nor when this session surveyed today and neither the library
   * nor, for a JSON diagram, the diagram's own text changed since (the same
   * reads give the same counts). A few stats; nothing read.
   */
  private relationshipSurveyDue(document: vscode.TextDocument): boolean {
    try {
      if (telemetry.recordedToday(Object.values(SURVEY_FEATURES))) return false;
      const last = this.lastRelationshipSurvey;
      return !(last && last.day === utcDay(new Date()) && last.key === this.relationshipSurveyKey(document));
    } catch {
      return true;
    }
  }

  /** What a survey of `document` reads, as one string: the library's state, and a JSON diagram's own text (a DBML diagram holds no relationships). */
  private relationshipSurveyKey(document: vscode.TextDocument): string {
    const own = subjectAreaStorageOf(document.uri.fsPath) === 'dbml' ? '' : `${document.uri.toString()}\u0000${document.getText()}`;
    return `${this.tableLibraryService.libraryStateKey()}\u0001${own}`;
  }

  /**
   * Usage telemetry for a logical canvas's first load (#133): which states the
   * relationships it reads are in — counts only, at most once a day each. The
   * library is read a slice at a time (`listTablesWithFilesSliced`), yielding
   * between slices, so a large library never holds the host in one stretch.
   */
  private async recordRelationshipState(document: vscode.TextDocument): Promise<void> {
    try {
      // A DBML diagram is read through its codec (a v5 object, D8), never `JSON.parse`d.
      const parsed = subjectAreaStorageOf(document.uri.fsPath) === 'dbml'
        ? codecFor(document.uri.fsPath).parse(document.getText(), document.uri.fsPath).parsed
        : JSON.parse(document.getText()) as Record<string, unknown>;
      // Read only: a v6 file (#162) is surveyed like v5, through its v5 keys.
      const format = detectSubjectAreaFormat(parsed);
      const section = this.getStageSection(format === 'v6' ? normaliseSubjectAreaDocument(parsed) : parsed, 'logical');
      const v5 = format === 'v6' || this.isSubjectAreaV5(parsed);
      // Named as the library's relationships name them (its library reference, where two schema folders share a name).
      const models = v5 ? await this.libraryTablesSliced() : ((section.models ?? []) as SemanticTable[]).filter((m) => !!m && typeof m === 'object');
      // The library changed while it was read: surveyed on a later open (it is not marked as surveyed).
      if (models === null) return;
      // Every relationships file was read above (a v5 diagram): this reads none again.
      const unreadableEntries = v5 && this.tableLibraryService.hasUnreadableRelationships() ? 1 : 0;
      telemetry.relationshipState(surveyLibrary(models, (section.relationships ?? []) as Relationship[], { unreadableEntries }));
      this.lastRelationshipSurvey = { day: utcDay(new Date()), key: this.relationshipSurveyKey(document) };
    } catch (err) {
      log.error('[SemanticEditorProvider] relationship survey failed:', err);
    }
  }

  /**
   * Read a domain file, giving a writer that is replacing it time to finish.
   *
   * A domain file is replaced wholesale — by `git checkout`, by a formatter,
   * by an AI agent following the installed harness — and for a few
   * milliseconds mid-replacement it is empty or truncated. The watchers and
   * `onDidChangeTextDocument` fire on the create, so the canvas reads exactly
   * then. Re-reading a few times over ~1.2s turns what used to be a permanent
   * error screen into a refresh nobody notices.
   *
   * Only `transient` failures are retried: a file that is missing, unreadable
   * or structurally wrong will read the same way in a second, and making the
   * user wait to be told so helps nobody.
   */
  private async readSubjectAreaTolerantly(filePath: string, options: { dbtKeyIndex?: DbtKeyIndex } = {}): Promise<UnifiedSubjectArea> {
    return this.readTolerantly(filePath, () => this.subjectAreaService.getSubjectArea(filePath, options));
  }

  /** The same patience for any read of the domain file; `givenUp` stops the re-reading early. */
  private async readTolerantly<T>(filePath: string, read: () => T, givenUp: () => boolean = () => false): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return read();
      } catch (err) {
        const last = attempt >= SUBJECT_AREA_READ_RETRY_DELAYS_MS.length;
        if (last || !isRetryableSubjectAreaRead(err) || givenUp()) {
          throw err;
        }
        log.warn(
          `[SemanticEditorProvider] ${filePath} is ${err.reason} — ` +
          `re-reading in ${SUBJECT_AREA_READ_RETRY_DELAYS_MS[attempt]}ms (likely mid-write)`,
        );
        await delay(SUBJECT_AREA_READ_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  /**
   * A diagram went out to this canvas: it shows its files again, so the note
   * for a file that would not read goes, and what it was drawn from is
   * remembered for {@link revalidateAgainstDisk}.
   */
  private noteDrawn(panelKey: string, members: readonly string[]): void {
    const entry = this.openPanels.get(panelKey);
    if (!entry) return;
    entry.staleNote = undefined;
    if (!entry.document.isDirty) entry.saveFailed = false;
    try {
      entry.drawnFrom = { members: [...members], signature: this.filesSignatureOf(members) };
    } catch {
      entry.drawnFrom = undefined;
    }
  }

  /**
   * The diagram's file could not be read over a canvas that is already
   * drawn: the old picture stays (a toast says why, and can be dismissed),
   * so a note that cannot be dismissed says the picture is old for as long
   * as that is true. Nothing for a canvas with no picture yet (it shows the
   * error page) or a file that is gone (it shows "deleted or renamed").
   */
  private noteNotDrawn(panelKey: string, payload: ErrorMessage['payload'], failure: SubjectAreaLoadFailure): void {
    const entry = this.openPanels.get(panelKey);
    if (!entry?.loaded || failure === 'missing' || failure === 'notDomain') return;
    const shown = this.shownSubjectAreaPath(entry.document.uri.fsPath);
    const note: FileNote = payload.kind === 'internal'
      ? {
        code: 'refreshFailed',
        message: 'ERD Studio could not redraw this diagram. The canvas shows it as it was before. The problem is in ERD Studio, not in your files.',
        action: 'reloadFromDisk',
      }
      : {
        code: 'diagramNotRead',
        message: `${payload.message} The canvas shows the last version that read, until the file is fixed.`,
        file: shown,
        ...(payload.line !== undefined ? { line: payload.line } : {}),
      };
    if (entry.staleNote?.message === note.message) return;
    entry.staleNote = note;
    this.postFilesNotShown(panelKey);
  }

  /**
   * Post a load failure to the canvas, at most once per distinct message.
   *
   * Issue #64 arrived with the same parse error fifteen times in six seconds:
   * an external writer touched fifteen model files, each refresh re-read the
   * same broken domain, and each one logged and posted afresh. Repeating an
   * error the user is already looking at tells them nothing and buries the
   * genuinely new entries in the diagnostics the bug report collects.
   */
  private postLoadError(
    webview: vscode.Webview,
    errorKey: string,
    payload: ErrorMessage['payload'],
    err: unknown,
    failure: SubjectAreaLoadFailure,
    step?: SubjectAreaLoadStep,
    /**
     * The diagram's own file just changed and failed the same way: the toast
     * is shown again (it may have been dismissed), with no second log line or
     * telemetry count. The #64 flood came from refreshes of OTHER files.
     */
    reshow = false,
  ): void {
    this.noteNotDrawn(errorKey, payload, failure);
    if (this.lastLoadError.get(errorKey) === payload.message) {
      if (reshow) this.post(webview, { type: 'error', payload });
      return;
    }
    this.lastLoadError.set(errorKey, payload.message);
    telemetry.error('domainLoad');
    telemetry.error(subjectAreaLoadErrorCode(failure));
    // Which step threw, beside domainLoadInternal (the total, #262).
    if (failure === 'internal' && step) telemetry.error(subjectAreaLoadStepCode(step));
    if (failure !== 'missing') {
      // 2.0 B14: a failure over a live canvas (often an assistant part-way
      // through writing several files) is only flagged; one that keeps the
      // canvas from opening also says why, from core's fixed fields.
      if (this.openPanels.get(errorKey)?.loaded) {
        telemetry.feature('domainLoadOverLive');
      } else {
        telemetry.feature('domainLoadBlocking');
        const detail = subjectAreaLoadDetailCode(err);
        if (detail) telemetry.error(detail);
      }
    }
    if (failure === 'missing') {
      // The canvas's file was removed (an Undo of Convert, a delete or a
      // `git checkout` outside ERD Studio): expected, and the screen says
      // so. Not an error: no error line, nothing for a bug report.
      log.info(`[SemanticEditorProvider] ${payload.message} The canvas shows the "deleted or renamed" screen.`);
    } else {
      hostErrorLog.record('sendDomainData', err ?? payload.message);
      log.error(`[SemanticEditorProvider] Failed to load domain: ${payload.message}`);
    }
    this.post(webview, { type: 'error', payload });
  }

  /**
   * Detect models in logical.models that lack entries in viewConfig.positions
   * and compute positions for them. Pure — returns the computed positions (or
   * null when every model already has one) without touching the document.
   */
  private computeMissingPositions(
    unifiedDomain: { logical: { models: Array<{ name: string }>; relationships: Relationship[] }; viewConfig: { positions?: Record<string, NodePosition> } },
  ): Record<string, NodePosition> | null {
    return computeMissingPositions(unifiedDomain);
  }

  /**
   * Where this canvas draws the tables `unifiedDomain` stores no position
   * for, remembered as the panel's `unstoredPositions` (replaced, never
   * merged, so a branch switch drops what no longer applies). Pure but for
   * that: nothing is written. While the panel holds the webview's own
   * first-open ELK layout for these same tables and the file still stores no
   * position, those positions are drawn again (`laidOut`), so a refresh
   * never re-runs the layout or jumps the tables back to the host's
   * placement; otherwise (a stored position may sit where the held layout
   * draws another table) they are computed
   * ({@link computeMissingPositions}). Null when every table has a position.
   */
  private placeUnstoredTables(
    panelKey: string,
    unifiedDomain: Parameters<SemanticEditorProvider['computeMissingPositions']>[0],
  ): { positions: Record<string, NodePosition>; laidOut: boolean } | null {
    const entry = this.openPanels.get(panelKey);
    const computed = this.computeMissingPositions(unifiedDomain);
    if (!computed) {
      if (entry) entry.unstoredPositions = undefined;
      return null;
    }
    const members = membersKeyOf(unifiedDomain.logical.models.map((m) => m.name));
    const held = entry?.unstoredPositions;
    // Only while the file still stores no position: the held layout was drawn for an empty one, and a stored
    // position (an AI assistant's, a checkout's) may sit where it draws another table.
    if (held?.laidOut && held.members === members && isFreshLayout(unifiedDomain)
      && Object.keys(computed).every((name) => held.positions[name])) {
      const positions = Object.fromEntries(Object.keys(computed).map((name) => [name, held.positions[name]]));
      entry!.unstoredPositions = { positions, members, laidOut: true };
      return { positions, laidOut: true };
    }
    if (entry) entry.unstoredPositions = { positions: { ...computed }, members };
    return { positions: computed, laidOut: false };
  }

  /**
   * The webview's first-open ELK layout, sent as an `updatePositions` with
   * `unsaved` (the host said this layout is not to be saved): held as what
   * this canvas draws for the tables its diagram stores no position for, and
   * never written. Positions for any other table (a member with a stored
   * position, or no member at all) are ignored.
   */
  private holdAutoLayout(panelKey: string, webview: vscode.Webview, positions: Record<string, { x: number; y: number }>): void {
    const entry = this.openPanels.get(panelKey);
    const held = entry?.webview === webview ? entry.unstoredPositions : undefined;
    if (!entry || !held) return;
    const byLower = new Map(Object.keys(held.positions).map((name) => [name.toLowerCase(), name] as const));
    const laidOut: Record<string, NodePosition> = { ...held.positions };
    for (const [name, p] of Object.entries(positions)) {
      const own = held.positions[name] ? name : byLower.get(name.toLowerCase());
      if (own) laidOut[own] = { x: p.x, y: p.y };
    }
    entry.unstoredPositions = { positions: laidOut, members: held.members, laidOut: true };
  }

  /**
   * A DBML diagram whose layout an unasked-for position must not change:
   * read-only (a repeated Note name, a second Project), or below version 8
   * listing both tables of a pair (as 2.0.2 left it), which a write would
   * lift to version 8 with qualified lines (D-17; the user's own next edit
   * makes that switch, as doctor says). Its unstored positions stay held.
   */
  private holdsBackUnstoredPositions(file: ParsedSubjectArea): boolean {
    if (file.storage !== 'dbml') return false;
    if (file.writable === false) return true;
    const pair = (file.members?.rows ?? []).some((r) => r.ref.toLowerCase() !== r.name.toLowerCase());
    return pair && (file.dbmlSchemaVersion ?? 7) < 8;
  }

  /**
   * The user just created `domainPath` in this window through an ERD Studio
   * command (New Diagram, an import or draft's Keep, Import from dbt): its
   * first load's automatic layout is saved, as part of making the file.
   * Call before the diagram opens.
   */
  saveFirstLayoutWhenOpened(domainPath: string): void {
    this.layoutOwed.set(path.resolve(domainPath), Date.now());
  }

  /** Whether `domainPath`'s first load owes the user a saved layout ({@link saveFirstLayoutWhenOpened}); taken once. */
  private takeOwedLayout(domainPath: string): boolean {
    const key = path.resolve(domainPath);
    const at = this.layoutOwed.get(key);
    if (at === undefined) return false;
    this.layoutOwed.delete(key);
    return Date.now() - at <= PENDING_REVEAL_MS;
  }

  /**
   * Save the host's placement of the tables a diagram the user just created
   * stores no position for ({@link saveFirstLayoutWhenOpened}): its first
   * load is part of the user's own create, so the picture is kept. Every
   * other load writes nothing ({@link placeUnstoredTables}). A DBML diagram
   * that holds back positions ({@link holdsBackUnstoredPositions}), or whose
   * write is refused, is left as it is and the canvas still draws them.
   */
  private async autoPositionNewTables(
    document: vscode.TextDocument,
    computed: Record<string, NodePosition>,
  ): Promise<'layout' | 'full' | false> {
    // Merge computed positions into the document. No webview refresh — the
    // caller (sendSubjectAreaData) is about to send the payload itself.
    let layoutOnly = false;
    const save = async (): Promise<'layout' | 'full' | false> => {
      const written = await this.applySubjectAreaEdit(
        document,
        (_section, parsed) => {
          const viewConfig = (parsed.viewConfig ?? {}) as Record<string, unknown>;
          const existingPos = (viewConfig.positions ?? {}) as Record<string, NodePosition>;
          viewConfig.positions = { ...existingPos, ...computed };
          parsed.viewConfig = viewConfig;
        },
        { refreshWebview: false, stage: 'logical', onLayoutOnly: () => { layoutOnly = true; } },
      );
      return written ? (layoutOnly ? 'layout' : 'full') : false;
    };
    if (!this.isDbmlDocument(document)) return save();
    // A DBML diagram's save rewrites its erd_layout, which can be refused (the
    // diagram is read-only, or erd_layout holds a merge conflict). A load
    // never fails on a write: the canvas still loads with the computed positions.
    try {
      if (this.holdsBackUnstoredPositions(this.parseSubjectAreaFile(document))) return false;
      return await save();
    } catch (err) {
      if (err instanceof EditRefused || err instanceof DbmlEditRefused || err instanceof UnsavedFilesRefused) {
        log.warn(`[SemanticEditorProvider] Positions for ${document.uri.fsPath} not saved: ${err.message}`);
        return false;
      }
      throw err;
    }
  }

  /**
   * Refresh all open domain editors with fresh manifest data.
   * Called by extension.ts when manifest changes.
   * Stage-aware: panels viewing physical stage get physical data.
   */
  async refreshAllOpenSubjectAreas(...args: Parameters<SemanticEditorProvider['refreshAllOpenSubjectAreasNow']>): ReturnType<SemanticEditorProvider['refreshAllOpenSubjectAreasNow']> {
    return inSpan(canvasLog, `Refresh ${this.openPanels.size} open canvas(es)`, () => this.refreshAllOpenSubjectAreasNow(...args), { group: 'open' });
  }

  /** Whether any diagram is open on a canvas, so a refresh has something to redraw. */
  hasOpenCanvas(): boolean {
    return this.openPanels.size > 0;
  }

  /** {@link refreshAllOpenSubjectAreas}, without its span. */
  private async refreshAllOpenSubjectAreasNow(): Promise<void> {
    // Held (holdRefreshes): the command that holds redraws every canvas once it releases.
    if (this.refreshHolds > 0) { this.droppedRefreshes++; return; }
    let failed = false;
    for (const [panelKey, { document, webview, activeStage }] of Array.from(this.openPanels.entries())) {
      // The snapshot may include a panel that was disposed while an earlier
      // iteration awaited — skip it rather than refreshing a dead webview.
      if (this.disposedWebviews.has(webview) || !this.openPanels.has(panelKey) || this.forgetIfGone(panelKey)) {
        continue;
      }
      try {
        if (activeStage === 'physical') {
          await this.handleSwitchStage(panelKey, document, webview, 'physical');
          await this.refreshComparison(panelKey, document, webview);
        } else {
          await this.sendSubjectAreaData(document, webview, panelKey);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        telemetry.error('refreshFailed');
        log.error(
          `[SemanticEditorProvider] Refresh failed for ${document.uri.fsPath}: ${message}`,
        );
        this.post(webview, {
          type: 'error',
          payload: { message: `Refresh failed: ${message}` },
        });
        failed = true;
      }
    }
    // Every canvas was redrawn from the files as they are: an earlier failed redraw is made good.
    if (!failed && this.refreshFailure !== undefined) {
      this.refreshFailure = undefined;
      for (const panelKey of this.openPanels.keys()) this.postFilesNotShown(panelKey);
    }
  }

  /**
   * Refresh all open domain editors that reference a specific model.
   * Called when a logical-models/*.yml file changes externally (e.g., edited
   * from another domain, or modified by an AI tool directly), and by
   * `applySubjectAreaEdit` for the OTHER open panels after this provider wrote a
   * model file itself (its own write is suppressed at the watcher, so the
   * cross-panel refresh has to be driven from here).
   */
  async refreshSubjectAreasReferencingTable(modelName: string, exceptPanelKey?: string): Promise<void> {
    await this.refreshSubjectAreasReferencingTables([modelName], exceptPanelKey);
  }

  /**
   * {@link refreshSubjectAreasReferencingTable} for several tables at once:
   * each open canvas naming any of them is sent once, however many of them
   * it names (a branch switch or an assistant's bulk edit changes hundreds).
   */
  async refreshSubjectAreasReferencingTables(modelNames: Iterable<string>, exceptPanelKey?: string): Promise<void> {
    if (this.refreshHolds > 0) { this.droppedRefreshes++; return; }
    const wanted = new Set([...modelNames].map(normaliseName));
    if (wanted.size === 0) return;
    const label = wanted.size === 1 ? `model "${[...modelNames][0]}"` : `${wanted.size} models`;
    for (const [panelKey, { document, webview }] of Array.from(this.openPanels.entries())) {
      if (this.disposedWebviews.has(webview) || !this.openPanels.has(panelKey) || this.forgetIfGone(panelKey)) {
        continue;
      }
      // The panel that made the edit has already been refreshed by
      // applySubjectAreaEdit — re-sending would clear the user's selection.
      if (exceptPanelKey !== undefined && panelKey === exceptPanelKey) {
        continue;
      }
      try {
        // Check if this domain references a changed model. The shared
        // raw membership reader handles v5 name strings, v4/hybrid inline
        // objects, legacy top-level `models` and a DBML diagram's `use`
        // lines — and tolerates junk entries.
        const names = subjectAreaTableNames(document.getText(), document.uri.fsPath);
        if (names === null) throw new Error(`${this.shownSubjectAreaPath(document.uri.fsPath)} does not parse`);
        // A DBML diagram that names a member `<schema>.<name>` (another member has its name) is
        // asked by its members' own names too: a changed table is named by its own name.
        const qualified = names.some((n) => n.includes('.'));
        if (names.some((n) => wanted.has(normaliseName(n))) || (qualified && this.dbmlMemberNames(document).some((n) => wanted.has(normaliseName(n))))) {
          await this.sendSubjectAreaData(document, webview, panelKey);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error(`[SemanticEditorProvider] Refresh for ${label} failed: ${message}`);
      }
    }
  }

  /**
   * A table file changed outside ERD Studio: refresh the canvases naming it,
   * together with every other table that changes within
   * {@link TABLE_REFRESH_BATCH_MS} (one send per canvas for a burst, as the
   * sidebar trees already batch theirs).
   */
  queueTableRefresh(modelName: string): void {
    this.queuedTableRefresh.add(modelName);
    if (this.tableRefreshTimer !== undefined) return;
    this.tableRefreshTimer = setTimeout(() => {
      this.tableRefreshTimer = undefined;
      const names = [...this.queuedTableRefresh];
      this.queuedTableRefresh.clear();
      void this.refreshSubjectAreasReferencingTables(names);
    }, TABLE_REFRESH_BATCH_MS);
  }

  /**
   * Close the canvases of these files (Convert replaced them with their
   * `.dbml`): each panel is disposed, which drops its state, and its entry
   * is forgotten even if the dispose never reaches us, so no refresh reads
   * a file that is gone.
   */
  closeCanvasesOf(fsPaths: readonly string[]): void {
    for (const [panelKey, entry] of Array.from(this.openPanels.entries())) {
      if (!fsPaths.some((p) => samePath(entry.document.uri.fsPath, p))) continue;
      // Every canvas of the file: the one in the entry and any it replaced.
      for (const canvas of [...(this.displacedPanels.get(panelKey) ?? []), entry]) {
        try { canvas.panel?.dispose(); } catch { /* already disposed */ }
        this.forgetPanel(panelKey, canvas.webview);
      }
    }
  }

  /**
   * Whether a canvas's panel is gone (VS Code closed its tab, e.g. when Undo
   * deleted its file) though its dispose never reached us: a disposed
   * panel throws on `active`. Forgets it when so.
   */
  private forgetIfGone(panelKey: string): boolean {
    const entry = this.openPanels.get(panelKey);
    if (!entry?.panel) return false;
    try {
      void entry.panel.active;
      return false;
    } catch {
      this.forgetPanel(panelKey, entry.webview);
      return true;
    }
  }

  /**
   * Whether a canvas's panel is on screen. Never throws: a panel VS Code
   * disposed without our hearing of it is forgotten and counts as not shown.
   */
  private panelOnScreen(panelKey: string): boolean {
    if (this.forgetIfGone(panelKey)) return false;
    try {
      return this.openPanels.get(panelKey)?.panel?.visible === true;
    } catch {
      return false;
    }
  }

  /**
   * Select and centre one relationship on the canvas of `uri` (the
   * Relationships view's Open in Diagram), or with `target.gentle` (a row's
   * click) select it at the zoom the user has, panning only to bring it into
   * view. A canvas that has loaded its
   * diagram gets it at once, switched to the logical stage first (the line is
   * a design relationship); one still opening gets it from the `ready`
   * handler, so the caller may ask before or after opening the editor.
   */
  async revealRelationship(uri: vscode.Uri, target: RevealRelationshipMessage['payload']): Promise<void> {
    const open = Array.from(this.openPanels.entries()).find(([, p]) =>
      p.loaded && !this.disposedWebviews.has(p.webview) && samePath(p.document.uri.fsPath, uri.fsPath));
    if (!open) {
      this.pendingReveals.set(uri.fsPath, { target, at: Date.now() });
      return;
    }
    const [panelKey, panel] = open;
    if (panel.activeStage !== 'logical') {
      await this.handleSwitchStage(panelKey, panel.document, panel.webview, 'logical');
    }
    this.post(panel.webview, { type: 'revealRelationship', payload: target } satisfies RevealRelationshipMessage);
  }

  /**
   * Select and centre one table, with its detail panel open, on the canvas of
   * `uri` (Go to Table on a table, the canvas's Show on Other Diagrams…), or,
   * `gentle` (a sidebar row's click), select it at the zoom the user has,
   * panning only to bring it into view, with no panel. As
   * {@link revealRelationship}: posted at once to a loaded canvas (switched
   * to the logical stage first), else held until its `ready` has its diagram.
   */
  async revealTable(uri: vscode.Uri, modelName: string, options: { gentle?: boolean } = {}): Promise<void> {
    await this.runTableAction(uri, { reveal: modelName, ...(options.gentle ? { gentle: true } : {}) });
  }

  /**
   * The diagram of the canvas last active, while it is still open and on
   * screen (a sidebar row's click highlights a table there when the active
   * editor is not a diagram); undefined otherwise.
   */
  lastActiveVisibleDiagramPath(): string | undefined {
    const key = this.lastActivePanelKey;
    if (!key || !this.panelOnScreen(key)) return undefined;
    const entry = this.openPanels.get(key);
    if (!entry || this.disposedWebviews.has(entry.webview)) return undefined;
    return entry.document.uri.fsPath;
  }

  /**
   * Add to Diagram… and a plain drop of Table Library rows on a diagram (its
   * drop receipt, `src/providers/libraryDropReceipts.ts`): once the canvas of
   * `uri` has its diagram, add `modelNames` through the Add Existing Tables
   * edit (`handleAddExistingModels`: one edit, one undo, placed next to
   * related tables), then select the first one added. When every one is on
   * the diagram already, the first is selected and named instead. The caller
   * opens the diagram. Resolves to the tables added (none when every one was
   * there already or the add was refused), or undefined when the canvas has
   * not loaded its diagram yet and the add is held for its `ready`.
   */
  async addTablesToDiagram(
    uri: vscode.Uri,
    modelNames: readonly string[],
    /**
     * Each table's file (absolute), index for index with `modelNames`: where
     * the library tells tables apart by identity, each is added (and found on
     * the diagram) by its file, never by a name another schema folder shares.
     */
    files?: readonly string[],
  ): Promise<string[] | undefined> {
    if (modelNames.length === 0) return [];
    const added = await this.runTableAction(uri, {
      reveal: modelNames[0],
      add: [...modelNames],
      ...(files !== undefined && files.length === modelNames.length ? { files: [...files] } : {}),
    });
    // A timed drop whose add wrote nothing is finished; one held for the canvas's `ready` settles when it runs.
    if (added !== undefined) this.dropTimer.settle(uri.fsPath);
    return added;
  }

  /**
   * A drop on the diagram at `filePath` that did not reach its canvas: one on
   * its row in the Diagrams view, or one the editor group took (it opened the
   * table's file, `missedCanvasDrop.ts`). Starts timing it.
   */
  noteDropSeen(route: Extract<DropRoute, 'missedDrop' | 'diagramsRow'>, filePath: string): void {
    this.dropTimer.dropSeen(route, filePath);
  }

  /** The diagram a timed drop is going to was brought forward (Add to Diagram's route). */
  noteDropDiagramOpened(filePath: string): void {
    this.dropTimer.mark('opened', filePath);
  }

  /** A finished drop: its line in the ERD Studio log, and its fixed telemetry keys. */
  private reportDrop(summary: DropSummary): void {
    try {
      dropLog.info(dropTimingLogLine(summary, path.basename(summary.target)));
      for (const key of dropTimingFeatures(summary)) telemetry.featureQuiet(key);
    } catch {
      // Timing must never break a drop.
    }
  }

  /** After a diagram is redrawn on its canvas: when a drop on it is timed, ask the canvas to say once it has painted. */
  private postDropTrace(document: vscode.TextDocument, webview: vscode.Webview): void {
    const trace = this.dropTimer.posted(document.uri.fsPath);
    if (trace !== undefined && !this.disposedWebviews.has(webview)) this.post(webview, { type: 'dropTrace', payload: { trace } });
  }

  /**
   * A drag started in the Table Library (its drag controller): remember its
   * tables for a drop that brings no table file ({@link PENDING_LIBRARY_DRAG_MS}),
   * and tell every loaded canvas on the logical stage, which shows how to drop
   * them (an editable diagram only; the webview decides).
   */
  noteLibraryDrag(
    tables: readonly string[],
    /** Each dragged table's file (absolute), index for index with `tables`: a drop adds them by file where a name cannot say which table. */
    files?: readonly string[],
  ): void {
    if (tables.length === 0) return;
    this.dropTimer.dragStarted(tables.length);
    const onScreen = new Set(Array.from(this.openPanels.keys()).filter((key) => this.panelOnScreen(key)));
    this.pendingLibraryDrag = {
      tables: [...tables],
      ...(files !== undefined && files.length === tables.length ? { files: [...files] } : {}),
      at: Date.now(),
      onScreen,
    };
    const message: LibraryDragStartedMessage = { type: 'libraryDragStarted', payload: { tables: [...tables] } };
    let told = 0;
    for (const [panelKey, panel] of Array.from(this.openPanels.entries())) {
      if (!panel.loaded || panel.activeStage !== 'logical' || this.disposedWebviews.has(panel.webview) || this.forgetIfGone(panelKey)) continue;
      this.post(panel.webview, message);
      told++;
    }
    log.info(`[SemanticEditorProvider] Table Library drag started: ${plural(tables.length, 'table')}, ${plural(told, 'canvas', 'canvases')} told`);
  }

  /**
   * A Table Library drag that started in the glass sidebar was let go outside
   * the sidebar, at `at` (the page's `dragend`, a few
   * milliseconds after the button came up). Tell each loaded logical canvas
   * that was on screen when the drag started and still is
   * (`libraryDragReleased`, with the last frame its editor group reported):
   * the one that finds the point on its diagram posts its `afterDrag` drop at
   * once, rather than at the pointer's next move. Nothing is added here; the
   * drop still goes through {@link handleDropTables} and uses the drag up
   * once ({@link afterDragLands}, {@link takeLibraryDrag}).
   */
  libraryDragReleased(at: LibraryDragRelease): void {
    const pending = this.pendingLibraryDrag;
    if (!pending || validateDragReleasePayload(at) !== null) return;
    const now = Date.now();
    if (now < pending.at || now - pending.at > PENDING_LIBRARY_DRAG_MS) return;
    let told = 0;
    for (const [panelKey, panel] of Array.from(this.openPanels.entries())) {
      if (!panel.loaded || panel.activeStage !== 'logical' || this.disposedWebviews.has(panel.webview)) continue;
      if (pending.onScreen?.has(panelKey) !== true || !this.panelOnScreen(panelKey)) continue;
      const column = panel.panel?.viewColumn;
      const frame = column !== undefined ? this.canvasFrames.get(column) : undefined;
      const message: LibraryDragReleasedMessage = { type: 'libraryDragReleased', payload: { ...at, ...(frame ? { frame: { ...frame } } : {}) } };
      this.post(panel.webview, message);
      told++;
    }
    log.info(`[SemanticEditorProvider] Table Library drag let go outside the sidebar ${now - pending.at} ms after it started: ${plural(told, 'canvas', 'canvases')} told`);
  }

  /** The remembered Table Library drag's tables (and their files, when it knew them), if it is still fresh; forgotten either way. */
  private takeLibraryDrag(): { tables: string[]; files?: string[] } | undefined {
    const pending = this.pendingLibraryDrag;
    this.pendingLibraryDrag = undefined;
    // Used up (a drop somewhere, or a missed canvas drop): no canvas goes on saying "Drop to add".
    if (pending) {
      const ended: LibraryDragEndedMessage = { type: 'libraryDragEnded' };
      for (const [panelKey, panel] of Array.from(this.openPanels.entries())) {
        if (!panel.loaded || this.disposedWebviews.has(panel.webview) || this.forgetIfGone(panelKey)) continue;
        this.post(panel.webview, ended);
      }
    }
    return pending && Date.now() - pending.at <= PENDING_LIBRARY_DRAG_MS
      ? { tables: pending.tables, ...(pending.files ? { files: pending.files } : {}) }
      : undefined;
  }

  /**
   * The Table Library drag a drop on a diagram's row in the Diagrams view
   * ended (the extension's drop handler): used up there, so a later canvas
   * drop never adds it again, and its fallback when the drop names no table.
   */
  takeRememberedLibraryDrag(): { tables: string[]; files?: string[] } | undefined {
    return this.takeLibraryDrag();
  }

  /** The remembered Table Library drag, with when it started, if there is one; not used up (the missed-drop check). */
  peekRememberedLibraryDrag(): { tables: string[]; files?: string[]; at: number } | undefined {
    const pending = this.pendingLibraryDrag;
    return pending ? { tables: [...pending.tables], ...(pending.files ? { files: [...pending.files] } : {}), at: pending.at } : undefined;
  }

  /** A brief note on one canvas (`canvasNotice`): what an add of tables found already there. */
  private postCanvasNotice(webview: vscode.Webview, message: string): void {
    this.post(webview, { type: 'canvasNotice', payload: { message } } satisfies CanvasNoticeMessage);
  }

  /**
   * A drop on the canvas (`dropTables`): the Table Library drag of the last
   * minute when the drop says it is one (`fromLibrary`), else the table files
   * among the dropped URIs, else that remembered drag. Tables already on
   * the diagram are selected and named; the rest are added through the Add
   * Existing Tables edit with their positions at the drop point (one edit,
   * one undo step), and they are selected (`selectTables`): the view is left
   * as the user had it, no pan, no zoom, no detail panel.
   */
  private async handleDropTables(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    panelKey: string,
    given: DropTablesMessage['payload'],
  ): Promise<void> {
    let payload = given;
    const received = Date.now();
    const dragStartedAt = this.pendingLibraryDrag?.at;
    // One line per drop that adds or selects (counts and milliseconds only): a slow drop can be read from the log.
    const timing = (outcome: string): void => {
      const since = dragStartedAt !== undefined ? `${received - dragStartedAt} ms after the drag started, ` : '';
      log.info(`[SemanticEditorProvider] Table drop (${given.afterDrag === true ? 'afterDrag' : 'drop'}) received ${since}${outcome} in ${elapsedMs(received)} ms`);
    };
    if (given.afterDrag === true) {
      // No drop reached the canvas; the webview saw the drag end over it. Only
      // the drag still waiting, started while this canvas was on screen, and
      // only while it still is: anything else ended elsewhere (or a drop or a
      // missed-drop add already used it), and says nothing.
      if (!afterDragLands(this.pendingLibraryDrag, panelKey, this.panelOnScreen(panelKey), Date.now())) return;
      payload = { position: given.position, uris: [], fromLibrary: true };
    }
    this.dropTimer.dropSeen(given.afterDrag === true ? 'afterDrag' : 'canvas', document.uri.fsPath);
    try {
      const dropped = tablesOfDroppedUris(payload.uris, this.tableLibraryService.listTableFiles());
      // The drop uses the library drag up, whichever way its tables came.
      const drag = this.takeLibraryDrag();
      const draggedSafe = (drag?.tables ?? []).map((name) => validateTableNameSafety(name) === null);
      const dragged = (drag?.tables ?? []).filter((_name, i) => draggedSafe[i]);
      const fromDrag = payload.fromLibrary === true && dragged.length > 0;
      // Table files whose name alone cannot say which table (another schema folder has a table of
      // their name, or the diagram shows a namesake): added by their files. A Table Library drag's
      // own files, when it gave them; any other drop's dropped files. Names only where there are none.
      const draggedFiles = drag?.files?.filter((_file, i) => draggedSafe[i]);
      const byFile = fromDrag
        ? draggedFiles !== undefined ? this.tableFilesToAddByFile(document, draggedFiles.map((f) => this.workspaceRelative(f))) : undefined
        : this.tableFilesToAddByFile(document, tableFilesOfDroppedUris(payload.uris, this.tableLibraryService.listTableFiles()).map((f) => this.workspaceRelative(f.filePath)));
      if (byFile && byFile.rest.length === 0) {
        telemetry.feature('addModel');
        await this.queueEdit(panelKey, async () => {
          const added = await this.addTableFiles(document, webview, byFile.files, { dropAt: payload.position, alreadyAsNotice: true });
          // Selected where they landed: the view stays as the user had it (no pan, no zoom, no panel).
          if (added.length > 0) this.post(webview, { type: 'selectTables', payload: { modelNames: [...added] } } satisfies SelectTablesMessage);
          timing(`added ${added.length} of ${plural(byFile.files.length, 'table')}`);
        });
        return;
      }
      // A Table Library drag is what its controller collected: VS Code gives the
      // drop the files of the dragged table rows only, never a schema or layer
      // row's tables. Any other drop (an Explorer file) is its files, whatever
      // was dragged in the library before it.
      const names = payload.fromLibrary === true && dragged.length > 0 ? dragged : dropped.length > 0 ? dropped : dragged;
      if (names.length === 0) {
        void vscode.window.showInformationMessage(DROP_TABLES_NOTHING_MESSAGE);
        return;
      }
      const membersOf = (): Set<string> =>
        new Set((subjectAreaTableNames(document.getText(), document.uri.fsPath) ?? []).map(normaliseName));
      const members = membersOf();
      const fresh = names.filter((name) => !members.has(normaliseName(name)));
      if (fresh.length === 0) {
        this.post(webview, { type: 'selectTables', payload: { modelNames: [...names] } } satisfies SelectTablesMessage);
        this.postCanvasNotice(webview, alreadyOnDiagramMessage(names));
        timing(`selected ${plural(names.length, 'table')} already on the diagram`);
        return;
      }
      telemetry.feature('addModel');
      // Every name goes to the add, so its note names the ones already here.
      await this.queueEdit(panelKey, () => this.handleAddExistingModels(document, webview, names, { dropAt: payload.position }));
      // Selected only once it is on the diagram: a refused add has said why.
      const after = membersOf();
      const added = fresh.filter((name) => after.has(normaliseName(name)));
      if (added.length > 0) {
        // Selected where they landed: the view stays as the user had it (no pan, no zoom, no panel).
        this.post(webview, { type: 'selectTables', payload: { modelNames: added } } satisfies SelectTablesMessage);
      }
      timing(`added ${added.length} of ${plural(names.length, 'table')}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Dropping tables failed: ${message}`, err);
      recordHandlerFailure('model', err, 'dropTables');
      this.postHandlerFailure(webview, err, { label: 'Failed to add the dropped tables', title: 'Adding the dropped tables' });
    } finally {
      this.dropTimer.settle(document.uri.fsPath);
    }
  }

  /** Run a table action on a loaded canvas of `uri` now, or hold it for its `ready`. */
  private async runTableAction(uri: vscode.Uri, action: TableAction): Promise<string[] | undefined> {
    const open = Array.from(this.openPanels.entries()).find(([, p]) =>
      p.loaded && !this.disposedWebviews.has(p.webview) && samePath(p.document.uri.fsPath, uri.fsPath));
    if (!open) {
      this.pendingTableActions.set(uri.fsPath, { ...action, at: Date.now() });
      return undefined;
    }
    return this.applyTableAction(open[0], action);
  }

  /** Apply a table action to a loaded canvas; resolves to the tables it added (none for a reveal, a refusal or all there). */
  private async applyTableAction(panelKey: string, action: TableAction): Promise<string[]> {
    const panel = this.openPanels.get(panelKey);
    if (!panel) return [];
    if (panel.activeStage !== 'logical') {
      await this.handleSwitchStage(panelKey, panel.document, panel.webview, 'logical');
    }
    if (action.add && action.files && this.schemaScoped() && this.isDbmlDocument(panel.document)) {
      return this.applyTableFilesAction(panelKey, panel.document, panel.webview, action.add, action.files);
    }
    // A JSON diagram adds by name, which reads the library's first table of a shared name: any other is refused, never swapped.
    const refused = action.add && action.files && this.schemaScoped() ? this.sharedNameAddRefusal(action.add, action.files) : null;
    if (refused !== null) {
      this.post(panel.webview, { type: 'error', payload: { message: refused } });
      return [];
    }
    let reveal = action.reveal;
    let addedNames: string[] = [];
    if (action.add) {
      const add = action.add;
      const membersOf = (): Set<string> =>
        new Set((subjectAreaTableNames(panel.document.getText(), panel.document.uri.fsPath) ?? []).map(normaliseName));
      const before = membersOf();
      const fresh = add.filter((name) => !before.has(normaliseName(name)));
      if (fresh.length === 0) {
        // All there already: select the first and say so, on the canvas.
        this.postCanvasNotice(panel.webview, alreadyOnDiagramMessage(add));
      } else {
        // Every name goes to the add, so its note names the ones already here.
        await this.queueEdit(panelKey, () => this.handleAddExistingModels(panel.document, panel.webview, add));
        const after = membersOf();
        addedNames = fresh.filter((name) => after.has(normaliseName(name)));
        // A refused add has said why: nothing to select.
        if (addedNames.length === 0) return [];
        reveal = addedNames[0];
      }
    }
    this.post(panel.webview, {
      type: 'revealTable',
      payload: { modelName: reveal, ...(action.gentle && !action.add ? { gentle: true } : {}) },
    } satisfies RevealTableMessage);
    return addedNames;
  }

  /**
   * Add to Diagram… and a drop on a diagram's row, where the library tells
   * tables apart by identity and the DBML diagram's tables are its `use`
   * lines' files: each table is the file named (`files`), so a table whose
   * name another schema folder's table on the diagram has is still added
   * (both then named `<schema>.<name>`), and one whose own file is already
   * there is named instead. The add itself is Add Existing Tables' edit, by
   * those files (one edit, one undo step); the first table added is selected.
   */
  private async applyTableFilesAction(
    panelKey: string,
    document: vscode.TextDocument,
    webview: vscode.Webview,
    names: readonly string[],
    files: readonly string[],
  ): Promise<string[]> {
    const entries = files.map((f) => this.tableLibraryService.tableEntryAt(f));
    const shownAs = (i: number): string | undefined => {
      const id = entries[i]?.id;
      return id !== undefined ? this.parseSubjectAreaFile(document).members?.memberOf(id)?.ref : undefined;
    };
    const fresh = names.map((_n, i) => i).filter((i) => shownAs(i) === undefined);
    if (fresh.length === 0) {
      // All there already: select the first and say so, on the canvas.
      this.postCanvasNotice(webview, alreadyOnDiagramMessage(names.map((n, i) => shownAs(i) ?? n)));
      this.post(webview, { type: 'revealTable', payload: { modelName: shownAs(0) ?? names[0] } } satisfies RevealTableMessage);
      return [];
    }
    // Every table goes to the add, so its note names the ones already here.
    await this.queueEdit(panelKey, () => this.handleAddExistingModels(document, webview, names, {
      sourcePaths: files.map((f) => this.workspaceRelative(f)),
    }));
    // A refused add has said why: nothing to select.
    const addedAt = fresh.filter((i) => shownAs(i) !== undefined);
    if (addedAt.length > 0) this.post(webview, { type: 'revealTable', payload: { modelName: shownAs(addedAt[0]) ?? names[addedAt[0]] } } satisfies RevealTableMessage);
    return addedAt.map((i) => names[i]);
  }

  /** Run the table action held for the diagram at `fsPath`, if it is still fresh. */
  private flushPendingTableAction(fsPath: string, panelKey: string): void {
    for (const [key, pending] of Array.from(this.pendingTableActions.entries())) {
      if (!samePath(key, fsPath)) continue;
      this.pendingTableActions.delete(key);
      if (Date.now() - pending.at <= PENDING_REVEAL_MS) {
        const { at: _at, ...action } = pending;
        void this.applyTableAction(panelKey, action).catch((err: unknown) => {
          log.error(`[SemanticEditorProvider] Table action failed: ${err instanceof Error ? err.message : String(err)}`);
        }).finally(() => this.dropTimer.settle(fsPath));
      }
    }
  }

  /** Post the reveal held for the diagram at `fsPath`, if it is still fresh. */
  private flushPendingReveal(fsPath: string, webview: vscode.Webview): void {
    for (const [key, pending] of Array.from(this.pendingReveals.entries())) {
      if (!samePath(key, fsPath)) continue;
      this.pendingReveals.delete(key);
      if (Date.now() - pending.at <= PENDING_REVEAL_MS) {
        this.post(webview, { type: 'revealRelationship', payload: pending.target } satisfies RevealRelationshipMessage);
      }
    }
  }

  /** Drop everything kept for one canvas (on its dispose, or when it is found gone). */
  private forgetPanel(panelKey: string, webview: vscode.Webview): void {
    this.disposedWebviews.add(webview);
    // A prefetch for it stops waiting; what no other canvas waits for is not parsed.
    this.openPrefetches.get(webview)?.cancel();
    this.openPrefetches.delete(webview);
    const displaced = (this.displacedPanels.get(panelKey) ?? []).filter((e) => e.webview !== webview && !this.disposedWebviews.has(e.webview));
    // Only this panel's entry: another canvas of the same file may have replaced it.
    if (this.openPanels.get(panelKey)?.webview === webview) {
      this.openPanels.delete(panelKey);
      this.removals.delete(panelKey);
      // The canvas it replaced is still open: it is the file's canvas again, with what it holds (`unstoredPositions`).
      const back = displaced.pop();
      if (back) this.openPanels.set(panelKey, back);
    }
    if (displaced.length > 0) this.displacedPanels.set(panelKey, displaced);
    else this.displacedPanels.delete(panelKey);
    if (this.lastActivePanelKey === panelKey && !this.openPanels.has(panelKey)) this.lastActivePanelKey = undefined;
    this.editedTablePaths.delete(panelKey);
    this.deletedTablePaths.delete(panelKey);
    this.undoWhileHeld.delete(panelKey);
    clearTimeout(this.nativeUndoTimers.get(panelKey));
    this.nativeUndoTimers.delete(panelKey);
    this.lastLoadError.delete(panelKey);
  }

  /**
   * Redraw every open canvas of the diagram at `fsPath`. Nothing in the
   * extension calls it since positions moved into the diagram's `erd_layout`
   * (a change to the diagram reaches its canvas through its document); kept
   * for the callers outside it (the guard suite's held-refresh check).
   */
  async refreshSubjectAreaPanel(fsPath: string): Promise<void> {
    if (this.refreshHolds > 0) { this.droppedRefreshes++; return; }
    for (const [panelKey, { document, webview, activeStage }] of Array.from(this.openPanels.entries())) {
      if (this.disposedWebviews.has(webview) || !samePath(document.uri.fsPath, fsPath) || this.forgetIfGone(panelKey)) continue;
      try {
        if (activeStage === 'physical') {
          await this.handleSwitchStage(panelKey, document, webview, 'physical');
          await this.refreshComparison(panelKey, document, webview);
        } else {
          await this.sendSubjectAreaData(document, webview, panelKey);
        }
      } catch (err) {
        log.error(`[SemanticEditorProvider] Refresh failed for ${fsPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * The canvas Run dbt parse's **Open Physical view** would switch: the one
   * that asked (`origin`) while it is open, else the canvas last active;
   * only a live canvas on the Logical stage, and never in a logical-only
   * window.
   */
  physicalSwitchTarget(origin?: vscode.Uri): vscode.Uri | undefined {
    if (this.logicalOnly) return undefined;
    const originKey = origin?.toString();
    const key = originKey && this.openPanels.has(originKey) ? originKey : this.lastActivePanelKey;
    const panel = key ? this.openPanels.get(key) : undefined;
    if (!panel || this.disposedWebviews.has(panel.webview) || panel.activeStage !== 'logical') return undefined;
    return panel.document.uri;
  }

  /** The canvas that asked is open on the Physical stage. */
  originIsPhysical(origin?: vscode.Uri): boolean {
    if (!origin) return false;
    const panel = this.openPanels.get(origin.toString());
    return !!panel && !this.disposedWebviews.has(panel.webview) && panel.activeStage === 'physical';
  }

  /**
   * Bring the open canvas for `uri` to the front (its own editor group, with
   * focus): Run dbt parse's **Open Physical view** can target a canvas in a
   * background tab. False when no live canvas is open for it.
   */
  revealCanvas(uri: vscode.Uri): boolean {
    const entry = this.openPanels.get(uri.toString());
    if (!entry?.panel || this.disposedWebviews.has(entry.webview)) return false;
    entry.panel.reveal(undefined, false);
    return true;
  }

  /**
   * Switch the stage of an open editor panel identified by its document URI.
   * Called by extension.ts when opening a domain from the tree in physical stage.
   * Uses a small delay to allow the webview to initialise first.
   */
  switchStageForUri(uri: vscode.Uri, stage: Stage): void {
    const panelKey = uri.toString();

    // The panel may not be registered yet if the editor is still initialising.
    // Retry a few times with a short delay.
    let attempts = 0;
    const trySwitch = () => {
      const panel = this.openPanels.get(panelKey);
      if (panel) {
        void this.handleSwitchStage(panelKey, panel.document, panel.webview, stage);
        return;
      }
      attempts++;
      if (attempts < 10) {
        setTimeout(trySwitch, 100);
      } else {
        log.error(`[SemanticEditorProvider] switchStageForUri: panel not found for ${panelKey} after ${attempts} attempts`);
      }
    };
    trySwitch();
  }

  // -------------------------------------------------------------------------
  // Mutation handlers
  // -------------------------------------------------------------------------

  private async handleAddModel(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: AddModelMessage['payload'],
    stage: 'logical',
  ): Promise<void> {
    try {
      const { schemaFolder, ...given } = payload;
      let model: DesignTable = given;
      // Validate the payload before anything touches disk: the model name
      // becomes a file name under logical-models/, and column names are used
      // as keys by every later edit/remove path.
      const nameError = validateTableName(model.name);
      if (nameError) {
        webview.postMessage({ type: 'error', payload: { message: `Failed to add table: ${nameError}` } });
        return;
      }
      const columnsError = validateColumnDefs(model.columns ?? []);
      if (columnsError) {
        webview.postMessage({ type: 'error', payload: { message: `Failed to add table: ${columnsError}` } });
        return;
      }
      if (model.modelRole != null && !isValidTableRole(model.modelRole)) {
        webview.postMessage({ type: 'error', payload: { message: `Failed to add table: unknown role "${String(model.modelRole)}".` } });
        return;
      }
      const schemaError = validateSchemaFolderPayload(schemaFolder);
      if (schemaError) {
        webview.postMessage({ type: 'error', payload: { message: `Failed to add table: ${schemaError}` } });
        return;
      }
      model = { ...model, name: model.name.trim() };

      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);
      const section = this.getStageSection(parsed, stage);

      // V5: create central model file + add name reference to domain
      if (this.isSubjectAreaV5(parsed)) {
        const modelNames = (section.models ?? []) as string[];
        // A new table's name follows the authoring rule (a letter or a digit first).
        // The model library is shared across domains — never overwrite a
        // logical-models/{name}.yml that another domain may depend on. Case is
        // ignored: `DimDate` next to `dimdate.yml` is one file on macOS/Windows.
        // A new DBML table is refused only by a table of its schema folder (any
        // layer) or a YAML table of its name: another schema folder's is another table.
        // A JSON diagram names tables by name alone and reads the library's first of a
        // name (owner decision F), so there a name any table has is refused, as before.
        const home = this.schemaScoped() && this.isDbmlDocument(document) ? this.newDbmlTableSchema(document, schemaFolder) : undefined;
        // Each member by its own name: a diagram showing two tables of one name calls them `<schema>.<name>`.
        // On a DBML diagram a member of the name in another schema folder is another table: the new one
        // joins it as the second of a pair (as Add Existing adds the second twin).
        const members = this.schemaScoped() && this.isDbmlDocument(document) ? this.parseSubjectAreaFile(document).members : undefined;
        const rows = members?.rows;
        const inDomain = rows
          ? rows.find((r) => sameName(r.name, model.name) && (home === undefined || r.id === undefined || sameName(r.id.schema, home)))?.ref
          : modelNames.find((n) => sameName(n, model.name));
        if (inDomain !== undefined) {
          webview.postMessage({ type: 'error', payload: { message: `Table "${inDomain}" already exists in this diagram.` } });
          return;
        }
        const taking = home !== undefined ? this.tableLibraryService.tableTakingName(model.name, home) : undefined;
        if (taking?.storage === 'dbml') {
          webview.postMessage({
            type: 'error',
            payload: {
              message: `The schema ${taking.folder} already has a table called "${taking.name}" (${this.tableLibraryService.libraryRelativePath(taking.filePath)}). ` +
                `Use "${ADD_EXISTING_TABLES_LABEL}" to add it to this diagram, or choose another name.`,
            },
          });
          return;
        }
        const inLibrary = home === undefined ? this.tableLibraryService.findTableNameIgnoringCase(model.name) : taking?.name ?? null;
        if (inLibrary !== null) {
          webview.postMessage({
            type: 'error',
            payload: {
              message: `Table "${inLibrary}" already exists in the Table Library (${this.libraryRelativePath(inLibrary)}). ` +
                `Use "${ADD_EXISTING_TABLES_LABEL}" to add it to this diagram, or, for a separate table also called ` +
                `${model.name}, name it ${sameTableName(model.name, document.uri.fsPath)} and set its warehouse name to ${model.name}.`,
            },
          });
          return;
        }

        // Central model file — written via the same WorkspaceEdit as the domain
        // change so creating the model is a single, atomic, undoable step.
        // A DBML table's schema folder is the one the dialog named (`configuredSchema`:
        // transient, never written; a YAML table drops it), else the diagram's layer.
        const semanticModel: DbmlDraftTable = {
          name: model.name,
          schema: model.schema,
          description: model.description,
          columns: model.columns,
          ...(model.modelRole ? { modelRole: model.modelRole } : {}),
          ...(schemaFolder !== undefined ? { configuredSchema: schemaFolder } : {}),
        };

        // The diagram's name for the new table: its name, or `<schema>.<name>` beside a member of its
        // name, which is then named by its schema too (in the same edit).
        const pair = members && home !== undefined && rows!.some((r) => sameName(r.name, model.name))
          ? members.adding([{ schema: home, name: model.name }])
          : undefined;
        const ref = pair?.refs[0] ?? model.name;

        // Add name reference + position to domain file
        const success = await this.applySubjectAreaEdit(
          document,
          (sec, p) => {
            if (pair) renameMemberRefs(p, pair.renames);
            const names = (sec.models ?? []) as string[];
            names.push(ref);
            sec.models = names;

            const vc = (p.viewConfig ?? {}) as Record<string, unknown>;
            const positions = (vc.positions ?? {}) as Record<string, NodePosition>;
            const relationships = (sec.relationships ?? []) as Relationship[];
            const computed = computeNewTablePositions({
              newModels: [ref],
              relationships,
              existingPositions: positions,
            });
            if (computed[ref]) {
              vc.positions = { ...positions, ...computed };
              p.viewConfig = vc;
            }
          },
          // A new table (D-4): never an edit of a table of its name in another schema folder.
          {
            refreshWebview: true,
            webview,
            stage,
            modelFiles: { save: [{ model: semanticModel, create: true }] },
            ...(pair && pair.renames.size > 0 ? { renamedMembers: pair.renames } : {}),
          },
        );

        if (success) {
          this.selectorsService.scheduleRegenerate();
          // The canvas selects a new table by the name it gave it; one named by its schema is selected under that.
          if (ref !== model.name) this.post(webview, { type: 'revealTable', payload: { modelName: ref } });
        } else {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to add the table to this diagram.' } });
        }
        return;
      }

      // V4: legacy inline path
      await this.applySubjectAreaEdit(
        document,
        (sec, p) => {
          const models = (sec.models ?? []) as Array<Record<string, unknown>>;

          if (models.some((m) => typeof m.name === 'string' && sameName(m.name, model.name))) {
            webview.postMessage({
              type: 'error',
              payload: { message: `Table "${model.name}" already exists in this diagram.` },
            });
            throw new EditAborted();
          }

          models.push({
            name: model.name,
            schema: model.schema,
            description: model.description,
            columns: model.columns,
            ...(model.modelRole ? { modelRole: model.modelRole } : {}),
          });

          sec.models = models;

          // Compute position for the new model
          const viewConfig = (p.viewConfig ?? {}) as Record<string, unknown>;
          const existingPositions = (viewConfig.positions ?? {}) as Record<string, NodePosition>;
          const relationships = (sec.relationships ?? []) as Relationship[];
          const computed = computeNewTablePositions({
            newModels: [model.name],
            relationships,
            existingPositions,
          });
          if (computed[model.name]) {
            viewConfig.positions = { ...existingPositions, ...computed };
            p.viewConfig = viewConfig;
          }
        },
        {
          webview,
          stage,
          errorLabel: 'Failed to add the table to this diagram.',
          onSuccess: () => this.selectorsService.scheduleRegenerate(),
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Add model failed: ${message}`, err);
      recordHandlerFailure('model', err, 'addModel');
      this.postHandlerFailure(webview, err, { label: 'Failed to add table', title: 'Adding the table' });
    }
  }

  private validateColumnDef(column: Pick<ColumnDef, 'name' | 'dataType'>): string | null {
    return validateColumnDefPayload(column);
  }

  private async handleAddColumn(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelName: string; column: ColumnDef },
    stage: 'logical',
  ): Promise<void> {
    try {
      const validationError = this.validateColumnDef(payload.column);
      if (validationError) {
        webview.postMessage({ type: 'error', payload: { message: validationError } });
        return;
      }

      // V5: write to central model file
      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);
      if (this.isSubjectAreaV5(parsed)) {
        const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
          const columns = model.columns ?? [];
          if (columns.some((c) => sameName(c.name, payload.column.name))) {
            throw new EditRefused(`Column "${payload.column.name}" already exists.`);
          }
          columns.push({
            name: payload.column.name,
            dataType: payload.column.dataType,
            description: payload.column.description,
            ...(payload.column.isPrimaryKey ? { isPrimaryKey: true } : {}),
            ...(payload.column.isForeignKey ? { isForeignKey: true } : {}),
            ...(payload.column.isNaturalKey ? { isNaturalKey: true } : {}),
          });
          model.columns = columns;
        });
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to add column.' } });
        }
        return;
      }

      // V4: legacy inline path
      await this.applySubjectAreaEdit(
        document,
        (section) => {
          const models = (section.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.modelName);
          if (!model) {
            webview.postMessage({ type: 'error', payload: { message: `Table "${payload.modelName}" not found.` } });
            throw new EditAborted();
          }

          const columns = (model.columns ?? []) as Array<Record<string, unknown>>;
          if (columns.some((c) => typeof c.name === 'string' && sameName(c.name, payload.column.name))) {
            webview.postMessage({ type: 'error', payload: { message: `Column "${payload.column.name}" already exists.` } });
            throw new EditAborted();
          }

          columns.push({
            name: payload.column.name,
            dataType: payload.column.dataType,
            description: payload.column.description,
            ...(payload.column.isPrimaryKey ? { isPrimaryKey: true } : {}),
            ...(payload.column.isForeignKey ? { isForeignKey: true } : {}),
            ...(payload.column.isNaturalKey ? { isNaturalKey: true } : {}),
          });
          model.columns = columns;
        },
        { webview, stage, errorLabel: 'Failed to add column.' },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Add column failed: ${message}`, err);
      recordHandlerFailure('column', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to add column', title: 'Adding the column' });
    }
  }

  private async handleUpdateColumn(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelName: string; oldColumnName: string; column: UpdateColumnPayloadColumn },
    stage: 'logical',
  ): Promise<void> {
    try {
      const validationError = this.validateColumnDef(payload.column);
      if (validationError) {
        webview.postMessage({ type: 'error', payload: { message: validationError } });
        return;
      }

      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);

      // V5: write column update to central model file, cascade rename to domain
      if (this.isSubjectAreaV5(parsed)) {
        const columnRenamed = payload.oldColumnName !== payload.column.name;
        const domainMutator = columnRenamed ? (section: Record<string, unknown>) => {
          renameColumnInSubjectAreaRelationships(
            (section.relationships ?? []) as Array<Record<string, unknown>>,
            payload.modelName, payload.oldColumnName, payload.column.name,
          );
        } : undefined;

        // The relationships of the library name the table as the library does (its library reference).
        const table = this.canvasTable(document, payload.modelName);
        const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
          const columns = model.columns ?? [];
          const columnIndex = columns.findIndex((c) => c.name === payload.oldColumnName);
          if (columnIndex === -1) throw new EditRefused(`Column "${payload.oldColumnName}" not found.`);
          if (columnRenamed && columns.some((c, i) => i !== columnIndex && sameName(c.name, payload.column.name))) {
            throw new EditRefused(`Column "${payload.column.name}" already exists.`);
          }
          const existing = columns[columnIndex];
          // Omitted (undefined) keeps the existing value; explicit null clears it.
          const newScd = payload.column.scdType === undefined ? existing.scdType : payload.column.scdType;
          const newAdditive = payload.column.additiveType === undefined ? existing.additiveType : payload.column.additiveType;
          columns[columnIndex] = {
            name: payload.column.name,
            dataType: payload.column.dataType,
            description: payload.column.description,
            ...(payload.column.isPrimaryKey ?? existing.isPrimaryKey ? { isPrimaryKey: true } : {}),
            ...(payload.column.isForeignKey ?? existing.isForeignKey ? { isForeignKey: true } : {}),
            ...(payload.column.isNaturalKey ?? existing.isNaturalKey ? { isNaturalKey: true } : {}),
            ...(newScd != null ? { scdType: newScd } : {}),
            ...(newAdditive ? { additiveType: newAdditive } : {}),
            // Metadata is edited by `updateMeta` only; a column edit carries it across.
            ...(existing.meta ? { meta: existing.meta } : {}),
          } as ColumnDef;
          if (columnRenamed) {
            this.asLibraryNamed(model, table, (named) => renameColumnInRelationships([named], table.library, payload.oldColumnName, payload.column.name));
          }
        }, domainMutator, columnRenamed
          // Library relationships in other models that point at the renamed column (#126).
          ? this.otherLibrarySaves(table, (others) => renameColumnInRelationships(others, table.library, payload.oldColumnName, payload.column.name))
          : [],
        // And the copies other diagrams keep of their own (#133 L5), under what each calls the table.
        columnRenamed ? (other, storage, members) => {
          const name = this.nameOnOtherDiagram(table, storage, members);
          return name !== undefined && renameColumnInSubjectAreaRelationships(stageRelationships(other), name, payload.oldColumnName, payload.column.name);
        } : undefined);
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to update column.' } });
        }
        return;
      }

      // V4: legacy inline path
      await this.applySubjectAreaEdit(
        document,
        (section) => {
          const models = (section.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.modelName);
          if (!model) {
            webview.postMessage({ type: 'error', payload: { message: `Table "${payload.modelName}" not found.` } });
            throw new EditAborted();
          }

          const columns = (model.columns ?? []) as Array<Record<string, unknown>>;
          const columnIndex = columns.findIndex((c) => c.name === payload.oldColumnName);
          if (columnIndex === -1) {
            webview.postMessage({ type: 'error', payload: { message: `Column "${payload.oldColumnName}" not found.` } });
            throw new EditAborted();
          }

          if (payload.oldColumnName !== payload.column.name) {
            if (columns.some((c, i) => i !== columnIndex && typeof c.name === 'string' && sameName(c.name, payload.column.name))) {
              webview.postMessage({ type: 'error', payload: { message: `Column "${payload.column.name}" already exists.` } });
              throw new EditAborted();
            }
          }

          const existingPK = columns[columnIndex].isPrimaryKey;
          const existingFK = columns[columnIndex].isForeignKey;
          const existingNK = columns[columnIndex].isNaturalKey;
          const newPK = payload.column.isPrimaryKey ?? existingPK;
          const newFK = payload.column.isForeignKey ?? existingFK;
          const newNK = payload.column.isNaturalKey ?? existingNK;
          // Omitted (undefined) keeps the existing value; explicit null clears it.
          const existingScd = columns[columnIndex].scdType as ColumnDef['scdType'];
          const existingAdditive = columns[columnIndex].additiveType as ColumnDef['additiveType'];
          const newScd = payload.column.scdType === undefined ? existingScd : payload.column.scdType;
          const newAdditive = payload.column.additiveType === undefined ? existingAdditive : payload.column.additiveType;
          columns[columnIndex] = {
            name: payload.column.name,
            dataType: payload.column.dataType,
            description: payload.column.description,
            ...(newPK ? { isPrimaryKey: true } : {}),
            ...(newFK ? { isForeignKey: true } : {}),
            ...(newNK ? { isNaturalKey: true } : {}),
            ...(newScd != null ? { scdType: newScd } : {}),
            ...(newAdditive ? { additiveType: newAdditive } : {}),
          };

          // Cascade column rename into relationships (matched without case)
          if (payload.oldColumnName !== payload.column.name) {
            renameColumnInSubjectAreaRelationships(
              (section.relationships ?? []) as Array<Record<string, unknown>>,
              payload.modelName, payload.oldColumnName, payload.column.name,
            );
          }
        },
        { webview, stage, errorLabel: 'Failed to update column.' },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update column failed: ${message}`, err);
      recordHandlerFailure('column', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update column', title: 'Updating the column' });
    }
  }

  /** Remove one or several columns of a table, with their relationships, in one edit (one undo step). */
  private async handleRemoveColumns(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: RemoveColumnsMessage['payload'],
    stage: 'logical',
  ): Promise<void> {
    const { modelName, columnNames } = payload;
    const what = columnNames.length === 1 ? 'column' : 'columns';
    try {
      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);

      // V5: write to central model file, cascade orphaned relationships in the domain.
      // No-op silently if the column or model is already gone (e.g. spam-clicked delete).
      if (this.isSubjectAreaV5(parsed)) {
        // The whole library, as read before the edit: where a composite the column is part of is found
        // (named as the library's relationships name each table).
        const table = this.canvasTable(document, payload.modelName);
        const library = this.libraryTables().models;
        const ok = await this.applyTableEdit(
          document,
          webview,
          payload.modelName,
          (model) => {
            const columns = model.columns ?? [];
            for (const columnName of columnNames) {
              const idx = columns.findIndex((c) => c.name === columnName);
              if (idx === -1) continue;
              columns.splice(idx, 1);
              this.asLibraryNamed(model, table, (named) => removeColumnRelationships([named], table.library, columnName, library));
            }
          },
          (sec) => {
            // A composite key loses all its members with one column (#133 L2), the library's included.
            // The library's tables are named by their library references: the diagram's own lines are
            // matched to them under those (and kept or dropped as they are).
            const held = (sec.relationships ?? []) as Array<Record<string, unknown>>;
            const refs = this.diagramLibraryRefs(document);
            const without = (rels: Array<Record<string, unknown>>, name: string): Array<Record<string, unknown>> =>
              columnNames.reduce((left, columnName) => removeColumnFromSubjectAreaRelationships(left, name, columnName, library), rels);
            if (!refs) {
              sec.relationships = without(held, modelName);
              return;
            }
            const named = held.map((r) => (typeof r.fromModel === 'string' && typeof r.toModel === 'string'
              ? { ...r, fromModel: refs.toLibrary(r.fromModel), toModel: refs.toLibrary(r.toModel) }
              : r));
            const kept = new Set(without(named, table.library));
            sec.relationships = held.filter((_r, i) => kept.has(named[i]));
          },
          // Library relationships in other models that point at the removed column (#126).
          this.otherLibrarySaves(table, (others) => [...new Set(columnNames.flatMap((columnName) => removeColumnRelationships(others, table.library, columnName, library)))]),
        );
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: `Failed to remove ${what}.` } });
        }
        return;
      }

      // V4: legacy inline path. Silent no-op if the model or column is already gone.
      await this.applySubjectAreaEdit(
        document,
        (section) => {
          const models = (section.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.modelName);
          if (!model) throw new EditAborted();

          const columns = (model.columns ?? []) as Array<Record<string, unknown>>;
          const present = columnNames.filter((name) => columns.some((c) => c.name === name));
          if (present.length === 0) throw new EditAborted();

          model.columns = columns.filter((c) => !present.includes(c.name as string));

          section.relationships = present.reduce(
            (left, columnName) => removeColumnFromSubjectAreaRelationships(left, modelName, columnName),
            (section.relationships ?? []) as Array<Record<string, unknown>>);
        },
        { webview, stage, errorLabel: `Failed to remove ${what}.` },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Remove column failed: ${message}`, err);
      recordHandlerFailure('column', err);
      this.postHandlerFailure(webview, err, { label: `Failed to remove ${what}`, title: `Removing the ${what}` });
    }
  }

  /** Set the data type or one key type of several columns of a table in one edit (one undo step). */
  private async handleUpdateColumns(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: UpdateColumnsMessage['payload'],
    stage: 'logical',
  ): Promise<void> {
    const keyField = payload.key && ({ PK: 'isPrimaryKey', FK: 'isForeignKey', NK: 'isNaturalKey' } as const)[payload.key.keyType];
    const change = (columns: Array<Record<string, unknown>>): void => {
      for (const columnName of payload.columnNames) {
        const column = columns.find((c) => c.name === columnName);
        if (!column) throw new EditRefused(`Column "${columnName}" not found.`);
        if (payload.dataType !== undefined) column.dataType = payload.dataType;
        if (keyField && payload.key!.value) column[keyField] = true;
        else if (keyField) delete column[keyField];
      }
    };
    try {
      if (this.isSubjectAreaV5(this.parseSubjectAreaDocument(document, document.getText()))) {
        const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
          change((model.columns ?? []) as unknown as Array<Record<string, unknown>>);
        });
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to update columns.' } });
        }
        return;
      }

      // V4: legacy inline path
      await this.applySubjectAreaEdit(
        document,
        (section) => {
          const model = ((section.models ?? []) as Array<Record<string, unknown>>).find((m) => m.name === payload.modelName);
          if (!model) throw new EditRefused(`Table "${payload.modelName}" not found.`);
          change((model.columns ?? []) as Array<Record<string, unknown>>);
        },
        { webview, stage, errorLabel: 'Failed to update columns.' },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update columns failed: ${message}`, err);
      recordHandlerFailure('column', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update columns', title: 'Updating the columns' });
    }
  }

  private async handleToggleColumnKey(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelName: string; columnName: string; keyType: 'PK' | 'FK' | 'NK'; value: boolean },
    stage: 'logical',
  ): Promise<void> {
    try {
      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);

      // V5: write to central model file
      if (this.isSubjectAreaV5(parsed)) {
        const fieldMap: Record<string, keyof ColumnDef> = { PK: 'isPrimaryKey', FK: 'isForeignKey', NK: 'isNaturalKey' };
        const fieldName = fieldMap[payload.keyType];
        if (!fieldName) throw new Error(`Unknown key type "${String(payload.keyType)}".`);
        const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
          const columns = model.columns ?? [];
          const column = columns.find((c) => c.name === payload.columnName);
          if (!column) throw new EditRefused(`Column "${payload.columnName}" not found.`);
          if (payload.value) {
            (column as unknown as Record<string, unknown>)[fieldName] = true;
          } else {
            delete (column as unknown as Record<string, unknown>)[fieldName];
          }
        });
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to toggle key type.' } });
        }
        return;
      }

      // V4: legacy inline path
      await this.applySubjectAreaEdit(
        document,
        (section) => {
          const models = (section.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.modelName);
          if (!model) {
            webview.postMessage({ type: 'error', payload: { message: `Table "${payload.modelName}" not found.` } });
            throw new EditAborted();
          }

          const fieldMap: Record<string, string> = { PK: 'isPrimaryKey', FK: 'isForeignKey', NK: 'isNaturalKey' };
          const fieldName = fieldMap[payload.keyType];
          if (!fieldName) {
            webview.postMessage({ type: 'error', payload: { message: `Unknown key type "${String(payload.keyType)}".` } });
            throw new EditAborted();
          }
          const columns = (model.columns ?? []) as Array<Record<string, unknown>>;
          const column = columns.find((c) => c.name === payload.columnName);

          if (!column) {
            webview.postMessage({ type: 'error', payload: { message: `Column "${payload.columnName}" not found.` } });
            throw new EditAborted();
          }

          if (payload.value) {
            column[fieldName] = true;
          } else {
            delete column[fieldName];
          }
        },
        { webview, stage, errorLabel: 'Failed to toggle key type.' },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Toggle key failed: ${message}`, err);
      recordHandlerFailure('key', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to toggle key type', title: 'Changing the key' });
    }
  }

  private async handleReorderColumns(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelName: string; orderedNames: string[] },
    stage: 'logical',
  ): Promise<void> {
    try {
      // V5: write to central model file
      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);
      if (this.isSubjectAreaV5(parsed)) {
        const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
          const columns = model.columns ?? [];
          if (payload.orderedNames.length !== columns.length) {
            throw new Error(`Column count mismatch: expected ${columns.length}, got ${payload.orderedNames.length}.`);
          }
          const columnMap = new Map(columns.map((c) => [c.name, c]));
          model.columns = payload.orderedNames.map((name) => {
            const col = columnMap.get(name);
            if (!col) throw new EditRefused(`Column "${name}" not found in table "${payload.modelName}".`);
            return col;
          });
        });
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to reorder columns.' } });
        }
        return;
      }

      // V4: legacy inline path
      const success = await this.applySubjectAreaEdit(
        document,
        (section) => {
          const models = (section.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.modelName);
          if (!model) {
            throw new EditRefused(`Table "${payload.modelName}" not found.`);
          }

          const columns = (model.columns ?? []) as Array<Record<string, unknown>>;

          if (payload.orderedNames.length !== columns.length) {
            throw new Error(`Column count mismatch: expected ${columns.length}, got ${payload.orderedNames.length}.`);
          }

          const columnMap = new Map<string, Record<string, unknown>>();
          for (const col of columns) {
            columnMap.set(col.name as string, col);
          }

          const reordered: Array<Record<string, unknown>> = [];
          for (const name of payload.orderedNames) {
            const col = columnMap.get(name);
            if (!col) {
              throw new EditRefused(`Column "${name}" not found in table "${payload.modelName}".`);
            }
            reordered.push(col);
          }

          model.columns = reordered;
        },
        { refreshWebview: true, webview, stage },
      );

      if (!success) {
        webview.postMessage({ type: 'error', payload: { message: 'Failed to reorder columns.' } });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Reorder columns failed: ${message}`, err);
      recordHandlerFailure('column', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to reorder columns', title: 'Reordering the columns' });
    }
  }

  private async handleAddRelationship(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: AddRelationshipMessage['payload'],
    stage: 'logical',
  ): Promise<void> {
    try {
      const { markKey, extraPairs, relationshipsFile, ...rest } = payload;
      const drawn: Relationship = {
        fromModel: rest.fromModel, fromColumn: rest.fromColumn, toModel: rest.toModel, toColumn: rest.toColumn,
        cardinality: rest.cardinality, ...(rest.role !== undefined ? { role: rest.role } : {}),
      };
      // What the library calls the two tables (the planner's names, which the dialog's pick is checked against).
      const stored = this.libraryRelationship(document, drawn);
      // The dialog's "Stored in" pick (DBML): checked now, against the files as they are.
      let newRefFile: NewRefFileChoice | undefined;
      if (relationshipsFile !== undefined) {
        const chosen = this.chosenRelationshipsFile(stored, relationshipsFile);
        if ('error' in chosen) {
          webview.postMessage({ type: 'error', payload: { message: `Failed to add relationship: ${chosen.error}` } });
          return;
        }
        const pairs = [{ fromColumn: drawn.fromColumn, toColumn: drawn.toColumn }, ...(extraPairs ?? [])];
        newRefFile = {
          file: chosen.path,
          links: pairs.map((p) => linkKey({ fromModel: stored.fromModel, fromColumn: p.fromColumn, toModel: stored.toModel, toColumn: p.toColumn })),
        };
      }
      const written = await this.commitRelationshipWrite(
        document, webview,
        { kind: 'add', drawn, ...(markKey ? { markKey } : {}), ...(extraPairs?.length ? { extraPairs } : {}) },
        stage, 'Failed to add relationship.', undefined, newRefFile,
      );
      if (written?.home === 'library') this.sayWhereRelationshipLanded(stored);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Add relationship failed: ${message}`, err);
      this.recordRelationshipFailure(err);
      this.postHandlerFailure(webview, err, { label: 'Failed to add relationship', title: 'Adding the relationship' });
    }
  }

  /**
   * The relationships file `relPath` (relative to the semantic dir) the New
   * Relationship dialog picked for `drawn`, when it may hold it: the project
   * stores DBML, the table holding the foreign key is a DBML table, and the
   * file is an existing, readable relationships file inside the semantic dir
   * (`TableLibraryService.chosenRelationshipsFile`). Its listed spelling, or
   * why not.
   */
  private chosenRelationshipsFile(drawn: Relationship, relPath: string): { path: string } | { error: string } {
    if (this.tableLibraryService.projectStorage() === 'yaml') {
      return { error: 'this project keeps its relationships in its YAML table files, so there is no relationships file to choose.' };
    }
    const fk = foreignKeyEnd(drawn).model;
    if (this.tableLibraryService.tableStorage(fk) === 'yaml') {
      return { error: `${fk} is a YAML table: its relationships are kept in its own file, not a relationships file.` };
    }
    return this.tableLibraryService.chosenRelationshipsFile(relPath, (filePath) => projectRelative(this.workspaceRoot, filePath));
  }

  /**
   * After a new relationship is saved in a relationships file (DBML), say
   * which file and line in the status bar for a few seconds
   * (`TableLibraryService.relationshipLocation`, read after the write). A
   * relationship kept in its table's own YAML file has no such line: nothing is said.
   */
  private sayWhereRelationshipLanded(rel: Pick<Relationship, 'fromModel' | 'fromColumn' | 'toModel' | 'toColumn'>): void {
    try {
      const at = this.tableLibraryService.relationshipLocation(rel);
      if (!at) return;
      vscode.window.setStatusBarMessage(relationshipSavedMessage(projectRelative(this.workspaceRoot, at.filePath), at.line), RELATIONSHIP_SAVED_STATUS_MS);
    } catch (err) {
      log.warn(`[SemanticEditorProvider] where the relationship was saved: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Write one relationship edit (#133), or several as one (#163's Turn
   * Round, folded by `planRelationshipWrites`): `planRelationshipWrite` decides it
   * from this domain file's relationships and the model library, inside one
   * `applySubjectAreaEdit` — the domain file and every model file it changes are
   * one WorkspaceEdit and one undo step. In a project that keeps
   * relationships in the model library (#126, v5 only) the link is stored
   * once in its many side's file and any copy in this domain file is folded
   * in; otherwise it stays in the domain file. Throws with a plain message.
   * Returns the model files changed, or null when nothing was written.
   */
  private async commitRelationshipWrite(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    op: RelationshipWriteOp | readonly RelationshipWriteOp[],
    stage: 'logical',
    errorLabel: string,
    /** Called as soon as VS Code applies the edit, before it saves (Turn Round's "was it made?"). */
    onApplied?: () => void,
    /** DBML: the relationships file the New Relationship dialog picked for the relationship being added (placement only). */
    newRefFile?: NewRefFileChoice,
  ): Promise<{ home: 'library' | 'domain'; changed: SemanticTable[] } | null> {
    // Every library table is read below: the ones not read yet are read first, without holding the host
    // (#397). First, so everything the plan uses is read after it.
    if (this.isSubjectAreaV5(this.parseSubjectAreaDocument(document))) await this.warmLibraryForPlan('a relationship edit');
    // Several ops (Turn round all, #163) are folded into one plan, so they are one edit and one undo step.
    // Told apart by identity, the planner sees every table under its library reference, and the
    // diagram's names for its members are turned into those on the way in and back on the way out.
    const refs = this.diagramLibraryRefs(document);
    const ops: readonly RelationshipWriteOp[] = (Array.isArray(op) ? op : [op as RelationshipWriteOp])
      .map((o) => (refs ? relationshipOpRenamed(o, refs.toLibrary) : o));
    // A JSON diagram's ends are bare names: one two schema folders share cannot say which table (owner decision F).
    if (!refs && this.schemaScoped() && !this.isDbmlDocument(document)) {
      for (const o of ops) relationshipOpRenamed(o, (name) => { this.refuseSharedNameOnJsonDiagram(name); return name; });
    }
    const parsed = this.parseSubjectAreaDocument(document);
    const v5 = this.isSubjectAreaV5(parsed);
    const library = v5 ? this.libraryTables() : undefined;
    const models = library?.models ?? [];
    // A DBML diagram always stores relationships in the library (D5).
    const home = v5 && this.relationshipsInLibrary(models, document) ? 'library' : 'domain';
    const dbt = await this.loadDbtKeyIndex();
    // Filled by the mutator, which applySubjectAreaEdit runs before it reads modelFiles.
    const save: TableFileSave[] = [];
    let grouped: { count: number; compositeKey: string } | undefined;
    let audited: { steps: RelationshipWriteStep[]; keyModels: SemanticTable[] | undefined } | undefined;
    const success = await this.applySubjectAreaEdit(
      document,
      (section) => {
        const held = (section.relationships ?? []) as Relationship[];
        const input: RelationshipWriteInput = { home, models, domainRelationships: refs ? held.map((r) => relationshipEndsRenamed(r, refs.toLibrary)) : held, dbt };
        const { plan, steps } = ops.length === 1
          ? (() => {
            const single = planRelationshipWrite(ops[0], input);
            return { plan: single, steps: single.ok ? [{ op: ops[0], input, plan: single }] : [] };
          })()
          : planRelationshipWrites(ops, input);
        if (!plan.ok) {
          if (plan.reason === 'keysWin') telemetry.feature('relSwapRefusedKey');
          throw new EditRefused(plan.missingModel ? this.tableUnavailableMessage(plan.missingModel) : plan.error);
        }
        // The self-check of each planned step (#133 telemetry) runs once the edit is written: it reads
        // every library table, so in a large library it would add half a second to the edit (#397).
        audited = { steps, keyModels: v5 ? undefined : [...((section.models ?? []) as SemanticTable[])] };
        if (plan.inlineMarkKey) {
          // A v4 domain keeps its models inline: the key is marked there.
          const inline = ((section.models ?? []) as SemanticTable[]).findIndex((m) => sameName(m.name, plan.inlineMarkKey!.model));
          if (inline === -1) throw new EditRefused(`Table "${plan.inlineMarkKey.model}" not found.`);
          const marked = markPrimaryKey((section.models as SemanticTable[])[inline], plan.inlineMarkKey.columns);
          if (typeof marked === 'string') throw new EditRefused(marked.replace('{was}', ops[0].kind === 'add' ? 'added' : 'changed'));
          (section.models as SemanticTable[])[inline] = marked;
        }
        if (plan.domainRelationships) {
          const planned = refs ? plan.domainRelationships.map((r) => relationshipEndsRenamed(r, refs.toDiagram)) : plan.domainRelationships;
          // A DBML diagram's object holds only its pending relationships (D27), which an edit may keep or
          // remove but never add or change; the writer refuses anything else.
          if (home === 'library' && this.isDbmlDocument(document)) {
            const identity = (r: Relationship): string => [r.fromModel, r.fromColumn, r.toModel, r.toColumn, r.cardinality, r.role ?? ''].map((p) => String(p ?? '').toLowerCase()).join('\u0000');
            const held = new Set(((section.relationships ?? []) as Relationship[]).map(identity));
            if (planned.some((r) => !held.has(identity(r)))) {
              throw new EditRefused('A DBML diagram holds no relationships; they live in the table library.');
            }
          }
          section.relationships = planned;
        }
        save.push(...plan.changed.map((model) => (library ? library.save(model) : { model })));
        grouped = plan.grouped;
      },
      { webview, stage, errorLabel, modelFiles: { save, ...(newRefFile ? { newRefFile } : {}) }, onUnsaved: () => telemetry.error('relWriteFailed'), onApplied },
    );
    // Self-check of each planned step (#133 telemetry): recorded and logged, never blocking or altering
    // the edit. After a yield once written, so the canvas redraw is not held up by it.
    if (success) await yieldToEventLoop();
    const audit = this.auditRelationshipSteps(audited);
    if (success) telemetry.relationshipUsage(audit?.usage ?? []);
    else telemetry.error('relWriteFailed');
    if (success && grouped) {
      // Single links taken into a composite key (#133 L2), e.g. after a 1.6.7 save split it.
      void vscode.window.showInformationMessage(
        `Grouped ${grouped.count} existing relationship${grouped.count === 1 ? '' : 's'} into ${grouped.compositeKey}.`,
      );
    }
    return success ? { home, changed: save.map((entry) => entry.model) } : null;
  }

  /**
   * The #133 self-check of each step a relationship write planned, against
   * what it was planned on (each step's own input): invariants it broke are
   * recorded and logged. Never throws; undefined when nothing was planned.
   */
  private auditRelationshipSteps(audited: { steps: readonly RelationshipWriteStep[]; keyModels: readonly SemanticTable[] | undefined } | undefined): RelationshipAudit | undefined {
    let audit: RelationshipAudit | undefined;
    const usage: RelationshipAudit['usage'] = [];
    for (const step of audited?.steps ?? []) {
      const stepAudit = auditRelationshipWrite(step.op, step.input, step.plan, audited!.keyModels ?? step.input.models);
      usage.push(...stepAudit.usage);
      if (stepAudit.broken.length > 0) {
        telemetry.relationshipInvariants(stepAudit.broken);
        log.warn(`[SemanticEditorProvider] relationship self-check (${step.op.kind}): ${stepAudit.broken.join(', ')}`);
      }
      audit = { ...stepAudit, usage };
    }
    return audit;
  }

  /**
   * `drawn` with each end named as the library's relationships name it
   * (its library reference where the library tells tables apart by
   * identity), for the lookups that read the library after a write.
   */
  private libraryRelationship<T extends Pick<Relationship, 'fromModel' | 'toModel'>>(document: vscode.TextDocument, drawn: T): T {
    const refs = this.diagramLibraryRefs(document);
    return refs ? relationshipEndsRenamed(drawn, refs.toLibrary) : drawn;
  }

  private async handleRenameModel(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { oldName: string; newName: string },
    stage: 'logical',
  ): Promise<void> {
    try {
      const nameError = validateTableName(payload.newName);
      if (nameError) {
        webview.postMessage({ type: 'error', payload: { message: nameError } });
        return;
      }
      const trimmedNew = payload.newName.trim();
      if (trimmedNew === payload.oldName) {
        return;
      }

      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);
      const section = this.getStageSection(parsed, stage);

      // V5: rename central model file + update domain references
      if (this.isSubjectAreaV5(parsed)) {
        // The member's own name: a table of a pair is named `<schema>.<name>` by the canvas.
        const resolved = this.canvasTable(document, payload.oldName);
        if (trimmedNew === resolved.name) return;
        // A case-only rename (`dimdate` → `DimDate`) is refused: on macOS and
        // Windows the new file IS the old one, and the rename's write-new +
        // delete-old edit would delete the model.
        if (sameName(trimmedNew, resolved.name)) {
          webview.postMessage({
            type: 'error',
            payload: {
              message: `"${trimmedNew}" differs from "${resolved.name}" only in upper/lower case, which cannot be renamed in place. ` +
                'Rename it to a different name first, then to the one you want.',
            },
          });
          return;
        }
        // A DBML table in a schema folder is refused only by its own schema folder's table of the new
        // name (any layer) or a YAML table of it: another schema folder's is another table, and the
        // diagram then names the two `<schema>.<name>`. Anywhere else a name is unique across the project.
        const ownSchema = resolved.id !== undefined && resolved.id.schema !== '' && this.isDbmlDocument(document) ? resolved.id.schema : undefined;
        const currentNames = (section.models ?? []) as string[];
        const rows = ownSchema !== undefined ? this.parseSubjectAreaFile(document).members?.rows : undefined;
        const inDomain = rows
          ? rows.find((r) => r.ref !== resolved.ref && sameName(r.name, trimmedNew) && (r.id === undefined || sameName(r.id.schema, ownSchema!)))?.ref
          : currentNames.find((n) => sameName(n, trimmedNew));
        if (inDomain !== undefined) {
          webview.postMessage({ type: 'error', payload: { message: `Table "${inDomain}" already exists in this diagram.` } });
          return;
        }
        const taking = ownSchema !== undefined ? this.tableLibraryService.tableTakingName(trimmedNew, ownSchema) : undefined;
        if (taking?.storage === 'dbml') {
          webview.postMessage({
            type: 'error',
            payload: {
              message: `The schema ${taking.folder} already has a table called "${taking.name}" (${this.tableLibraryService.libraryRelativePath(taking.filePath)}). Choose a different name.`,
            },
          });
          return;
        }
        // The model library is shared across domains — renaming onto an
        // existing yml would silently replace another domain's model.
        const inLibrary = ownSchema !== undefined ? taking?.name ?? null : this.tableLibraryService.findTableNameIgnoringCase(trimmedNew);
        if (inLibrary !== null) {
          webview.postMessage({
            type: 'error',
            payload: {
              message: `Table "${inLibrary}" already exists in the Table Library (${this.libraryRelativePath(inLibrary)}). ` +
                `Choose a different name, or use "${ADD_EXISTING_TABLES_LABEL}" to add it to this diagram.`,
            },
          });
          return;
        }
        // The member's own file, renamed by its identity where the library tells tables apart by it.
        const table = resolved;
        // A JSON diagram cannot say which of two tables of a shared name it means (owner decision F).
        if (this.schemaScoped() && !this.isDbmlDocument(document)) this.refuseSharedNameOnJsonDiagram(table.name);
        const existingModel = this.canvasModel(table);
        if (!existingModel) {
          webview.postMessage({ type: 'error', payload: { message: this.tableUnavailableMessage(payload.oldName, table) } });
          return;
        }
        const dbmlDiagram = subjectAreaStorageOf(document.uri.fsPath) === 'dbml';
        const renamedModel: import('../types/semantic').SemanticTable = { ...existingModel, name: trimmedNew };
        // Library relationships that point at the model — its own self-references
        // and every other model's — follow the rename (#126). Told apart by identity
        // (as the Explorer's rename does), they keep the table's old library reference,
        // which the plan follows to the renamed file, so a new name another schema
        // folder's table has can never be read as that table.
        if (!table.id) renameTableInRelationships([renamedModel], payload.oldName, trimmedNew);
        // A YAML table's stored relationships name tables by name alone: they follow the rename when that
        // name is this table's only (a name two schema folders share is left alone, owner decision E).
        const yamlOwners = (): SemanticTable[] => (this.tableLibraryService.isAmbiguousName(table.name)
          ? []
          : this.tableLibraryService.listTableFiles()
            .filter((e) => e.storage === 'yaml' && !e.shadowedBy && !sameName(e.name, table.name))
            .flatMap((e) => {
              try {
                return [this.tableLibraryService.getTable(e.name)].filter((m): m is SemanticTable => m !== null);
              } catch {
                return [];
              }
            }));
        const pointingAtIt: TableFileSave[] = renameTableInRelationships(
          table.id ? yamlOwners() : this.otherLibraryTables(payload.oldName),
          table.id ? table.name : payload.oldName,
          trimmedNew,
        ).map((model) => ({ model }));
        // Told apart by identity, the other DBML diagrams follow the rename by the file their `use`
        // lines read (the settle); a JSON diagram names tables by name alone, and follows it only
        // when its name reads this table (the library's first file of the name).
        const byName = this.tableLibraryService.findTableFile(table.name);
        const followsByName = !table.filePath || (byName !== null && samePath(byName, table.filePath));
        // The diagram's own name for the table after the rename: its new name, or `<schema>.<name>`
        // while another member still shares it.
        const members = dbmlDiagram && table.id ? this.parseSubjectAreaFile(document).members : undefined;
        const renamed = members?.renaming(table.ref, trimmedNew);
        const newRef = renamed?.ref ?? trimmedNew;

        // Update domain (model reference name, relationships, positions) and
        // create-new + delete-old yml in one WorkspaceEdit so the rename is atomic
        // and a single undo restores both files.
        const success = await this.applySubjectAreaEdit(
          document,
          (sec, p) => {
            if (renamed) {
              // Every reference the rename changes (its own, and a namesake's that no longer needs its schema).
              renameMemberRefs(p, renamed.renames);
              return;
            }
            const names = (sec.models ?? []) as string[];
            const idx = names.indexOf(payload.oldName);
            if (idx !== -1) names[idx] = trimmedNew;

            renameTableInSubjectAreaRelationships(
              (sec.relationships ?? []) as Array<Record<string, unknown>>, payload.oldName, trimmedNew);

            const vc = (p.viewConfig ?? {}) as Record<string, unknown>;
            const positions = (vc.positions ?? {}) as Record<string, unknown>;
            if (payload.oldName in positions) {
              positions[trimmedNew] = positions[payload.oldName];
              delete positions[payload.oldName];
            }
            // A DBML diagram's sticky notes name the table they point at (`linked_table`): they follow it.
            if (dbmlDiagram) relinkSticky(p, payload.oldName, trimmedNew);
          },
          {
            refreshWebview: true,
            webview,
            stage,
            // fromName carries the OLD file's YAML document (comments, key
            // order, unknown keys) across to the new path — see
            // TableLibraryService.serializeTable.
            modelFiles: {
              save: [
                { model: renamedModel, fromName: table.name, ...(table.id ? { from: table.id } : {}) },
                ...pointingAtIt,
              ],
              delete: [table.id ?? payload.oldName],
            },
            ...(renamed && renamed.renames.size > 0 ? { renamedMembers: renamed.renames } : {}),
            // Every other diagram that names the model follows the rename —
            // its model list, position and own relationship copies (#133 L5).
            otherDomains: table.id
              ? (other, storage) => storage === 'json' && followsByName && renameTableInSubjectArea(other, table.name, trimmedNew, storage)
              : (other, storage) => renameTableInSubjectArea(other, payload.oldName, trimmedNew, storage),
          },
        );

        if (success) {
          this.selectorsService.scheduleRegenerate();
          // The canvas selects the table by the name it gave it; one that keeps its schema is selected under it.
          if (newRef !== trimmedNew) this.post(webview, { type: 'revealTable', payload: { modelName: newRef } });
        } else {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to rename table.' } });
        }
        return;
      }

      // V4: legacy inline path
      await this.applySubjectAreaEdit(
        document,
        (sec, p) => {
          const models = (sec.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.oldName);
          if (!model) {
            webview.postMessage({ type: 'error', payload: { message: `Table "${payload.oldName}" not found.` } });
            throw new EditAborted();
          }
          if (models.some((m) => m !== model && typeof m.name === 'string' && sameName(m.name, trimmedNew))) {
            webview.postMessage({ type: 'error', payload: { message: `Table "${trimmedNew}" already exists in this diagram.` } });
            throw new EditAborted();
          }

          model.name = trimmedNew;

          renameTableInSubjectAreaRelationships(
            (sec.relationships ?? []) as Array<Record<string, unknown>>, payload.oldName, trimmedNew);

          const viewConfig = (p.viewConfig ?? {}) as Record<string, unknown>;
          const positions = (viewConfig.positions ?? {}) as Record<string, unknown>;
          if (payload.oldName in positions) {
            positions[trimmedNew] = positions[payload.oldName];
            delete positions[payload.oldName];
          }
        },
        {
          webview,
          stage,
          errorLabel: 'Failed to rename table.',
          onSuccess: () => this.selectorsService.scheduleRegenerate(),
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Rename model failed: ${message}`, err);
      recordHandlerFailure('model', err, 'renameModel');
      this.postHandlerFailure(webview, err, { label: 'Failed to rename table', title: 'Renaming the table' });
    }
  }

  /**
   * Remove what the user picked on the canvas, at once and without asking:
   * tables, then notes, then relationships, each kind one edit. Then the
   * canvas's toast says what went, with Undo and, for tables whose files are
   * still in the library, Delete File Too… (`itemsRemoved`). Runs in the
   * canvas's edit queue.
   *
   * On the physical stage only notes can go, and Undo is not offered there
   * (it would rewind the logical document under a derived view).
   */
  private async remove(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    panelKey: string,
    items: Partial<RemoveItemsMessage['payload']>,
  ): Promise<void> {
    const stage = 'logical' as const;
    const tables = items.modelNames?.length ? await this.handleRemoveModels(document, webview, { modelNames: items.modelNames }, stage) : undefined;
    const notes = items.annotationIds?.length ? await this.handleRemoveAnnotations(document, webview, { ids: items.annotationIds }) : 0;
    const relationships = items.relationships?.length ? await this.handleRemoveRelationships(document, webview, { relationships: items.relationships }, stage) : [];
    const steps = (tables ? 1 : 0) + (notes > 0 ? 1 : 0) + (relationships.length > 0 ? 1 : 0);
    const removedNothing = steps === 0 || (tables !== undefined && tables.names.length === 0 && steps === 1);
    if (removedNothing || this.openPanels.get(panelKey)?.activeStage === 'physical') return;
    const removal: Removal = { id: ++this.lastRemovalId, steps, files: tables?.files ?? [] };
    this.removals.set(panelKey, removal);
    this.post(webview, {
      type: 'itemsRemoved',
      payload: { id: removal.id, message: removedMessage({ tables: tables?.names ?? [], relationships, notes, withTables: tables?.relationships ?? 0 }), files: removal.files.length },
    } satisfies ItemsRemovedMessage);
  }

  /** Take the removal toast off the canvas: a later change means its Undo would rewind that change instead. */
  private withdrawRemoval(panelKey: string): void {
    const webview = this.openPanels.get(panelKey)?.webview;
    if (this.removals.delete(panelKey) && webview) {
      this.post(webview, { type: 'itemsRemoved', payload: null } satisfies ItemsRemovedMessage);
    }
  }

  /** The removal toast's Undo: one VS Code undo for each edit the removal was, unless the diagram has changed since. */
  private async undoRemoval(document: vscode.TextDocument, webview: vscode.Webview, panelKey: string, id: number): Promise<void> {
    const removal = this.removals.get(panelKey);
    if (removal?.id !== id) {
      this.post(webview, { type: 'canvasNotice', payload: { message: REMOVAL_UNDO_GONE } } satisfies CanvasNoticeMessage);
      return;
    }
    this.removals.delete(panelKey);
    for (let step = 0; step < removal.steps; step++) {
      await this.handleUndoRedo('undo', document, webview, panelKey);
    }
  }

  /**
   * Batch-remove one or more models in a single document edit.
   * Cascades all relationships referencing any listed model and prunes the
   * shared viewConfig (their stored positions, plus any annotation whose
   * `linkedModel` pointed at them) via `pruneViewConfigForRemovedTables`, the
   * same helper in both the V5 and V4 arms. Produces one WorkspaceEdit (one
   * undo step, one save) regardless of how many models are deleted.
   *
   * Returns the names it took off the diagram and, in V5, those whose table
   * files are still in the library (the toast's Delete File Too…); undefined
   * when nothing was written.
   */
  private async handleRemoveModels(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelNames: string[] },
    stage: 'logical',
  ): Promise<{ names: string[]; files: Array<string | TableId>; relationships: number } | undefined> {
    const namesSet = new Set(payload.modelNames);
    if (namesSet.size === 0) return undefined;
    // A relationship spelling a removed model in another case goes with it (#133 L4).
    const namesLower = new Set(payload.modelNames.map((n) => n.toLowerCase()));
    const isSingle = namesSet.size === 1;
    const errorLabel = isSingle ? 'model' : 'models';

    try {
      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);

      if (this.isSubjectAreaV5(parsed)) {
        // Each removed member's own file, found while it is still on the diagram: the "delete its
        // file too?" offer names that file (two schema folders may each hold a table of its name).
        const members = this.schemaScoped() && this.isDbmlDocument(document) ? this.parseSubjectAreaFile(document).members : undefined;
        const removedTables = this.schemaScoped() && this.isDbmlDocument(document)
          ? [...namesSet].flatMap((name) => {
            try {
              return [{ text: name, table: this.canvasTable(document, name, members) }];
            } catch {
              return [];
            }
          })
          : undefined;
        // The names this edit really took off the diagram. Only those are
        // offered for file deletion: a name the diagram never held (a
        // comparison ghost, a stale selection) must never put its table
        // file up for deletion (#389).
        const removedNames = new Set<string>();
        // The diagram file's own relationships that go with them (a DBML diagram keeps none).
        let removedLinks = 0;
        const success = await this.applySubjectAreaEdit(
          document,
          (sec, p) => {
            const models = (sec.models ?? []) as string[];
            removedNames.clear();
            for (const name of models) if (namesSet.has(name)) removedNames.add(name);
            sec.models = models.filter((name) => !namesSet.has(name));

            const relationships = (sec.relationships ?? []) as Array<Record<string, unknown>>;
            sec.relationships = relationships.filter(
              (rel) => !namesLower.has(String(rel.fromModel).toLowerCase()) && !namesLower.has(String(rel.toModel).toLowerCase()),
            );
            removedLinks = this.isDbmlDocument(document) ? 0 : relationships.length - (sec.relationships as unknown[]).length;

            pruneViewConfigForRemovedTables(p, namesSet, subjectAreaStorageOf(document.uri.fsPath) === 'dbml');
          },
          { refreshWebview: true, webview, stage },
        );

        if (!success) {
          webview.postMessage({ type: 'error', payload: { message: `Failed to remove ${errorLabel}.` } });
          return undefined;
        }

        this.selectorsService.scheduleRegenerate();

        // Told apart by identity, each table is offered by its own file and deleted by its identity.
        const offered: Array<string | TableId> = removedTables
          ? removedTables
            .filter(({ text }) => removedNames.has(text))
            .flatMap(({ table: t }): Array<string | TableId> => (t.id ? [t.id] : this.tableLibraryService.tableExists(t.name) ? [t.name] : []))
          : [...removedNames].filter((name) => this.tableLibraryService.tableExists(name));
        return { names: [...removedNames], files: offered, relationships: removedLinks };
      }

      // V4: legacy inline path
      const removedInline: string[] = [];
      let removedLinks = 0;
      const applied = await this.applySubjectAreaEdit(
        document,
        (sec, p) => {
          const models = (sec.models ?? []) as Array<Record<string, unknown>>;
          removedInline.splice(0, removedInline.length, ...models.map((m) => m.name as string).filter((name) => namesSet.has(name)));
          sec.models = models.filter((m) => !namesSet.has(m.name as string));

          const relationships = (sec.relationships ?? []) as Array<Record<string, unknown>>;
          sec.relationships = relationships.filter(
            (rel) => !namesLower.has(String(rel.fromModel).toLowerCase()) && !namesLower.has(String(rel.toModel).toLowerCase()),
          );
          removedLinks = relationships.length - (sec.relationships as unknown[]).length;

          pruneViewConfigForRemovedTables(p, namesSet);
        },
        {
          webview,
          stage,
          errorLabel: `Failed to remove ${errorLabel}.`,
          onSuccess: () => this.selectorsService.scheduleRegenerate(),
        },
      );
      return applied ? { names: removedInline, files: [], relationships: removedLinks } : undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Remove ${errorLabel} failed: ${message}`, err);
      recordHandlerFailure('model', err, 'removeModel');
      this.postHandlerFailure(webview, err, { label: `Failed to remove ${errorLabel}`, title: isSingle ? 'Removing the table' : 'Removing the tables' });
      return undefined;
    }
  }

  /**
   * The removal toast's Delete File Too…: ask once, saying what goes with
   * the files, then delete them. A `.dbml` table's file goes with its
   * relationships and every use line that names it, in diagrams and
   * relationships files (D16).
   */
  private async offerFileDeletion(document: vscode.TextDocument, removed: ReadonlyArray<string | TableId>): Promise<void> {
    // A file may have gone since the toast showed (deleted in the sidebar, a branch switch).
    const offered = removed.filter((t) => (typeof t === 'string' ? this.tableLibraryService.tableExists(t) : this.tableLibraryService.findTableById(t) !== undefined));
    if (offered.length === 0) return;
    const offeredFile = (t: string | TableId): string => (typeof t === 'string' ? this.tableLibraryService.tablePath(t) : this.tableLibraryService.findTableById(t)!.filePath);
    const filesToOffer = offered.map((t) => (typeof t === 'string' ? t : t.name));
    const dbmlTables = offered.filter((t) => this.tableLibraryService.tableStorage(t) === 'dbml');
    const question = deleteFilesQuestion(filesToOffer, dbmlTables.length > 0 ? this.describeDbmlDeleteCascade(dbmlTables) : '');
    const panelKey = document.uri.toString();
    if (await vscode.window.showWarningMessage(question.message, { modal: true, detail: question.detail }, question.confirm) !== question.confirm) return;
    // Captured before the delete: afterwards the folder is unknowable.
    const all = offered.map((t) => ({
      table: t,
      name: typeof t === 'string' ? t : t.name,
      file: offeredFile(t),
      shown: typeof t === 'string' ? this.libraryRelativePath(t) : this.tableLibraryService.libraryRelativePath(offeredFile(t)),
    }));
    const deleteFiles = async (): Promise<void> => {
      // Try Again may be pressed late: only a file still there, and still that table's, is deleted.
      const rows = all.filter((r) => fs.existsSync(r.file)
        && (typeof r.table === 'string' ? this.tableLibraryService.tableExists(r.table) : this.tableLibraryService.findTableById(r.table) !== undefined)
        && samePath(offeredFile(r.table), r.file));
      if (rows.length === 0) return;
      const tables = rows.map((r) => r.table);
      let result: { ok: boolean; unrestored: string[] };
      try {
        // In this canvas's queue, anchored on its diagram while it is open: Cmd+Z here then
        // rewinds the delete before the remove (#274). A DBML table takes the D16 cascade; YAML
        // files go through one WorkspaceEdit too (applyFileWrites, D23), so the delete is
        // undoable rather than a bare unlink, and a partial apply is put back before anything is said.
        result = await this.runQueued(panelKey, () => (tables.some((t) => this.tableLibraryService.tableStorage(t) === 'dbml')
          ? this.deleteTablesWithCascade(tables, this.deleteOriginOf(document))
          : this.deleteTableFilesFromCanvas(rows.map((r) => r.file), this.deleteOriginOf(document))));
      } catch (err) {
        this.showTableFileDeleteFailure(err, rows, deleteFiles);
        return;
      }
      if (result.ok) {
        vscode.window.showInformationMessage(rows.length === 1 ? `Deleted ${rows[0].shown}` : `Deleted ${rows.length} table files`);
        return;
      }
      // Files the reconcile could not put back are named in its modal; "nothing was deleted" would contradict it.
      if (result.unrestored.length > 0) return;
      // applyEdit gives no reason, so none is guessed (#205); the reconcile put every file back.
      const refused = tableFileDeleteRefused(rows.map((r) => r.shown));
      const reveal = rows.length === 1 && tables.every((t) => this.tableLibraryService.tableStorage(t) !== 'dbml');
      const choice = await vscode.window.showErrorMessage(refused.message, ...refused.buttons, ...(reveal ? ['Reveal in Explorer'] : []));
      if (choice === TRY_AGAIN_BUTTON) await deleteFiles();
      if (choice === 'Reveal in Explorer') await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(rows[0].file));
    };
    await deleteFiles();
  }

  /**
   * Delete File Too… threw (#482): logged and counted as any canvas handler's
   * failure, then said in the words the Table Library's Delete Table uses.
   * What is gone is read from the disk: a throw may follow the delete.
   */
  private showTableFileDeleteFailure(
    err: unknown,
    rows: ReadonlyArray<{ name: string; file: string; shown: string }>,
    retry: () => Promise<void>,
  ): void {
    const deleted = rows.filter((r) => !fs.existsSync(r.file)).length;
    if (deleted > 0) tagEditFailure(err, { stage: 'other', applied: true });
    logHandlerFailure(`[SemanticEditorProvider] Deleting table files failed: ${err instanceof Error ? err.message : String(err)}`, err);
    recordHandlerFailure('model', err, 'deleteRemovedFiles');
    const failure = tableFileDeleteFailure(err, { tables: rows, deleted, semanticRoot: this.semanticRootDir(), workspaceRoot: this.workspaceRoot });
    showCommandFailure(failure, err, {
      retry,
      // Unsaved changes: the tab that holds them, not the file in the system's file manager.
      ...(err instanceof UnsavedFilesRefused ? { showTab: () => openTableFileAt(err.filePaths[0]) } : {}),
    });
  }

  /**
   * What deleting DBML tables also removes, for the Delete Table prompts
   * (D16): the relationships the cascade drops (the deleted tables' own and
   * other DBML owners' to them; a YAML owner keeps its own) and the DBML
   * diagrams that list them. `other` words them for the canvas, whose own
   * diagram has just dropped them. A clause whose count is 0 is left out.
   */
  describeDbmlDeleteCascade(tables: ReadonlyArray<string | TableId>, other = true): string {
    // A table named by its identity is counted by it (its namesake in another schema folder is another table).
    const names = tables.filter((t): t is string => typeof t === 'string');
    const ids = new Set(tables.filter((t): t is TableId => typeof t !== 'string').map(tableIdKey));
    const lowerNames = new Set(names.map((n) => n.toLowerCase()));
    // Every Ref in the project's relationships files with an end among them: one per relationship, a composite once.
    let relationships = 0;
    for (const ref of this.tableLibraryService.relationshipsIndex().refs) {
      const end = (label: string, id: string | undefined): boolean => lowerNames.has(label) || (id !== undefined && ids.has(id));
      if (!ref.pending && (end(ref.owner, ref.ownerId) || end(ref.target, ref.targetId))) relationships++;
    }
    // Every DBML diagram listing one, from its syntax-only summary (memoised).
    const semanticRoot = this.semanticRootDir();
    let diagrams = 0;
    for (const summary of this.listOtherSubjectAreas('')) {
      if (summary.storage !== 'dbml') continue;
      const rel = path.relative(semanticRoot, summary.filePath).split(path.sep).join('/');
      const imports = diagramSummaryForFile(rel, summary.filePath, this.openDocumentText(summary.filePath));
      const members = imports === null || imports === 'unreadable' ? [] : [...imports.members, ...imports.unlinked];
      const memberIds = imports === null || imports === 'unreadable' ? [] : imports.memberPaths.map((p) => tableIdOfPath(p));
      if (members.some((m) => lowerNames.has(m.toLowerCase())) || memberIds.some((id) => id !== undefined && ids.has(tableIdKey(id)))) diagrams++;
    }
    // A count of 0 is left out, never shown (#274: "its place in 0 other diagrams").
    const single = tables.length === 1;
    const parts = [single ? "the table's file" : 'their files'];
    if (relationships > 0) parts.push(`${single ? 'its' : 'their'} ${relationships} relationship${relationships === 1 ? '' : 's'}`);
    if (diagrams > 0) parts.push(`${single ? 'its place' : 'their places'} in ${diagrams} ${other ? 'other ' : ''}diagram${diagrams === 1 ? '' : 's'}`);
    const last = parts.pop()!;
    return ` This removes ${parts.length > 0 ? `${parts.join(', ')} and ${last}` : last}.`;
  }

  /**
   * Delete Table (File) for tables that include DBML ones (D16): the files,
   * the Refs they own, other DBML owners' Refs to them, and every `use` line
   * naming them (relationships files and DBML diagrams, with their positions
   * and sticky-note links), as ONE WorkspaceEdit (its own undo step). JSON
   * diagrams are neither read nor written: they name tables, and a deleted
   * one shows as a placeholder there, as for a YAML table. Returns false when
   * VS Code did not apply it (reconciled by applyFileWrites). A file that
   * could not be saved afterwards is reported, never ignored.
   *
   * `origin` is the canvas that asked (Delete Table File after Remove from
   * Diagram), while it is still open: its diagram is then the edit's primary
   * (its rewrite, or the one-character undo anchor when the cascade leaves it
   * as it is), so the step tops the canvas's own undo stack. Cmd+Z there
   * rewinds the delete first, and the remove only after it, so no undo ever
   * brings back a `use` line for a file that is gone (#274). The caller runs
   * it in that canvas's edit queue. The Table Library's Delete Table passes
   * none: no canvas asked, and the cascade is its own step in each file.
   */
  async deleteTablesWithCascade(tables: ReadonlyArray<string | TableId>, origin?: DeleteOrigin): Promise<{ ok: boolean; unrestored: string[] }> {
    // The plan reads every library table: the ones not read yet are read first, without holding the host (#397).
    await this.warmLibraryForPlan('Delete Table');
    // Diagrams lose a table named by name wherever they list that name. One named by its identity
    // whose name another schema folder's table shares is left to the settle, which finds each
    // diagram's member by the file its `use` line reads, so the namesake stays where it is.
    const names = tables.flatMap((t) => (typeof t === 'string' ? [t] : this.tableLibraryService.isAmbiguousName(t.name) ? [] : [t.name]));
    const lowerNames = new Set(names.map((n) => n.toLowerCase()));
    const readText = (filePath: string): string | null => this.openOrDiskText(filePath);
    // A refusal is thrown as the planner made it: the prompts that ask word it by its class, file and line (#482).
    const lib = this.tableLibraryService.planTableWrites(this.tableLibraryService.dbmlDeleteCascadeOps(tables), undefined, { readText });
    const plan = lib.plan ?? this.tableLibraryService.planTableWrites(undefined, undefined, { dbml: true, readText }).plan!;
    const resolver = this.resolverOf(plan);
    const diagrams = this.rewriteOtherSubjectAreaWrites('', (parsed) => {
      const logical = (parsed.logical ?? {}) as Record<string, unknown>;
      const models = Array.isArray(logical.models) ? (logical.models as unknown[]) : [];
      const removed = new Set(models.filter((m): m is string => typeof m === 'string' && lowerNames.has(m.toLowerCase())));
      if (removed.size === 0) return false;
      logical.models = models.filter((m) => !(typeof m === 'string' && removed.has(m)));
      pruneViewConfigForRemovedTables(parsed, removed, true);
      return true;
    }, resolver, { dbmlOnly: true, plan });
    // Every other diagram whose imports the cut Refs change (§2.6).
    const settled = this.settleDbmlDiagrams('', new Set(diagrams.map((w) => path.resolve(w.path))), plan);
    const writes: FileWrite[] = [...lib.writes, ...diagrams, ...settled];
    const originPath = origin?.document.uri.fsPath;
    // The canvas's own diagram, when the settle pass rewrites it: its text is the primary's (a replace of the primary's path is never sent twice).
    const originRewrite = origin ? writes.find((w) => w.kind === 'replace' && samePath(w.path, originPath!)) : undefined;
    const originText = originRewrite?.kind === 'replace' ? originRewrite.text : origin?.document.getText();
    const dirty = dirtyFiles([...writes.map((w) => w.path), ...(originPath ? [originPath] : [])]);
    if (dirty.length > 0) {
      throw new UnsavedFilesRefused(dirty, `${projectRelative(this.workspaceRoot, dirty[0])} has unsaved changes. Save or revert it, then try again.`);
    }
    // The watchers wait for these files instead of deciding while the saves
    // run (one per diagram listing the table), so none is taken for an
    // outside change before its record is made.
    const expectation = this.ownWriteTracker.expectWrite([...writes.map((w) => w.path), ...(originPath ? [originPath] : [])]);
    // The anchor's change event is this edit's, not an outside one to save and send again.
    const hold = origin !== undefined && !this.pendingUpdates.get(origin.panelKey);
    if (hold) this.pendingUpdates.set(origin!.panelKey, true);
    const unsaved: string[] = [];
    const saveFailures = new Set<SaveFailure>();
    let modelFileUnsaved = false;
    let applied: AppliedFileWrites;
    try {
      applied = await applyFileWrites(writes, {
        semanticRoot: this.semanticRootDir(),
        ...(origin ? { primary: { document: origin.document, text: originText! } } : {}),
      });
      // Not applied: `unrestored` lists the files the reconcile could not put back (its modal already named them).
      if (!applied.ok) return { ok: false, unrestored: applied.unrestored };
      // Creates and deletes landed with the edit itself: recorded before the saves.
      for (const filePath of applied.created) this.ownWriteTracker.recordWrite(filePath);
      for (const filePath of applied.deleted) this.ownWriteTracker.recordDelete(filePath);
      if (origin) {
        // The anchor (or the rewrite) left the diagram dirty: saved like the rest.
        if (await saveDocument(origin.document, (reason) => saveFailures.add(reason))) {
          this.ownWriteTracker.recordWrite(originPath!);
        } else {
          unsaved.push(originPath!);
        }
        this.rememberCanvasWrites(origin.panelKey, applied);
      }
      for (const uri of applied.replaced) {
        if (await saveDocumentByUri(uri, (reason) => saveFailures.add(reason))) {
          this.ownWriteTracker.recordWrite(uri.fsPath);
        } else {
          unsaved.push(uri.fsPath);
          if (this.isLibraryPath(uri.fsPath)) modelFileUnsaved = true;
        }
      }
    } finally {
      this.ownWriteTracker.settleWrites(expectation);
      if (hold) this.pendingUpdates.delete(origin!.panelKey);
    }
    if (unsaved.length > 0) {
      for (const code of saveFailureCodes(saveFailures, { modelFile: modelFileUnsaved })) telemetry.error(code);
      void vscode.window.showErrorMessage(this.describeUnsaved(unsaved));
    }
    const written = [...writtenPaths(applied), ...(originRewrite ? [originPath!] : [])];
    this.tableLibraryService.invalidatePaths(written);
    await this.primeWrittenRelationships(written);
    await this.refreshAllOpenSubjectAreas();
    for (const uri of applied.replaced) this._onDidWriteSubjectArea.fire({ uri, modelLibraryChanged: true });
    if (origin) this._onDidWriteSubjectArea.fire({ uri: origin.document.uri, modelLibraryChanged: true });
    return { ok: true, unrestored: [] };
  }

  /**
   * The diagram a Delete Table File prompt came from, while a canvas is open
   * on it and its file exists: the delete then anchors on it
   * ({@link deleteTablesWithCascade}). Decided by the document, not by the
   * webview that showed the prompt: a second canvas on the same diagram, or
   * the canvas closed and reopened before the (non-modal) prompt is answered,
   * shares its undo stack, so it anchors on the live canvas's document.
   * Undefined when no canvas is open on it: a closed document is never
   * reopened, dirtied and saved for an anchor, nor a deleted diagram
   * recreated (#161).
   */
  private deleteOriginOf(document: vscode.TextDocument): DeleteOrigin | undefined {
    const panelKey = document.uri.toString();
    const open = this.openPanels.get(panelKey);
    if (!open || this.disposedWebviews.has(open.webview) || this.forgetIfGone(panelKey)) return undefined;
    const live = open.document;
    if ((live as { isClosed?: boolean }).isClosed || !fs.existsSync(live.uri.fsPath)) return undefined;
    return { document: live, panelKey };
  }

  /**
   * Remember what a canvas's anchored edit wrote, so its Cmd+Z / toolbar
   * Undo flushes exactly those documents ({@link saveDirtyTableDocuments})
   * and redraws when a file it deleted comes back ({@link flushUndoRedo}).
   */
  private rememberCanvasWrites(panelKey: string, applied: Pick<AppliedFileWrites, 'replaced' | 'created' | 'deleted'>): void {
    const ourPaths = this.editedTablePaths.get(panelKey) ?? new Set<string>();
    for (const uri of applied.replaced) ourPaths.add(uri.fsPath);
    for (const filePath of applied.created) ourPaths.add(filePath);
    if (ourPaths.size > 0) this.editedTablePaths.set(panelKey, ourPaths);
    if (applied.deleted.length === 0) return;
    const deleted = this.deletedTablePaths.get(panelKey) ?? new Set<string>();
    for (const filePath of applied.deleted) deleted.add(filePath);
    this.deletedTablePaths.set(panelKey, deleted);
  }

  /**
   * Delete Table File for YAML tables after Remove from Diagram: the files,
   * as one WorkspaceEdit anchored on the canvas's diagram while it is open
   * (`origin`), so Cmd+Z there brings them back before it undoes the remove
   * (#274). The diagram's anchor is saved with the edit; nothing else is
   * written. The deletes are left to the library watcher, as before.
   */
  private async deleteTableFilesFromCanvas(filePaths: readonly string[], origin: DeleteOrigin | undefined): Promise<AppliedFileWrites> {
    const writes = filePaths.map((filePath): FileWrite => ({ kind: 'delete', path: filePath }));
    if (!origin || origin.document.isDirty) return applyFileWrites(writes);
    const fsPath = origin.document.uri.fsPath;
    const expectation = this.ownWriteTracker.expectWrite([fsPath]);
    const hold = !this.pendingUpdates.get(origin.panelKey);
    if (hold) this.pendingUpdates.set(origin.panelKey, true);
    try {
      const applied = await applyFileWrites(writes, { primary: { document: origin.document, text: origin.document.getText() } });
      if (!applied.ok) return applied;
      const saveFailures = new Set<SaveFailure>();
      if (await saveDocument(origin.document, (reason) => saveFailures.add(reason))) {
        this.ownWriteTracker.recordWrite(fsPath);
      } else {
        for (const code of saveFailureCodes(saveFailures, { modelFile: false })) telemetry.error(code);
        void vscode.window.showErrorMessage(this.describeUnsaved([fsPath]));
      }
      this.rememberCanvasWrites(origin.panelKey, applied);
      return applied;
    } finally {
      this.ownWriteTracker.settleWrites(expectation);
      if (hold) this.pendingUpdates.delete(origin.panelKey);
    }
  }

  /** Run `fn` in a panel's edit queue, after the edits already queued, and return its result. */
  private runQueued<T>(panelKey: string, fn: () => Promise<T>): Promise<T> {
    let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
    return this.queueEdit(panelKey, async () => {
      try {
        outcome = { ok: true, value: await fn() };
      } catch (error) {
        outcome = { ok: false, error };
      }
    }).then(() => {
      if (!outcome!.ok) throw outcome!.error;
      return outcome!.value;
    });
  }

  /**
   * Batch-remove one or more relationships in a single document edit — one
   * WorkspaceEdit (one undo step, one save, one webview refresh) regardless of
   * how many edges a multi-select delete covers. Keys that no longer exist are
   * skipped; it is an error only when none of them matched (which keeps the
   * single-edge "Relationship not found." behaviour).
   */
  private async handleRemoveRelationships(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { relationships: RelationshipKey[] },
    stage: 'logical',
  ): Promise<RelationshipKey[]> {
    const keys = payload.relationships.filter(
      (k): k is RelationshipKey =>
        !!k &&
        typeof k.fromModel === 'string' && typeof k.fromColumn === 'string' &&
        typeof k.toModel === 'string' && typeof k.toColumn === 'string',
    );
    if (keys.length === 0) return [];
    const label = keys.length === 1 ? 'relationship' : 'relationships';

    try {
      // Every copy of the link, either way round, in this domain file and the
      // model library — which takes it off every domain that shows it (#126, #133).
      const written = await this.commitRelationshipWrite(
        document, webview, { kind: 'remove', keys }, stage, `Failed to remove ${label}.`,
      );
      if (written?.home === 'library') this.noteDiagramsStillDrawing(document, keys);
      return written ? keys : [];
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Remove ${label} failed: ${message}`, err);
      this.recordRelationshipFailure(err);
      this.postHandlerFailure(webview, err, { label: `Failed to remove ${label}`, title: `Removing the ${label}` });
      return [];
    }
  }

  /**
   * After a delete in a project that keeps relationships in the model
   * library: name the other diagrams that still draw the link from a copy of
   * their own (#133). They are the user's to change — this only tells them,
   * and writes nothing.
   */
  private noteDiagramsStillDrawing(document: vscode.TextDocument, keys: readonly RelationshipKey[]): void {
    try {
      const semanticDir = path.relative(this.workspaceRoot, path.dirname(this.tableLibraryService.getTablesDir()));
      // Compared the way the file system does: VS Code may spell the open file's path in another case.
      const others = readSubjectAreaRelationships(this.subjectAreaService, this.workspaceRoot, semanticDir)
        .filter((d) => !samePath(d.filePath, document.uri.fsPath));
      const labels = diagramsStillDrawing(keys, others);
      if (labels.length === 0) return;
      telemetry.feature('relDeleteStillDrawn');
      const what = keys.length === 1 ? 'this relationship' : 'one of these relationships';
      void vscode.window.showInformationMessage(labels.length === 1
        ? `Deleted. The diagram ${labels[0]} still draws ${what} from a copy of its own. Delete it there too if it should go everywhere.`
        : `Deleted. These diagrams still draw ${what} from copies of their own: ${labels.join(', ')}. ` +
          'Delete those copies too if it should go everywhere.');
    } catch (err) {
      log.error('[SemanticEditorProvider] Could not check other diagrams after a delete:', err);
    }
  }

  /** Usage telemetry: a relationship handler threw something other than a refusal it explained. */
  private recordRelationshipFailure(err: unknown): void {
    recordHandlerFailure('relationship', err);
  }

  private async handleUpdateRelationship(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { fromModel: string; fromColumn: string; toModel: string; toColumn: string; cardinality: Cardinality },
    stage: 'logical',
  ): Promise<void> {
    try {
      await this.commitRelationshipWrite(
        document, webview, { kind: 'update', ends: payload, cardinality: payload.cardinality }, stage, 'Failed to update relationship.',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update relationship failed: ${message}`, err);
      this.recordRelationshipFailure(err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update relationship', title: 'Updating the relationship' });
    }
  }

  private async handleEditRelationship(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: EditRelationshipMessage['payload'],
    stage: 'logical',
  ): Promise<void> {
    try {
      const original = {
        fromModel: payload.originalFromModel,
        fromColumn: payload.originalFromColumn,
        toModel: payload.originalToModel,
        toColumn: payload.originalToColumn,
      };
      const drawn: Relationship = {
        fromModel: payload.fromModel,
        fromColumn: payload.fromColumn,
        toModel: payload.toModel,
        toColumn: payload.toColumn,
        cardinality: payload.cardinality,
        ...(payload.role !== undefined ? { role: payload.role } : {}),
      };
      await this.commitRelationshipWrite(
        document, webview,
        {
          kind: 'edit', original, drawn,
          ...(payload.markKey ? { markKey: payload.markKey } : {}),
          ...(payload.extraPairs?.length ? { extraPairs: payload.extraPairs } : {}),
        },
        stage, 'Failed to edit relationship.',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Edit relationship failed: ${message}`, err);
      this.recordRelationshipFailure(err);
      this.postHandlerFailure(webview, err, { label: 'Failed to edit relationship', title: 'Editing the relationship' });
    }
  }

  /**
   * Persist model positions (and, optionally, annotation positions moved in
   * the same drag) in ONE WorkspaceEdit so a multi-drag is one undo step.
   * No webview refresh — the canvas already shows the dragged state.
   */
  private async handleUpdatePositions(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    positions: Record<string, { x: number; y: number }>,
    annotations: AnnotationPositionPayload[] = [],
  ): Promise<void> {
    const start = Date.now();
    let layoutOnly = false;
    if (this.isDbmlDocument(document)) {
      // erd_layout holds one name per line (§1.6): a name it cannot hold is not saved.
      const dropped = Object.keys(positions).filter((name) => !isErdLayoutName(name) || name.startsWith(ERD_LAYOUT_NOTE_PREFIX));
      if (dropped.length > 0) log.warn(`[SemanticEditorProvider] Positions of ${plural(dropped.length, 'table')} not saved in ${document.uri.fsPath}: erd_layout cannot hold ${dropped.map((n) => JSON.stringify(n)).join(', ')}`);
    }
    try {
      const written = await this.applySubjectAreaEdit(
        document,
        (_section, parsed) => {
          const existingViewConfig = (parsed.viewConfig ?? {}) as Record<string, unknown>;
          const existingPositions = (existingViewConfig.positions ?? {}) as Record<string, unknown>;
          // Every table dropped where the file already has it, and no note moved: nothing to write.
          // A position the file does not store yet (folded in, {@link foldUnstoredPositions}) is written.
          const unmoved = Object.entries(positions).every(([name, p]) => {
            const old = existingPositions[name] as { x?: unknown; y?: unknown } | undefined;
            return old?.x === p.x && old?.y === p.y && !isUnstoredPoint(old);
          });
          if (unmoved && annotations.length === 0) throw new EditAborted();
          // Merge incoming positions over disk positions — prevents concurrent tabs from
          // clobbering each other's saves when using the shared global viewConfig.
          const mergedPositions = { ...existingPositions, ...positions };
          parsed.viewConfig = { ...existingViewConfig, positions: mergedPositions };

          if (annotations.length > 0) {
            const existing = (existingViewConfig.annotations ?? []) as Array<Record<string, unknown>>;
            for (const moved of annotations) {
              const ann = existing.find((a) => a.id === moved.id);
              if (!ann) continue; // deleted meanwhile — nothing to move
              ann.x = Math.round(moved.x);
              ann.y = Math.round(moved.y);
            }
          }
        },
        { refreshWebview: false, webview, stage: 'logical', errorLabel: 'Failed to save layout positions.', onLayoutOnly: () => { layoutOnly = true; } },
      );
      // A layout is saved: an auto layout owed to the user's own create or add has had its save.
      const entry = this.openPanels.get(document.uri.toString());
      if (written && entry) entry.saveAutoLayout = undefined;
      const what = [
        ...(Object.keys(positions).length > 0 ? [plural(Object.keys(positions).length, 'table')] : []),
        ...(annotations.length > 0 ? [plural(annotations.length, 'note')] : []),
      ].join(' and ');
      canvasLog.info(written
        ? `Saved the positions of ${what} in ${document.uri.fsPath} in ${elapsedMs(start)} ms${layoutOnly ? ' (layout only)' : ''}`
        : `Positions of ${what} in ${document.uri.fsPath} unchanged or not saved (${elapsedMs(start)} ms)`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Position update failed: ${message}`, err);
      recordHandlerFailure('layout', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to save positions', title: "Saving this diagram's layout", notDone: Object.keys(positions).length > 0 ? 'the tables you moved were not saved' : 'the notes you moved were not saved' });
    }
  }

  // ---------------------------------------------------------------------------
  // Annotation handlers (build notes in viewConfig)
  // ---------------------------------------------------------------------------

  private async handleAddAnnotation(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { id: string; text: string; x: number; y: number; color?: string; width?: number; height?: number; linkedModel?: string },
  ): Promise<void> {
    try {
      await this.applySubjectAreaEdit(
        document,
        (_section, parsed) => {
          const vc = (parsed.viewConfig ?? {}) as Record<string, unknown>;
          const annotations = (vc.annotations ?? []) as Array<Record<string, unknown>>;
          if (annotations.some((a) => a.id === payload.id)) throw new EditAborted();
          annotations.push({
            id: payload.id,
            text: payload.text,
            x: Math.round(payload.x),
            y: Math.round(payload.y),
            ...(payload.color ? { color: payload.color } : {}),
            ...(payload.width != null ? { width: payload.width } : {}),
            ...(payload.height != null ? { height: payload.height } : {}),
            ...(payload.linkedModel ? { linkedModel: payload.linkedModel } : {}),
          });
          vc.annotations = annotations;
          parsed.viewConfig = vc;
        },
        { webview, stage: 'logical', errorLabel: 'Failed to add annotation.' },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Add annotation failed: ${msg}`, err);
      recordHandlerFailure('annotation', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to add annotation', title: 'Adding the note' });
    }
  }

  private async handleUpdateAnnotation(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { id: string; text?: string; color?: string; linkedModel?: string | null; width?: number; height?: number },
  ): Promise<void> {
    try {
      let found = true;
      await this.applySubjectAreaEdit(
        document,
        (_section, parsed) => {
          const vc = (parsed.viewConfig ?? {}) as Record<string, unknown>;
          const annotations = (vc.annotations ?? []) as Array<Record<string, unknown>>;
          const ann = annotations.find((a) => a.id === payload.id);
          if (!ann) {
            found = false;
            throw new EditAborted();
          }

          if (payload.text !== undefined) ann.text = payload.text;
          if (payload.color !== undefined) ann.color = payload.color;
          if (payload.width !== undefined) ann.width = payload.width;
          if (payload.height !== undefined) ann.height = payload.height;
          if (payload.linkedModel === null) {
            delete ann.linkedModel;
          } else if (payload.linkedModel !== undefined) {
            ann.linkedModel = payload.linkedModel;
          }

          parsed.viewConfig = vc;
        },
        { webview, stage: 'logical', errorLabel: 'Failed to update annotation.' },
      );
      if (!found) {
        // Annotation not found — re-sync webview with current disk state
        await this.sendSubjectAreaData(document, webview);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update annotation failed: ${msg}`, err);
      recordHandlerFailure('annotation', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update annotation', title: 'Updating the note' });
    }
  }

  /**
   * Batch-remove one or more annotations in a single document edit — one
   * WorkspaceEdit (one undo step, one save, one webview refresh) regardless of
   * how many notes a multi-select delete covers. Unknown ids are ignored.
   */
  private async handleRemoveAnnotations(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { ids: string[] },
  ): Promise<number> {
    const ids = new Set(payload.ids.filter((id): id is string => typeof id === 'string'));
    if (ids.size === 0) return 0;
    let removed = 0;
    const label = ids.size === 1 ? 'annotation' : 'annotations';

    try {
      const applied = await this.applySubjectAreaEdit(
        document,
        (_section, parsed) => {
          const vc = (parsed.viewConfig ?? {}) as Record<string, unknown>;
          const annotations = (vc.annotations ?? []) as Array<Record<string, unknown>>;
          vc.annotations = annotations.filter((a) => !ids.has(a.id as string));
          removed = annotations.length - (vc.annotations as unknown[]).length;
          parsed.viewConfig = vc;
        },
        { webview, stage: 'logical', errorLabel: `Failed to remove ${label}.` },
      );
      return applied ? removed : 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Remove ${label} failed: ${msg}`, err);
      recordHandlerFailure('annotation', err);
      this.postHandlerFailure(webview, err, { label: `Failed to remove ${label}`, title: ids.size === 1 ? 'Removing the note' : 'Removing the notes' });
      return 0;
    }
  }

  /** `filePath` (absolute) relative to the workspace, `/`-separated: how the Add Existing Table dialog names a row's file. */
  private workspaceRelative(filePath: string): string {
    return path.relative(this.workspaceRoot, filePath).split(path.sep).join('/');
  }

  /**
   * The Table Library files to add to the DBML diagram `document` by file,
   * for rows the dialog (or a drop) named by their files (`sourcePaths`,
   * project-relative; undefined or `''` for a row with none): only where the
   * library tells tables apart by identity, and a name alone cannot say which
   * table one of the listed DBML table files is (another schema folder has a
   * table of its name, or the diagram shows a namesake). `files` are those
   * rows' files; `rest` the indexes of the other rows (a dbt model the
   * library does not have, say), which are added by name in the same edit.
   * Undefined otherwise: every row is added by name, as it always was.
   */
  private tableFilesToAddByFile(document: vscode.TextDocument, sourcePaths: ReadonlyArray<string | undefined>): { files: TableFileEntry[]; rest: number[] } | undefined {
    if (!this.schemaScoped() || !this.isDbmlDocument(document) || sourcePaths.length === 0) return undefined;
    const files: TableFileEntry[] = [];
    const rest: number[] = [];
    sourcePaths.forEach((sourcePath, i) => {
      const entry = sourcePath === undefined || sourcePath === '' ? undefined : this.tableLibraryService.tableEntryAt(path.resolve(this.workspaceRoot, sourcePath));
      if (entry && !entry.shadowedBy && entry.storage === 'dbml' && entry.id !== undefined) files.push(entry);
      else rest.push(i);
    });
    if (files.length === 0) return undefined;
    // A namesake is a member of the name read from another file (the table itself, already shown, is not).
    const members = this.parseSubjectAreaFile(document).members;
    const read = this.subjectAreaService.dbmlMemberFiles(document.uri.fsPath);
    const readFrom = (ref: string, f: TableFileEntry): boolean => {
      const file = read?.get(ref.toLowerCase());
      return !!file && samePath(file, f.filePath);
    };
    const namesake = (f: TableFileEntry): boolean => (members?.rows ?? []).some((r) => sameName(r.name, f.name)
      && (r.path === undefined || r.path.startsWith('../') || !samePath(this.tableLibraryService.semanticAbsolute(r.path), f.filePath))
      // A member read from this very file (its `use` path is gone, decision B) is the table itself.
      && !readFrom(r.ref, f));
    const needsFile = files.some((f) => this.tableLibraryService.isAmbiguousName(f.name) || namesake(f));
    return needsFile ? { files, rest } : undefined;
  }

  /**
   * The relationships dbt's tests give tables added to the DBML diagram
   * `document` by their files (`files`, called `added.refs` on the diagram
   * once added; `added.renames` its members' reference changes), and tables
   * added by name in the same edit (`byName.names`; `byName.newModels`
   * those seeded from dbt), between them and the diagram's members, as the
   * by-name add derives them. A dbt model is matched to a table of a name two
   * schema folders share by its schema, never by its name alone
   * (`dbtTestsOnTables`); one it cannot tell gives no relationship. Each
   * relationship is stored in the library (D5): `saves` are the seeded tables
   * (new: `create`) and each library table whose relationships change (saved
   * by its identity); `onDiagram` the relationships named as the diagram will
   * name their tables (for placement); `unstored` says what had nowhere to go.
   */
  private dbtRelationshipsForFiles(
    document: vscode.TextDocument,
    files: readonly TableFileEntry[],
    added: { refs: readonly string[]; renames: ReadonlyMap<string, string> },
    byName: { names: readonly string[]; newModels: readonly SemanticTable[] },
    ymlData: YmlData,
    manifest: ManifestData,
  ): { saves: TableFileSave[]; onDiagram: Relationship[]; unstored?: string } {
    const seeded: TableFileSave[] = byName.newModels.map((model) => ({ model, create: true }));
    // Every table the diagram will show by its file: its members (named as they will be) and the added files.
    const shown: Array<{ entry: TableFileEntry; ref: string }> = [];
    for (const row of this.parseSubjectAreaFile(document).members?.rows ?? []) {
      const entry = row.path !== undefined && !row.path.startsWith('../')
        ? this.tableLibraryService.tableEntryAt(this.tableLibraryService.semanticAbsolute(row.path))
        : undefined;
      if (entry?.id !== undefined && !entry.shadowedBy) shown.push({ entry, ref: added.renames.get(row.ref) ?? row.ref });
    }
    const memberCount = shown.length;
    files.forEach((entry, i) => shown.push({ entry, ref: added.refs[i] }));
    // The relationships are worked out under each table's library reference; the diagram's name for each is kept beside it.
    const toDiagram = new Map<string, string>(byName.names.map((name) => [name.toLowerCase(), name]));
    const tables = shown.map(({ entry, ref }): DbtMatchTable => {
      const libraryRef = this.tableLibraryService.libraryRef(entry.id!) ?? entry.name;
      toDiagram.set(libraryRef.toLowerCase(), ref);
      const model = this.tableLibraryService.getTable(entry.id!);
      return {
        ref: libraryRef,
        name: entry.name,
        schemas: [entry.id!.schema, ...(model?.schema ? [model.schema] : [])],
        ...(model?.alias ? { alias: model.alias } : {}),
        shared: this.tableLibraryService.isAmbiguousName(entry.name),
      };
    });
    const tests = dbtTestsOnTables(tables, dbtTestsOf(ymlData, manifest), ymlData, manifest, byName.names);
    const relationships = relationshipsForAddedTables(
      tables.slice(0, memberCount).map((t) => t.ref),
      [...tables.slice(memberCount).map((t) => t.ref), ...byName.names],
      tests.relationshipTests,
      tests.unique,
    );
    if (relationships.length === 0) return { saves: seeded, onDiagram: [] };
    // Only the tables the relationships join (each is stored in its foreign-key table's file).
    const library = this.libraryTables(relationships.flatMap((r) => [r.fromModel, r.toModel]));
    const byRef = new Map(library.models.map((m) => [m.name.toLowerCase(), m]));
    const { kept, changed } = routeToLibrary(relationships, byName.newModels, (ref) => byRef.get(ref.toLowerCase()) ?? null, []);
    const unstored = describeUnstoredRelationships(kept);
    const diagramName = (ref: string): string => toDiagram.get(ref.toLowerCase()) ?? ref;
    return {
      saves: [...seeded, ...changed.filter((m) => !byName.newModels.includes(m)).map(library.save)],
      onDiagram: relationships.map((r) => ({ ...r, fromModel: diagramName(r.fromModel), toModel: diagramName(r.toModel) })),
      ...(unstored ? { unstored } : {}),
    };
  }

  /**
   * Add Table Library files to the DBML diagram `document` by file (Add
   * Existing Table, "+ Add", a drop), where the library tells tables apart
   * by identity: each table is the file named, never the library's first
   * file of its name. A table the diagram already shows (the same file) is
   * named and left. A namesake from another schema folder joins as
   * `<schema>.<name>`, and the member already there is renamed to its own
   * `<schema>.<name>` in the same edit, its `use` line, position and links
   * kept (one WorkspaceEdit, one undo step). The relationships dbt's tests
   * give the added tables are stored with them, as the by-name add does
   * ({@link dbtRelationshipsForFiles}). Returns what the diagram calls each
   * table added.
   */
  private async addTableFiles(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    files: readonly TableFileEntry[],
    /**
     * `alreadyAsNotice`: a drop on the canvas: tables that are all there already
     * are selected and named in a canvas notice ({@link alreadyOnDiagramMessage}),
     * as a drop of names is, rather than refused with an error.
     */
    options: { dropAt?: NodePosition; alreadyAsNotice?: boolean } = {},
  ): Promise<string[]> {
    this.dropTimer.mark('started', document.uri.fsPath);
    const members = this.parseSubjectAreaFile(document).members;
    if (!members) return [];
    const firstOfFile = (f: TableFileEntry, i: number): boolean => files.findIndex((g) => samePath(g.filePath, f.filePath)) === i;
    const fresh = files.filter((f, i) => f.id !== undefined && !members.memberOf(f.id) && firstOfFile(f, i));
    // The tables the diagram shows already (the same file), as it names them: named after the add, never dropped silently.
    const present = files
      .filter((f, i) => f.id !== undefined && members.memberOf(f.id) !== undefined && firstOfFile(f, i))
      .map((f) => members.memberOf(f.id!)!.ref);
    if (fresh.length === 0) {
      const first = files[0];
      const shown = first?.id ? members.memberOf(first.id)?.ref ?? first.name : first?.name ?? '';
      if (options.alreadyAsNotice && present.length > 0) {
        // A drop on the canvas: selected where they are, the view left as it was.
        this.post(webview, { type: 'selectTables', payload: { modelNames: [...present] } } satisfies SelectTablesMessage);
        this.postCanvasNotice(webview, alreadyOnDiagramMessage(present));
        return [];
      }
      this.post(webview, { type: 'error', payload: { message: `Table "${shown}" already exists in this diagram.` } });
      return [];
    }
    const { refs, renames } = members.adding(fresh.map((f) => f.id!));
    const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
    const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
    const dbt = this.dbtRelationshipsForFiles(document, fresh, { refs, renames }, { names: [], newModels: [] }, ymlData, manifest);
    const success = await this.applySubjectAreaEdit(
      document,
      (sec, p) => {
        // A namesake already on the diagram is now named by its schema too.
        renameMemberRefs(p, renames);
        sec.models = [...((sec.models ?? []) as string[]), ...refs];
        const vc = (p.viewConfig ?? {}) as Record<string, unknown>;
        const positions = { ...((vc.positions ?? {}) as Record<string, NodePosition>) };
        if (options.dropAt) {
          Object.assign(positions, dropGridPositions(refs, options.dropAt));
        } else {
          for (const ref of refs) positions[ref] = findOpenPosition(positions);
        }
        vc.positions = positions;
        p.viewConfig = vc;
      },
      {
        refreshWebview: true,
        webview,
        stage: 'logical',
        errorLabel: 'Failed to add the table to this diagram.',
        ...(renames.size > 0 ? { renamedMembers: renames } : {}),
        addedMembers: new Map(refs.map((ref, i) => [ref, fresh[i].filePath])),
        ...(dbt.saves.length > 0 ? { modelFiles: { save: dbt.saves } } : {}),
      },
    );
    if (!success) return [];
    this.selectorsService.scheduleRegenerate();
    if (present.length > 0) this.postCanvasNotice(webview, addedWithAlreadyMessage(refs.length, present.map((ref) => renames.get(ref) ?? ref)));
    if (dbt.unstored) void vscode.window.showInformationMessage(`Added ${refs.join(', ')}. ${dbt.unstored}`);
    return refs;
  }

  private async handleAddExistingModel(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelName: string; sourcePath?: string },
    stage: 'logical',
  ): Promise<void> {
    try {
      // A Table Library row, added by its file where its name alone cannot say which table.
      const byFile = this.tableFilesToAddByFile(document, [payload.sourcePath]);
      if (byFile) {
        await this.addTableFiles(document, webview, byFile.files);
        return;
      }
      // The name comes from the user's own dbt project (yml / manifest), where
      // uppercase and digit-leading names are legal, so only the path-safety
      // rule applies here — not the authoring convention. It may still be used
      // to create a logical-models/*.yml file below.
      const nameError = validateTableNameSafety(payload.modelName);
      if (nameError) {
        webview.postMessage({ type: 'error', payload: { message: `Failed to add table: ${nameError}` } });
        return;
      }

      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);
      const section = this.getStageSection(parsed, stage);

      // V5: add model reference to domain (create model file from manifest if needed)
      if (this.isSubjectAreaV5(parsed)) {
        const modelNames = (section.models ?? []) as string[];
        if (modelNames.includes(payload.modelName)) {
          webview.postMessage({ type: 'error', payload: { message: `Table "${payload.modelName}" already exists in this diagram.` } });
          return;
        }

        // Seed the logical model from yml (primary) or the manifest (fallback)
        // when it is not in the library yet — the same seeding Import from dbt
        // uses (`seedTableFromDbt`). The file is NOT written here — it rides
        // in the same WorkspaceEdit as the domain change below, so a rejected
        // edit leaves no orphan yml behind and one undo removes both.
        const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
        const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
        let seededModel: import('../types/semantic').SemanticTable | undefined;
        // A dbt model of a name two schema folders share: the table its dbt schema names, by its file (owner decision H).
        const sharedNamed = this.dbtModelFileOnDiagram(document, payload.modelName, ymlData, manifest);
        if (sharedNamed !== undefined) {
          await this.addTableFiles(document, webview, [sharedNamed]);
          return;
        }
        const dbmlProblem = this.dbmlMemberProblem(document, payload.modelName);
        if (dbmlProblem) {
          webview.postMessage({ type: 'error', payload: { message: `Failed to add table: ${dbmlProblem}` } });
          return;
        }
        if (!this.tableLibraryService.tableExists(payload.modelName)) {
          const seed = seedTableFromDbt(payload.modelName, ymlData, manifest, await this.loadCatalog());
          if (!seed) {
            webview.postMessage({ type: 'error', payload: { message: this.logicalOnly
              ? `Table "${payload.modelName}" is not in the Table Library.`
              : `Table "${payload.modelName}" not found in your dbt .yml files, the manifest or the table library.` } });
            return;
          }
          seededModel = { ...seed, name: payload.modelName };
          // A DBML diagram's new table goes in its dbt custom schema's folder, when the model has one (§2.4).
          const configuredSchema = this.isDbmlDocument(document) ? configuredSchemaOf(payload.modelName, ymlData, manifest) : undefined;
          if (configuredSchema !== undefined) seededModel = { ...seededModel, configuredSchema } as DbmlDraftTable;
        }

        // Relationships from the yml and manifest relationship tests together,
        // with cardinality from the unique tests (one-to-one when both ends
        // are unique), limited to edges whose other end is in this domain.
        const tests = dbtTestsOf(ymlData, manifest);
        const existingRelationships = (section.relationships ?? []) as Relationship[];
        const added = relationshipsForAddedTables(
          modelNames,
          [payload.modelName],
          tests.relationshipTests,
          tests.unique,
          existingRelationships,
        );
        if (seededModel) seededModel = markDraftKeys(seededModel, tests.unique, added);
        const routed = this.routeAddedRelationships(document, added, seededModel ? [seededModel] : []);

        const success = await this.applySubjectAreaEdit(
          document,
          (sec, p) => {
            const names = (sec.models ?? []) as string[];
            names.push(payload.modelName);
            sec.models = names;
            if (routed.kept.length > 0) {
              sec.relationships = [...((sec.relationships ?? []) as Relationship[]), ...routed.kept];
            }

            // Add position
            const vc = (p.viewConfig ?? {}) as Record<string, unknown>;
            const positions = (vc.positions ?? {}) as Record<string, NodePosition>;
            const newPosition = findOpenPosition(positions);
            vc.positions = { ...positions, [payload.modelName]: newPosition };
            p.viewConfig = vc;
          },
          {
            refreshWebview: true,
            webview,
            stage,
            // The seeded table is new (D-4: never an edit of a table of its name in another schema folder); others are edits.
            ...(routed.saves.length > 0 ? { modelFiles: { save: routed.saves.map((model) => (model === seededModel ? { model, create: true } : { model })) } } : {}),
          },
        );

        if (success) {
          this.selectorsService.scheduleRegenerate();
          if (routed.unstored) void vscode.window.showInformationMessage(`Added ${payload.modelName}. ${routed.unstored}`);
        } else {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to add the table to this diagram.' } });
        }
        return;
      }

      // V4: legacy inline path — try yml first, fall back to manifest
      const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
      const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
      const catalog = await this.loadCatalog();
      const ymlModel = ymlData.models.get(payload.modelName);
      const manifestModel = manifest.models.get(payload.modelName);

      if (!ymlModel && !manifestModel) {
        webview.postMessage({
          type: 'error',
          payload: { message: this.logicalOnly
            ? `Table "${payload.modelName}" is not in the Table Library.`
            : `Table "${payload.modelName}" not found in your dbt .yml files or the manifest.` },
        });
        return;
      }

      // Use yml relationship tests as primary, fall back to manifest
      const ymlRelTests = ymlData.relationshipTests;
      const manifestRelTests = this.manifestService.getRelationshipTests();
      const relationshipTests = ymlRelTests.length > 0 ? ymlRelTests : manifestRelTests;

      await this.applySubjectAreaEdit(
        document,
        (sec, p) => {
          const models = (sec.models ?? []) as Array<Record<string, unknown>>;

          if (models.some((m) => m.name === payload.modelName)) {
            webview.postMessage({
              type: 'error',
              payload: { message: `Table "${payload.modelName}" already exists in this diagram.` },
            });
            throw new EditAborted();
          }

          const viewConfig = (p.viewConfig ?? {}) as Record<string, unknown>;
          const existingPositions = (viewConfig.positions ?? {}) as Record<string, NodePosition>;
          const newPosition = findOpenPosition(existingPositions);

          // Columns from yml (primary) or manifest (fallback), types as the
          // physical stage resolves them — the same seeding as the v5 path.
          const columns = seedTableFromDbt(payload.modelName, ymlData, manifest, catalog)?.columns ?? [];

          models.push({
            name: payload.modelName,
            schema: manifestModel?.schema ?? '',
            description: ymlModel?.description || manifestModel?.description || '',
            columns,
          });

          const relationships = (sec.relationships ?? []) as Array<Record<string, unknown>>;
          const modelNames = new Set(models.map((m) => m.name as string));

          for (const test of relationshipTests) {
            if (test.fromModel !== payload.modelName && test.toModel !== payload.modelName) continue;
            if (!modelNames.has(test.fromModel) || !modelNames.has(test.toModel)) continue;
            const alreadyExists = relationships.some(
              (r) => typeof r.fromModel === 'string' && typeof r.fromColumn === 'string'
                && typeof r.toModel === 'string' && typeof r.toColumn === 'string'
                && sameLink(r as unknown as RelationshipKey, test),
            );
            if (!alreadyExists) {
              relationships.push({
                fromModel: test.fromModel, fromColumn: test.fromColumn,
                toModel: test.toModel, toColumn: test.toColumn,
                cardinality: 'many-to-one' as const,
              });
            }
          }
          sec.relationships = relationships;

          const updatedPositions = { ...existingPositions, [payload.modelName]: newPosition };
          sec.models = models;
          p.viewConfig = { ...viewConfig, positions: updatedPositions };
        },
        {
          webview,
          stage,
          errorLabel: 'Failed to add the table to this diagram.',
          onSuccess: () => this.selectorsService.scheduleRegenerate(),
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Add existing model failed: ${message}`, err);
      recordHandlerFailure('model', err, 'addExistingModel');
      this.postHandlerFailure(webview, err, { label: 'Failed to add table', title: 'Adding the table' });
    }
  }

  /**
   * "Add models from dbt" — the empty canvas's primary action, a batch version
   * of Add Existing Model. Asks which dbt models with the Import from dbt picker
   * (models already in the domain left out), seeds the ones the library lacks
   * from dbt's yml / manifest and adds names, relationships and new library
   * files in ONE `applySubjectAreaEdit` — one save, one refresh, one undo step.
   *
   * An empty domain is left with no stored position for any model, so it is
   * a fresh layout: the refresh carries `autoLayout: true` and `saveLayout`,
   * and the webview runs the same ELK layout as the Layout button and saves
   * it (the user's own edit). A domain that already has models gets host
   * placement for the new ones instead.
   *
   * Cancelling the picker writes and posts nothing.
   */
  private async handleAddModelsFromDbt(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    panelKey: string,
    /** The user chose the catalog's columns, because no model lists its own (#449). */
    columnsFromCatalog = false,
  ): Promise<void> {
    telemetry.feature('addFromDbtStarted');
    try {
      const parsed = this.parseSubjectAreaDocument(document);
      if (!this.isSubjectAreaV5(parsed)) {
        telemetry.feature('addFromDbtNeedsV5');
        this.post(webview, {
          type: 'error',
          payload: { message: 'Adding tables from dbt needs the central Table Library. Run "ERD Studio: Migrate Subject Areas to the Central Table Library" first.' },
        });
        return;
      }
      // A member with no table file (drawn as missing; D26 in a DBML diagram) can be made from dbt here:
      // only the members that have one are already in.
      const inDomain = ((this.getStageSection(parsed, 'logical').models ?? []) as string[])
        .filter((name) => this.tableLibraryService.tableExists(name));

      const readYml = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
      const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
      const { modelPaths } = readDbtProjectConfig(this.workspaceRoot);
      const ymlData = columnsFromCatalog
        ? withCatalogColumns({ ymlData: readYml, manifest, catalog: await this.loadCatalog(), modelPaths }) ?? readYml
        : readYml;
      const source = {
        ymlData,
        manifest,
        projectRoot: this.workspaceRoot,
        modelPaths,
        layerIds: this.layerService.getValidLayerIds(),
      };
      const models = listDraftModels(source);
      if (models.length === 0) {
        telemetry.feature('addFromDbtNoModels');
        const found = nothingToDraw({ ymlData, manifest, catalog: await this.loadCatalog(), modelPaths });
        showNothingToDraw(found, () => {
          // The message outlives the canvas and its stage: the pick may come after either is gone.
          if (this.disposedWebviews.has(webview)) return undefined;
          if (this.openPanels.get(panelKey)?.activeStage === 'physical') {
            this.post(webview, { type: 'error', payload: { message: 'The Physical stage is read-only. Switch to Logical, then add the tables from dbt again.' } });
            return undefined;
          }
          return this.handleAddModelsFromDbt(document, webview, panelKey, true);
        });
        return;
      }
      const excluded = new Set(inDomain.map(normaliseName));
      if (models.every((m) => excluded.has(normaliseName(m.name)))) {
        telemetry.feature('addFromDbtAllPresent');
        void vscode.window.showInformationMessage('Every dbt model is already in this diagram.');
        return;
      }

      const pick = await pickDraftScope(listDraftScopes(source), {
        models,
        excludeNames: inDomain,
        title: 'Add Tables from dbt',
      });
      if (!pick) { telemetry.feature('addFromDbtCancelled'); return; }

      await this.queueEdit(panelKey, () =>
        this.applyDbtModels(document, webview, pick.modelNames, ymlData, manifest));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Add models from dbt failed: ${message}`, err);
      // A refusal the toast explains (a conflicted diagram, a model file
      // with unsaved edits) is not a breakage.
      // A write the environment refused is the user's folder or disk, not ours (#417).
      const refused = canvasWriteRefusal(err);
      if (refused) telemetry.feature(refused);
      else if (!isExplainedRefusal(err) || isSampleRowsRefusal(err)) telemetry.error('addFromDbtFailed');
      // Counted (or a refusal): the boundary does not count it again.
      markRecorded(err);
      this.postHandlerFailure(webview, err, { label: 'Failed to add tables from dbt', title: 'Adding the tables from dbt' });
    }
  }

  /**
   * The Add Existing Model dialog with several rows ticked (#160): the same
   * batch write as "Add models from dbt" — library models referenced, dbt-only
   * ones seeded into the library, relationships between them and the domain
   * added — in one `applySubjectAreaEdit`, so one undo removes them all. The names
   * are the user's explicit pick, so the draft's first-diagram cap does not
   * apply; the payload validator already holds them to
   * {@link ADD_EXISTING_TABLES_LIMIT}. v5 only, like the dbt batch.
   */
  private async handleAddExistingModels(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    modelNames: readonly string[],
    /**
     * `dropAt`: a drop on the canvas: the new tables go here (`dropTables`), not beside their relations.
     * `sourcePaths`: each picked row's file (the dialog's `sourcePath`), index for index.
     */
    options: { dropAt?: NodePosition; sourcePaths?: readonly string[] } = {},
  ): Promise<void> {
    this.dropTimer.mark('started', document.uri.fsPath);
    try {
      // Rows the dialog listed from Table Library files, added by their files where a name alone cannot say which table;
      // the other rows (dbt models the library does not have) by name, in the same edit.
      const byFile = this.tableFilesToAddByFile(document, modelNames.map((_n, i) => options.sourcePaths?.[i]));
      if (byFile && byFile.rest.length === 0) {
        await this.addTableFiles(document, webview, byFile.files, options.dropAt !== undefined ? { dropAt: options.dropAt } : {});
        return;
      }
      if (!this.isSubjectAreaV5(this.parseSubjectAreaDocument(document))) {
        this.post(webview, {
          type: 'error',
          payload: { message: 'Adding several tables at once needs the central Table Library. Run "ERD Studio: Migrate Subject Areas to the Central Table Library" first, or add them one at a time.' },
        });
        return;
      }
      const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
      const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
      await this.applyDbtModels(
        document, webview,
        byFile ? byFile.rest.map((i) => modelNames[i]) : modelNames,
        ymlData, manifest, 'picked', options.dropAt, byFile?.files,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Add existing models failed: ${message}`, err);
      // A drop on the canvas comes through here too (#417: named as the drop).
      recordHandlerFailure('model', err, options.dropAt !== undefined ? 'dropTables' : 'addExistingModels');
      this.postHandlerFailure(webview, err, { label: 'Failed to add tables', title: 'Adding the tables' });
    }
  }

  /**
   * The queued half of {@link handleAddModelsFromDbt} and of
   * {@link handleAddExistingModels}: build the draft against the current
   * document and write it. `'dbt'` is the empty canvas's capped first draft;
   * `'picked'` is the dialog's explicit pick, uncapped and worded without
   * "from dbt" (it may be all library models).
   */
  private async applyDbtModels(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    modelNames: readonly string[],
    ymlData: YmlData,
    manifest: ManifestData,
    origin: 'dbt' | 'picked' = 'dbt',
    /** Where a drop on the canvas let go: the new tables are placed there (`dropGridPositions`). */
    dropAt?: NodePosition,
    /**
     * Table Library files picked beside `modelNames` that are added by their
     * files ({@link tableFilesToAddByFile}), in the same edit: then every
     * relationship is derived as {@link dbtRelationshipsForFiles} does.
     */
    byFile?: readonly TableFileEntry[],
  ): Promise<void> {
    const fromDbt = origin === 'dbt';
    const from = fromDbt ? ' from dbt' : '';
    try {
      // Re-read inside the queue: an edit may have landed while the picker was open.
      const parsed = this.parseSubjectAreaDocument(document);
      const section = this.getStageSection(parsed, 'logical');
      // A dbt model whose name tables in two or more schema folders have is the table its dbt schema
      // names (as Draw from dbt resolves it, owner decision H): added by that file, never by its name.
      const sharedNamed = new Map<string, TableFileEntry>();
      for (const name of modelNames) {
        const entry = this.dbtModelFileOnDiagram(document, name, ymlData, manifest);
        if (entry !== undefined) sharedNamed.set(normaliseName(name), entry);
      }
      // A listed member with no table file is drawn as missing: picking it makes its file, and it stays listed once.
      // (A member of a shared name is another table than the one a shared-name model resolves to: the files decide.)
      const existingNames = ((section.models ?? []) as string[])
        .filter((name) => this.tableLibraryService.tableExists(name) && !sharedNamed.has(normaliseName(name)));
      const built = buildDbtDraft({
        modelNames,
        ymlData,
        manifest,
        // Column types as the physical stage resolves them (catalog first).
        catalog: await this.loadCatalog(),
        libraryHas: (name) => this.tableLibraryService.tableExists(name),
        existingModelNames: existingNames,
        existingRelationships: (section.relationships ?? []) as Relationship[],
        ...(fromDbt ? {} : { limit: modelNames.length, skipDisabled: false }),
      });
      // The draft decides which models go (disabled, over the cap, …); a shared-name one goes by its file.
      const resolvedFiles = built.modelNames.flatMap((name) => sharedNamed.get(normaliseName(name)) ?? []);
      const draft = resolvedFiles.length > 0 ? { ...built, modelNames: built.modelNames.filter((name) => !sharedNamed.has(normaliseName(name))) } : built;
      const pickedFiles = resolvedFiles.length > 0 ? [...(byFile ?? []), ...resolvedFiles] : byFile;
      // The picked files the diagram does not show yet, what it will call them, and its members' renames.
      const members = pickedFiles ? this.parseSubjectAreaFile(document).members : undefined;
      const files = members ? pickedFiles!.filter((f, i) => f.id !== undefined && !members.memberOf(f.id) && pickedFiles!.findIndex((g) => samePath(g.filePath, f.filePath)) === i) : [];
      const byFileAdded = members && files.length > 0 ? members.adding(files.map((f) => f.id!)) : { refs: [] as string[], renames: new Map<string, string>() };
      // A pick is matched to the domain ignoring case, as model names are
      // unique that way, so a ticked row can already be there under another
      // case (or added since by another panel): name it rather than drop it
      // without a word. The dbt picker leaves those out up front.
      const alreadyIn = fromDbt ? [] : [
        ...draft.skipped.filter((s) => s.reason === 'already-in-domain').map((s) => s.name),
        ...(members ? [...(byFile ?? []), ...resolvedFiles]
          .filter((f, i, all) => f.id !== undefined && members.memberOf(f.id) !== undefined && all.findIndex((g) => samePath(g.filePath, f.filePath)) === i)
          .map((f) => members.memberOf(f.id!)!.ref) : []),
      ];
      const describedSkips = describeSkippedDbtModels(draft.skipped, { logicalOnly: this.logicalOnly });
      const skippedNote = [describedSkips, alreadyIn.length > 0 ? alreadyOnDiagramList(alreadyIn) : ''].filter(Boolean).join(' ');
      if (draft.modelNames.length === 0 && files.length === 0) {
        if (fromDbt) telemetry.feature('addFromDbtNothingDrawable');
        this.post(webview, {
          type: 'error',
          payload: { message: `No tables were added${from}.${skippedNote ? ` ${skippedNote}` : ''}` },
        });
        return;
      }

      const dbmlProblems = draft.modelNames.map((name) => this.dbmlMemberProblem(document, name)).filter((m): m is string => m !== null);
      if (dbmlProblems.length > 0) {
        this.post(webview, { type: 'error', payload: { message: `No tables were added${from}. ${dbmlProblems[0]}${dbmlProblems.length > 1 ? ` (and ${dbmlProblems.length - 1} more)` : ''}` } });
        return;
      }
      // A DBML diagram's new tables go in their dbt custom schema's folder, when they have one (§2.4).
      const newModels = this.isDbmlDocument(document)
        ? draft.newModels.map((m) => {
          const configuredSchema = configuredSchemaOf(m.name, ymlData, manifest);
          return configuredSchema !== undefined ? { ...m, configuredSchema } : m;
        })
        : draft.newModels;
      // With picked files added by file, every relationship is worked out by identity (the files', the
      // members' and the named tables' together): a test of a name two schema folders share lands on the
      // table whose schema dbt builds, never on the library's first file of the name.
      const routed: { kept: Relationship[]; saves: TableFileSave[]; placed: Relationship[]; unstored?: string } = files.length > 0
        ? (() => {
          const dbt = this.dbtRelationshipsForFiles(document, files, byFileAdded, { names: draft.modelNames, newModels }, ymlData, manifest);
          return { kept: [], saves: dbt.saves, placed: dbt.onDiagram, ...(dbt.unstored ? { unstored: dbt.unstored } : {}) };
        })()
        : (() => {
          const byName = this.routeAddedRelationships(document, draft.relationships, newModels);
          return {
            ...byName,
            // The tables seeded from dbt are new (D-4); a library table whose relationships changed is an edit.
            saves: byName.saves.map((model): TableFileSave => (newModels.includes(model) ? { model, create: true } : { model })),
            placed: draft.relationships.filter((r) => !byName.kept.includes(r)),
          };
        })();
      // Everything new to the diagram: the named tables, then the files under what the diagram calls them.
      const addedNames = [...draft.modelNames, ...byFileAdded.refs];
      // Tables added to an empty diagram: the auto layout the refresh asks for is this edit's, so it is saved.
      let layoutOwed = false;
      await this.applySubjectAreaEdit(
        document,
        (sec, p) => {
          // A namesake of a picked file already on the diagram is now named by its schema too.
          renameMemberRefs(p, byFileAdded.renames);
          const names = (sec.models ?? []) as string[];
          const wasEmpty = names.length === 0;
          const listed = new Set(names.map(normaliseName));
          names.push(...addedNames.filter((name) => !listed.has(normaliseName(name))));
          sec.models = names;
          if (routed.kept.length > 0) {
            sec.relationships = [...((sec.relationships ?? []) as Relationship[]), ...routed.kept];
          }
          // Placement sees every edge the domain will draw, wherever it is stored.
          const relationships = [...((sec.relationships ?? []) as Relationship[]), ...routed.placed];

          const vc = (p.viewConfig ?? {}) as Record<string, unknown>;
          const positions = { ...((vc.positions ?? {}) as Record<string, NodePosition>) };
          if (dropAt) {
            // Dropped on the canvas: each table new to the diagram goes where the
            // user let go (over a stale position it may still have), whatever
            // else the diagram holds; a member already listed keeps its place.
            const added = addedNames.filter((name) => !listed.has(normaliseName(name)));
            vc.positions = { ...positions, ...dropGridPositions(added, dropAt) };
          } else if (wasEmpty) {
            // Keep it a fresh layout (isFreshLayout): no stored position for
            // any model, so the refresh asks the webview for an ELK layout,
            // which it saves (`saveAutoLayout`) as part of this edit.
            for (const name of addedNames) delete positions[name];
            if (vc.positions !== undefined) vc.positions = positions;
            layoutOwed = true;
          } else {
            // A member already listed (made from dbt where it was drawn as missing) keeps its place.
            const unplaced = addedNames.filter((name) => !Object.prototype.hasOwnProperty.call(positions, name));
            vc.positions = {
              ...positions,
              ...computeNewTablePositions({ newModels: unplaced, relationships, existingPositions: positions }),
            };
          }
          p.viewConfig = vc;
        },
        {
          webview,
          stage: 'logical',
          errorLabel: `Failed to add tables${from}.`,
          ...(routed.saves.length > 0 ? { modelFiles: { save: routed.saves } } : {}),
          ...(byFileAdded.renames.size > 0 ? { renamedMembers: byFileAdded.renames } : {}),
          ...(byFileAdded.refs.length > 0 ? { addedMembers: new Map(byFileAdded.refs.map((ref, i) => [ref, files[i].filePath])) } : {}),
          // Before the refresh that asks for the layout.
          onApplied: () => {
            const entry = this.openPanels.get(document.uri.toString());
            if (layoutOwed && entry) entry.saveAutoLayout = true;
          },
          onSuccess: () => {
            if (fromDbt) telemetry.feature('addFromDbt');
            this.selectorsService.scheduleRegenerate();
            const added = addedNames.length;
            // The tables already there are named on the canvas, where the user is looking.
            if (alreadyIn.length > 0) this.postCanvasNotice(webview, addedWithAlreadyMessage(added, alreadyIn));
            const note = [describedSkips, routed.unstored].filter(Boolean).join(' ');
            if (note) {
              void vscode.window.showInformationMessage(
                `Added ${added} table${added === 1 ? '' : 's'}${from}. ${note}`,
              );
            }
          },
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Add models${from} failed: ${message}`, err);
      // A refusal the toast explains (a conflicted diagram, a model file
      // with unsaved edits) is not a breakage.
      const refused = fromDbt ? canvasWriteRefusal(err) : undefined;
      if (refused) telemetry.feature(refused);
      else if (fromDbt && (!isExplainedRefusal(err) || isSampleRowsRefusal(err))) telemetry.error('addFromDbtFailed');
      if (fromDbt) markRecorded(err);
      else recordHandlerFailure('model', err, dropAt !== undefined ? 'dropTables' : 'addExistingModels');
      this.postHandlerFailure(webview, err, { label: `Failed to add tables${from}`, title: `Adding the tables${from}` });
    }
  }

  // -------------------------------------------------------------------------
  // Rationale / Grain / Role handlers
  // -------------------------------------------------------------------------

  private async handleUpdateModelRationale(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelName: string; rationale: Partial<Rationale> },
    stage: 'logical',
  ): Promise<void> {
    try {
      // V5: write to central model file
      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);
      if (this.isSubjectAreaV5(parsed)) {
        const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
          const existing = model.rationale ?? {};
          const patched = { ...existing };
          for (const [key, val] of Object.entries(payload.rationale)) {
            const trimmed = typeof val === 'string' ? val.trim() : undefined;
            if (trimmed) { (patched as Record<string, string | undefined>)[key] = trimmed; } else { delete (patched as Record<string, string | undefined>)[key]; }
          }
          if (Object.keys(patched).length > 0) { model.rationale = patched as Rationale; } else { delete model.rationale; }
        });
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to update design rationale.' } });
        }
        return;
      }

      // V4: legacy inline path
      const success = await this.applySubjectAreaEdit(
        document,
        (section) => {
          const models = (section.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.modelName);
          if (!model) { throw new EditRefused(`Table "${payload.modelName}" not found.`); }

          const existing = (model.rationale ?? {}) as Record<string, string | undefined>;
          const patched = { ...existing };
          for (const [key, val] of Object.entries(payload.rationale)) {
            const trimmed = typeof val === 'string' ? val.trim() : undefined;
            if (trimmed) { patched[key] = trimmed; } else { delete patched[key]; }
          }

          if (Object.keys(patched).length > 0) { model.rationale = patched; } else { delete model.rationale; }
        },
        { webview, stage },
      );

      if (!success) {
        webview.postMessage({ type: 'error', payload: { message: 'Failed to update design rationale.' } });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update design rationale failed: ${message}`, err);
      recordHandlerFailure('details', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update design rationale', title: 'Updating the design rationale' });
    }
  }

  private async handleUpdateModelDescription(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelName: string; description: string },
    stage: 'logical',
  ): Promise<void> {
    try {
      // V5: write to central model file
      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);
      if (this.isSubjectAreaV5(parsed)) {
        const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
          const description = payload.description?.trim() || undefined;
          if (description) { model.description = description; } else { delete model.description; }
        });
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to update description.' } });
        }
        return;
      }

      // V4: legacy inline path
      const success = await this.applySubjectAreaEdit(
        document,
        (section) => {
          const models = (section.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.modelName);
          if (!model) { throw new EditRefused(`Table "${payload.modelName}" not found.`); }

          const description = payload.description?.trim() || undefined;
          if (description) { model.description = description; } else { delete model.description; }
        },
        { webview, stage },
      );

      if (!success) {
        webview.postMessage({ type: 'error', payload: { message: 'Failed to update description.' } });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update description failed: ${message}`, err);
      recordHandlerFailure('details', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update description', title: 'Updating the description' });
    }
  }

  private async handleUpdateModelGrain(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelName: string; grain: string },
    stage: 'logical',
  ): Promise<void> {
    try {
      // V5: write to central model file
      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);
      if (this.isSubjectAreaV5(parsed)) {
        const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
          const grain = payload.grain?.trim() || undefined;
          if (grain) { model.grain = grain; } else { delete model.grain; }
        });
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to update grain statement.' } });
        }
        return;
      }

      // V4: legacy inline path
      const success = await this.applySubjectAreaEdit(
        document,
        (section) => {
          const models = (section.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.modelName);
          if (!model) { throw new EditRefused(`Table "${payload.modelName}" not found.`); }

          const grain = payload.grain?.trim() || undefined;
          if (grain) { model.grain = grain; } else { delete model.grain; }
        },
        { webview, stage },
      );

      if (!success) {
        webview.postMessage({ type: 'error', payload: { message: 'Failed to update grain statement.' } });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update grain failed: ${message}`, err);
      recordHandlerFailure('details', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update grain', title: 'Updating the grain' });
    }
  }

  /**
   * Set or clear a model's `alias` — the warehouse table name. It lives only
   * in the model file (v5), so it goes through applyTableEdit and shares that
   * path's single undo step; a v4 domain has no model files to hold it.
   */
  private async handleUpdateModelAlias(
    webview: vscode.Webview,
    document: vscode.TextDocument,
    payload: { modelName: string; alias: string },
  ): Promise<void> {
    try {
      const parsed = this.parseSubjectAreaDocument(document);
      if (!this.isSubjectAreaV5(parsed)) {
        webview.postMessage({
          type: 'error',
          payload: { message: 'Table names need the Table Library: run "ERD Studio: Migrate Subject Areas to the Central Table Library" first.' },
        });
        return;
      }
      const alias = payload.alias.trim();
      const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
        // An alias equal to the name says nothing dbt does not already do.
        if (alias && alias !== model.name) { model.alias = alias; } else { delete model.alias; }
      });
      if (!ok) {
        webview.postMessage({ type: 'error', payload: { message: 'Failed to update warehouse name.' } });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update alias failed: ${message}`, err);
      recordHandlerFailure('details', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update warehouse name', title: 'Updating the warehouse name' });
    }
  }

  /**
   * Patch a model's or a column's `meta`. Only top-level keys are touched —
   * `set` writes text values, `remove` deletes keys — so nested maps and lists
   * the canvas only displays are carried across as they are. Like `alias`, it
   * lives only in the model file (v5).
   */
  private async handleUpdateMeta(
    webview: vscode.Webview,
    document: vscode.TextDocument,
    payload: UpdateMetaMessage['payload'],
  ): Promise<void> {
    try {
      const parsed = this.parseSubjectAreaDocument(document);
      if (!this.isSubjectAreaV5(parsed)) {
        webview.postMessage({
          type: 'error',
          payload: { message: 'Metadata needs the Table Library: run "ERD Studio: Migrate Subject Areas to the Central Table Library" first.' },
        });
        return;
      }
      const scope = payload.columnName !== undefined ? 'column' : 'table';
      const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
        let target: { meta?: Meta } = model;
        if (payload.columnName !== undefined) {
          const column = model.columns?.find((c) => c.name === payload.columnName);
          if (!column) throw new EditRefused(`Column "${payload.columnName}" not found.`);
          target = column;
        }
        const meta: Meta = { ...(target.meta ?? {}) };
        const writesDbmlText = this.tableIsDbml(document, payload.modelName);
        for (const key of payload.remove ?? []) delete meta[key];
        for (const [key, value] of Object.entries(payload.set ?? {})) {
          setMetaEntry(meta, key, this.metaValueToWrite(key, value, meta[key], scope, writesDbmlText));
        }
        if (Object.keys(meta).length > 0) { target.meta = meta; } else { delete target.meta; }
      });
      if (!ok) {
        webview.postMessage({ type: 'error', payload: { message: 'Failed to update metadata.' } });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update meta failed: ${message}`, err);
      recordHandlerFailure('details', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update metadata', title: 'Updating the metadata' });
    }
  }

  /** Whether `modelName`'s file is a DBML table (it keeps its storage through an edit). */
  private tableIsDbml(document: vscode.TextDocument, modelName: string): boolean {
    try {
      const table = this.canvasTable(document, modelName);
      return (table.filePath ?? this.tableLibraryService.findTableFile(table.name))?.toLowerCase().endsWith('.dbml') ?? false;
    } catch {
      return false;
    }
  }

  /**
   * What an `updateMeta` set writes for `key` (A12). The canvas posts text;
   * a yes-no answer (`true` / `false`) is written as a BOOLEAN where the file
   * keeps booleans: over a value that is already a boolean (YAML `pii: true`,
   * a DBML `meta_json` entry), and in a YAML table when the project's field
   * list makes the key a yes-no field. A DBML table's text value stays text
   * (`pii: 'true'`), as its bare spelling holds only text. Anything else is
   * the text as posted.
   */
  private metaValueToWrite(key: string, value: string, existing: MetaValue | undefined, scope: 'table' | 'column', dbml: boolean): MetaValue {
    const answer = /^\s*(true|false)\s*$/i.exec(value)?.[1]?.toLowerCase();
    if (answer === undefined) return value;
    if (typeof existing === 'boolean') return answer === 'true';
    if (dbml) return value;
    const list = this.fieldList();
    const defs = list ? (scope === 'column' ? list.columns : list.tables) : [];
    const def = defs.find((d) => d.key === key && d.home.kind === 'meta') ?? builtInField(key, scope);
    return def?.type === 'yes-no' && def.home.kind === 'meta' ? answer === 'true' : value;
  }

  private async handleUpdateModelRole(
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { modelName: string; modelRole: string | null },
    stage: 'logical',
  ): Promise<void> {
    try {
      // V5: write to central model file
      const text = document.getText();
      const parsed = this.parseSubjectAreaDocument(document, text);
      if (this.isSubjectAreaV5(parsed)) {
        const ok = await this.applyTableEdit(document, webview, payload.modelName, (model) => {
          if (payload.modelRole) { model.modelRole = payload.modelRole as import('../types/semantic').TableRole; } else { delete model.modelRole; }
        });
        if (!ok) {
          webview.postMessage({ type: 'error', payload: { message: 'Failed to update table role.' } });
        }
        return;
      }

      // V4: legacy inline path
      const success = await this.applySubjectAreaEdit(
        document,
        (section) => {
          const models = (section.models ?? []) as Array<Record<string, unknown>>;
          const model = models.find((m) => m.name === payload.modelName);
          if (!model) { throw new EditRefused(`Table "${payload.modelName}" not found.`); }

          if (payload.modelRole) { model.modelRole = payload.modelRole; } else { delete model.modelRole; }
        },
        { webview, stage },
      );

      if (!success) {
        webview.postMessage({ type: 'error', payload: { message: 'Failed to update table role.' } });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Update model role failed: ${message}`, err);
      recordHandlerFailure('details', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to update table role', title: 'Updating the table role' });
    }
  }

  // -------------------------------------------------------------------------
  // Stage switching & discrepancy
  // -------------------------------------------------------------------------


  /**
   * Handle a switchStage message from the webview.
   * Loads data for the requested stage and sends it back.
   *
   * `requestId` is the webview's sequence token for this switch; it is echoed
   * on the `stageData` reply so the webview can discard a reply for a stage it
   * no longer wants (e.g. Alt+1 pressed while a slow physical load is in flight).
   * Host-initiated switches (tree view, watcher refresh) carry no token.
   */
  private async handleSwitchStage(
    panelKey: string,
    document: vscode.TextDocument,
    webview: vscode.Webview,
    targetStage: Stage,
    requestId?: number,
  ): Promise<void> {
    try {
      const panel = this.openPanels.get(panelKey);
      if (!panel) return;

      // Logical-only: no Physical stage. A physical request (a stale webview,
      // Alt+2, a tree "open in physical") is answered with the logical stage,
      // echoing requestId so the webview accepts the reply.
      if (this.logicalOnly) { targetStage = 'logical'; }

      // A stage change closes the Compare overlay in the webview (editorStore's
      // setDomain), so the host forgets that comparison too: a later redraw
      // must not re-run it, and Sync must not plan from it.
      if (panel.activeStage !== targetStage) {
        panel.lastDiscrepancyReport = null;
        panel.lastCompareAgainst = undefined;
        panel.compareRequest = (panel.compareRequest ?? 0) + 1;
      }
      // Update tracked stage
      panel.activeStage = targetStage;

      const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
      const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
      const catalog = await this.loadCatalog();
      const dbtKeyIndex = dbtKeyIndexOf(ymlData, manifest);

      const unifiedDomain = this.subjectAreaService.getSubjectArea(document.uri.fsPath, { dbtKeyIndex });

      // Same in-memory placement as sendSubjectAreaData (a held first-open layout included) — never a write here.
      const placed = this.placeUnstoredTables(panelKey, unifiedDomain);
      if (placed) {
        unifiedDomain.viewConfig.positions = { ...(unifiedDomain.viewConfig.positions ?? {}), ...placed.positions };
      }

      const reply = requestId !== undefined ? { requestId } : {};
      if (targetStage === 'physical') {
        // Physical stage is derived from the dbt project itself, enriched by the
        // manifest and the warehouse catalog when either has been generated.
        const physicalDomain = this.subjectAreaService.buildPhysicalSubjectArea(unifiedDomain, ymlData, manifest, catalog);
        const layerConfig = this.layerService.getLayer(unifiedDomain.layer);
        if (layerConfig) {
          physicalDomain.layerConfig = layerConfig;
        }
        const fields = this.displayFields();
        if (fields) {
          physicalDomain.fields = fields;
        }
        this.post(webview, { type: 'stageData', payload: physicalDomain, ...reply });
        this.cancelCanvasContext(webview);
        this.noteDrawn(panelKey, unifiedDomain.logical.models.map((m) => m.name));
        // #113: where a missing manifest is met (once per day).
        if (this.manifestService.isMissing) telemetry.featureOnce('manifestMissingPhysical');
      } else {
        // Logical — extract from unified file
        const domain = this.subjectAreaService.getSubjectAreaStage(document.uri.fsPath, { dbtKeyIndex });
        const displayDomain = this.buildDisplaySubjectArea(domain, manifest, ymlData, unifiedDomain.viewConfig, unifiedDomain.stubColumns, document.uri.fsPath);
        this.post(webview, { type: 'stageData', payload: displayDomain, ...reply, ...this.manifestHintFlag(), ...this.logicalOnlyFlag() });
        void this.sendCanvasContext(webview, displayDomain.models.map((m) => m.name), unifiedDomain.layer, document);
        this.noteDrawn(panelKey, displayDomain.models.map((m) => m.name));
        void this.sendFilesNotShown(webview, panelKey, document, displayDomain.models.map((m) => m.name));
        void this.sendConvertOffer(panelKey);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Stage switch failed: ${message}`, err);
      recordHandlerFailure('stage', err);
      // A file the user broke (#186) is named the way the load screen names it.
      const fileProblem = err instanceof SubjectAreaFileError ? this.subjectAreaFileProblemPayload(err, document.uri.fsPath) : undefined;
      if (fileProblem) this.post(webview, { type: 'error', payload: { message: `Failed to switch stage: ${fileProblem.message}` } });
      else this.postHandlerFailure(webview, err, { label: 'Failed to switch stage', title: 'Switching the stage', doing: 'while building the diagram', outcome: 'the stage may not have been switched' });
    }
  }

  /**
   * Handle a toggleDiscrepancy message from the webview.
   * Runs cross-stage comparison and sends the report back. One that fails
   * turns Compare off and says whose problem it is (#487).
   */
  private async handleToggleDiscrepancy(
    panelKey: string,
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: { enabled: boolean; compareAgainst?: Stage },
    loadFailed?: 'opening' | 'redrawing',
  ): Promise<void> {
    // Logical-only: nothing to compare against, and no staleness check.
    if (!payload.enabled || !payload.compareAgainst || this.logicalOnly) {
      const panelEntry = this.openPanels.get(panelKey);
      if (panelEntry) {
        panelEntry.lastDiscrepancyReport = null;
        panelEntry.lastCompareAgainst = undefined;
        panelEntry.compareRequest = (panelEntry.compareRequest ?? 0) + 1;
      }
      webview.postMessage({ type: 'discrepancyReport', payload: null });
      return;
    }

    const panel = this.openPanels.get(panelKey);
    if (!panel) return;
    const request = (panel.compareRequest ?? 0) + 1;
    panel.compareRequest = request;
    /** Compare was closed, asked again or the stage changed since: that later request owns the overlay and the cached report. */
    const replaced = (): boolean => this.openPanels.get(panelKey)?.compareRequest !== request;
    try {
      const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
      const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
      const catalog = await this.loadCatalog();
      if (replaced()) return;
      const sourceStage = panel.activeStage;
      const targetStage = payload.compareAgainst;

      // The one comparison orchestration, shared with the `erd-studio diff` CLI.
      const diff = (): ReturnType<typeof computeSubjectAreaDiff> => computeSubjectAreaDiff(
        { subjectAreaService: this.subjectAreaService, ymlData, manifest, catalog },
        document.uri.fsPath,
        sourceStage,
        targetStage,
      );
      // A file caught mid-write is read again, as the canvas reads it; not when the canvas has just tried.
      const compared = loadFailed ? diff() : await this.readTolerantly(document.uri.fsPath, diff, replaced);
      if (replaced()) return;
      const { report, unified } = compared;

      // Cache the report and comparison target for sync plan generation
      // and to allow re-running after stub column changes.
      const panelEntry = this.openPanels.get(panelKey);
      if (panelEntry) {
        panelEntry.lastDiscrepancyReport = report;
        // A table two schema folders share: its own file, and the dbt model the comparison found it as.
        panelEntry.lastDiscrepancyTables = {
          ids: this.subjectAreaService.tableIdsOf(unified),
          dbtModels: this.subjectAreaService.dbtModelNamesOf(unified, ymlData, manifest),
        };
        panelEntry.lastCompareAgainst = targetStage;
      }

      this.post(webview, { type: 'discrepancyReport', payload: report, assistant: this.compareAssistant() });

      // Also check manifest staleness and send alongside
      try {
        const staleness = await checkManifestStaleness(this.workspaceRoot);
        webview.postMessage({ type: 'manifestStaleness', payload: staleness });
      } catch {
        // Non-critical — staleness check failure shouldn't break discrepancy
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Discrepancy comparison failed: ${message}`, err);
      recordHandlerFailure('compare', err);
      // A newer request is on screen: this one's failure is not news, and must not close it.
      if (replaced()) return;
      // Over (#487): no later redraw compares again, or says this again, until the user asks.
      panel.lastDiscrepancyReport = null;
      panel.lastCompareAgainst = undefined;
      this.post(webview, { type: 'discrepancyReport', payload: null, failed: true });
      const theirs = isUserFileProblem(err) ? compareFileProblem(err, document.uri.fsPath) : undefined;
      // The diagram did not load, and the message or screen that says why stays. Only a mistake in the
      // file over a live canvas is said here instead: the same file and line, with Open File.
      if (loadFailed && !(loadFailed === 'redrawing' && theirs?.openable && isRetryableSubjectAreaRead(err))) return;
      if (theirs) {
        const openFile = theirs.openable ? this.openableFile(document.uri.fsPath, theirs.line) : undefined;
        this.post(webview, { type: 'error', payload: { message: theirs.message, kind: 'compare', ...(openFile ? { openFile } : {}) } });
        return;
      }
      this.postHandlerFailure(webview, err, {
        label: "Can't compare with dbt", title: 'Comparing with dbt', doing: 'while working out the differences', outcome: 'there is nothing to show',
      }, 'compare');
    }
  }

  // ---------------------------------------------------------------------------
  // Compare's own actions
  // ---------------------------------------------------------------------------

  /** The assistant Compare offers first: the one last used, else the first found here, else Copilot (VS Code's own chat). */
  private compareAssistant(): AiAssistantId {
    const used = this.context.globalState?.get<unknown>(COMPARE_ASSISTANT_KEY);
    if (isAiAssistantId(used)) return used;
    if (this.foundAssistant === undefined) {
      try {
        this.foundAssistant = detectAiAssistants()[0] ?? 'copilot';
      } catch {
        this.foundAssistant = 'copilot';
      }
    }
    return this.foundAssistant;
  }

  /** {@link compareAssistant}'s search of this machine, made once. */
  private foundAssistant: AiAssistantId | undefined;

  /**
   * The sync plan of `selections` over the comparison on screen, with every
   * file path it needs, or null (and the user told) when there is none.
   */
  private async compareSyncPlan(
    panelKey: string,
    document: vscode.TextDocument,
    webview: vscode.Webview,
    selections: Record<string, GroundTruth>,
  ): Promise<SyncPlan | null> {
    const panel = this.openPanels.get(panelKey);
    const report = panel?.lastDiscrepancyReport;
    if (!panel || !report) {
      this.post(webview, { type: 'error', payload: { message: COMPARE_GONE_MESSAGE } });
      return null;
    }
    // As the comparison knew them, whatever is compared next.
    const tables = panel.lastDiscrepancyTables;
    const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
    const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);

    // Parse domain info from the document (a v6 file names it `subjectArea`, #162)
    const raw = this.parseSubjectAreaDocument(document);
    const parsed = detectSubjectAreaFormat(raw) === 'v6' ? normaliseSubjectAreaDocument(raw) : raw;
    const plan = buildSyncPlan(report, selections, {
      manifest,
      ymlData,
      projectRoot: this.workspaceRoot,
      semanticDir: getErdStudioSetting('semanticDir', '.erd-studio'),
      domain: (parsed.domain as string | undefined) ?? '',
      layer: (parsed.layer as string | undefined) ?? '',
      // The CLI's lookups (diff): a new table goes where one created from this diagram goes.
      ...syncPlanLibraryLookups(this.tableLibraryService, {
        diagramFile: document.uri.fsPath,
        layerIds: new Set(this.layerService.getAllLayers().map((l) => l.id)),
        manifest,
        ymlData,
        tableIdOf: (name) => tables?.ids.get(name.toLowerCase()),
      }),
      dbtModelOf: (name) => tables?.dbtModels.get(name.toLowerCase()),
    });
    if (countSyncPlanActions(plan) === 0) {
      // Everything chosen is in a table whose file does not read: say so,
      // rather than that nothing differs.
      const unreadable = plan.unreadableTables ?? [];
      this.post(webview, {
        type: 'error',
        payload: {
          message: unreadable.length > 0
            ? `Nothing was changed: ${unreadable.join(', ')} could not be read. Fix the file, then compare again.`
            : COMPARE_NOTHING_TO_CHANGE_MESSAGE,
        },
      });
      return null;
    }
    return plan;
  }

  /**
   * Compare's Add, Use, Add all and Remove from your design: every difference
   * in `keys` settled the way dbt has it, as one edit and one undo step
   * (`planCompareEdit`), then the canvas's note with Undo. The redraw works
   * the comparison out again.
   */
  private async handleApplyCompareChanges(
    panelKey: string,
    document: vscode.TextDocument,
    webview: vscode.Webview,
    payload: ApplyCompareChangesMessage['payload'],
  ): Promise<void> {
    try {
      if (!this.isSubjectAreaV5(this.parseSubjectAreaDocument(document))) {
        this.post(webview, { type: 'error', payload: { message: COMPARE_NEEDS_LIBRARY_MESSAGE } });
        return;
      }
      const dbtModels = this.openPanels.get(panelKey)?.lastDiscrepancyTables?.dbtModels;
      const plan = await this.compareSyncPlan(panelKey, document, webview, Object.fromEntries(payload.keys.map((key) => [key, 'physical' as const])));
      if (!plan) return;
      const manifest = await this.manifestService.loadManifest(this.workspaceRoot);
      const ymlData = await this.ymlParserService.loadYmlData(this.workspaceRoot, undefined);
      const catalog = await this.loadCatalog();
      const dbt = dbtKeyIndexOf(ymlData, manifest);
      await this.warmLibraryForPlan('a change from Compare');

      const refs = this.diagramLibraryRefs(document);
      const toLibrary = (name: string): string => {
        const ref = refs ? refs.toLibrary(name) : name;
        // A JSON diagram names tables by name alone (owner decision F).
        if (!refs && this.schemaScoped() && !this.isDbmlDocument(document)) this.refuseSharedNameOnJsonDiagram(ref);
        return ref;
      };
      const seeds = new Map<string, SemanticTable | undefined>();
      const edit = compareEditOf(plan, toLibrary, (table, column) => {
        const found = dbtModels?.get(table.toLowerCase());
        const name = found === undefined ? table : found;
        if (name === null) return undefined;
        if (!seeds.has(name)) seeds.set(name, seedTableFromDbt(name, ymlData, manifest, catalog));
        return seeds.get(name)?.columns?.find((c) => sameName(c.name, column));
      });

      const library = this.libraryTables();
      const home = this.relationshipsInLibrary(library.models, document) ? 'library' : 'domain';
      const save: TableFileSave[] = [];
      let counts: CompareEditCounts | undefined;
      let steps: RelationshipWriteStep[] = [];
      const written = await this.applySubjectAreaEdit(
        document,
        (section) => {
          const held = (section.relationships ?? []) as Relationship[];
          const planned = planCompareEdit(edit, {
            home,
            models: library.models,
            domainRelationships: refs ? held.map((r) => relationshipEndsRenamed(r, refs.toLibrary)) : held,
            dbt,
          });
          if (!planned.ok) throw new EditRefused(planned.missingModel ? this.tableUnavailableMessage(planned.missingModel) : planned.error);
          ({ counts, steps } = planned);
          if (planned.changed.length === 0 && planned.domainRelationships === null) {
            throw new EditRefused(COMPARE_NOTHING_TO_CHANGE_MESSAGE);
          }
          if (planned.domainRelationships) {
            section.relationships = refs ? planned.domainRelationships.map((r) => relationshipEndsRenamed(r, refs.toDiagram)) : planned.domainRelationships;
          }
          save.push(...planned.changed.map((model) => library.save(model)));
        },
        { webview, stage: 'logical', errorLabel: 'Failed to change your design.', modelFiles: { save } },
      );
      if (!written || !counts) return;
      telemetry.feature('compareApplied');
      const message = compareEditMessage(payload.kind, counts, edit);
      if (message) {
        const removal: Removal = { id: ++this.lastRemovalId, steps: 1, files: [] };
        this.removals.set(panelKey, removal);
        this.post(webview, { type: 'itemsRemoved', payload: { id: removal.id, message, files: 0 } } satisfies ItemsRemovedMessage);
      }
      await yieldToEventLoop();
      const audit = this.auditRelationshipSteps({ steps, keyModels: undefined });
      if (steps.length > 0) telemetry.relationshipUsage(audit?.usage ?? []);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Change from Compare failed: ${message}`, err);
      recordHandlerFailure('compare', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to change your design', title: 'Changing the design from Compare' });
    }
  }

  /**
   * Write the request that asks an assistant to make the dbt side of `keys`
   * match the design, and show it, copy it, or hand it over: Copilot Chat
   * opens with it typed in and not sent, Claude Code runs the sync plan it is
   * given in a terminal after asking, any other assistant gets it by
   * clipboard.
   */
  private async handleRequestDbtChanges(
    panelKey: string,
    document: vscode.TextDocument,
    webview: vscode.Webview,
    { keys, to }: RequestDbtChangesMessage['payload'],
  ): Promise<void> {
    try {
      const plan = await this.compareSyncPlan(panelKey, document, webview, Object.fromEntries(keys.map((key) => [key, 'logical' as const])));
      if (!plan) return;
      const { text, changes } = buildCompareRequest(plan);
      if (to === 'read') {
        this.post(webview, { type: 'dbtRequest', payload: { to, text, changes } });
        return;
      }
      telemetry.feature('syncPlan');
      const notice = (message: string): void => {
        this.post(webview, { type: 'canvasNotice', payload: { message } } satisfies CanvasNoticeMessage);
      };
      if (to === 'claude') {
        telemetry.feature('launchClaude');
        if (!await this.launchClaudeWithPlan(plan)) return;
      } else {
        // On the clipboard for Copilot too: a chat that takes no text opens empty.
        await vscode.env.clipboard.writeText(text);
        if (to === 'copilot') {
          const outcome = await openCopilotChatWith(text);
          if (outcome === 'none' || outcome === 'failed') {
            // Only copied, so the panel must not say Copilot has it.
            notice('Copilot Chat could not be opened here. The request is copied: paste it into your assistant.');
            this.post(webview, { type: 'dbtRequest', payload: { to: 'copy', changes } });
            return;
          }
          if (outcome === 'openEmpty') notice('Copilot Chat is open. Paste the request into it, then send it.');
        } else {
          notice(to === 'copy' ? 'Copied the request.' : `Copied the request. Paste it into ${assistantInfo(to).name} to start.`);
        }
      }
      if (to !== 'copy') void this.context.globalState?.update(COMPARE_ASSISTANT_KEY, to);
      this.post(webview, { type: 'dbtRequest', payload: { to, changes } });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logHandlerFailure(`[SemanticEditorProvider] Writing the dbt request failed: ${message}`, err);
      recordHandlerFailure('compare', err);
      this.postHandlerFailure(webview, err, { label: 'Failed to write the request', title: 'Writing the request for your assistant' });
    }
  }

  /**
   * Launch Claude Code in a terminal to carry out `plan`, written to
   * `.sync-plan.json` for its sync guide. True once it was launched.
   *
   * The user is shown a modal that names the exact command before anything
   * runs. `--dangerously-skip-permissions` is only added when the
   * `erdStudio.claudeSync.skipPermissions` setting is enabled (default off),
   * because it lets Claude edit files in the workspace without asking.
   *
   * The prompt is Claude Code's initial-prompt argument (`claude "<prompt>"`,
   * built by `claudeTerminalLaunch`, the launcher Open Claude Code uses), never
   * text typed into its TUI after a delay: on a first run Claude Code shows
   * its folder-trust prompt with "No, exit" preselected, where typed text is
   * lost and its newline would confirm the highlighted option.
   */
  private async launchClaudeWithPlan(plan: SyncPlan): Promise<boolean> {
    const semanticDir = getErdStudioSetting('semanticDir', '.erd-studio');
    const skipPermissions = getErdStudioSetting<boolean>('claudeSync.skipPermissions', false) === true;
    const planPath = `${semanticDir}/.sync-plan.json`;
    const syncGuide = '.claude/skills/erd-studio/SYNC.md';
    const prompt = `Execute the erd-studio sync plan at ${planPath} using the erd-studio skill. Read ${syncGuide} for the action reference and follow the execution steps.`;

    // Without the AI helper files the prompt names a guide that isn't there,
    // and Claude Code goes looking for it across the disk. Offer the setup
    // instead of launching.
    if (!fs.existsSync(path.join(this.workspaceRoot, syncGuide))) {
      const SETUP = 'Set Up My AI Helper';
      const pick = await vscode.window.showWarningMessage(
        'Claude Code needs ERD Studio\'s AI helper files to change dbt for you.',
        { modal: true, detail: `${syncGuide} is missing. Set Up My AI Helper installs it (choose Claude Code). Then ask Claude Code again from Compare.` },
        SETUP,
      );
      if (pick === SETUP) {
        await vscode.commands.executeCommand('erdStudio.setupAiHelper');
      }
      return false;
    }

    const launch = claudeTerminalLaunch('claude', process.platform, {
      prompt,
      args: skipPermissions ? ['--dangerously-skip-permissions'] : [],
      venvDir: findVenvDir(this.workspaceRoot),
    });

    const detail = skipPermissions
      ? `Command: ${launch.display}\n\n` +
        'The --dangerously-skip-permissions flag lets Claude Code edit files in this workspace ' +
        'without asking for confirmation. Set "erdStudio.claudeSync.skipPermissions" to false to keep the permission prompts.'
      : `Command: ${launch.display}\n\n` +
        'Claude Code asks before editing files unless your own Claude Code settings allow edits. ' +
        'Enable "erdStudio.claudeSync.skipPermissions" in your user settings to run unattended with --dangerously-skip-permissions.';
    const LAUNCH = 'Open Claude Code';
    const choice = await vscode.window.showWarningMessage(
      'Open Claude Code in a terminal and ask it to update dbt?',
      { modal: true, detail },
      LAUNCH,
    );
    if (choice !== LAUNCH) {
      return false;
    }

    // Written directly, not by a WorkspaceEdit: a generated file for the
    // assistant, never part of the design or of Undo.
    const planFile = path.join(this.workspaceRoot, semanticDir, '.sync-plan.json');
    fs.mkdirSync(path.dirname(planFile), { recursive: true });
    fs.writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`, 'utf-8');

    if (launch.kind === 'process') {
      vscode.window.createTerminal({
        name: 'ERD Studio Sync', cwd: this.workspaceRoot, shellPath: launch.shellPath, shellArgs: launch.shellArgs, env: launch.env,
      }).show();
      return true;
    }
    const terminal = vscode.window.createTerminal({
      name: 'ERD Studio Sync',
      cwd: this.workspaceRoot,
    });
    terminal.show();
    terminal.sendText(launch.line);
    return true;
  }

  /**
   * Give `webview` a new canvas page. Returns true when it is the static
   * "ERD Studio was updated" page, which has no script and can never say
   * ready (#442).
   */
  private drawPage(webview: vscode.Webview): boolean {
    const updated = !fs.existsSync(this.webviewScriptOnDisk().fsPath);
    webview.html = updated ? this.updatedPageHtml(webview) : this.getHtmlForWebview(webview);
    return updated;
  }

  private webviewScriptOnDisk(): vscode.Uri {
    return vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.js');
  }

  /**
   * Worst case: an extension update removed the previous version's directory
   * before this panel was reattached. The cached <script src> would 404 and
   * leave a blank canvas with no JS to surface the problem. A static page says
   * so, and the host offers Reload Window beside it (#442).
   */
  private updatedPageHtml(webview: vscode.Webview): string {
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>ERD Studio</title>
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline';">
</head>
<body style="font-family: var(--vscode-font-family, sans-serif); padding: 24px; color: var(--vscode-foreground);">
  <h2 style="margin-top: 0;">ERD Studio was updated</h2>
  <p>This canvas can't render until the window reloads to pick up the new extension files.</p>
  <p>Press <strong>Reload Window</strong> in the notification, or run <strong>Developer: Reload Window</strong> from the Command Palette (⌘⇧P / Ctrl+Shift+P).</p>
</body>
</html>`;
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const scriptOnDisk = this.webviewScriptOnDisk();
    if (!fs.existsSync(scriptOnDisk.fsPath)) return this.updatedPageHtml(webview);

    const scriptUri = webview.asWebviewUri(scriptOnDisk);
    // The layout worker's code (`__ELK_WORKER_CODE__`), shared with the draft
    // page. Before the bundle, so a first layout never finds it missing.
    const elkWorkerUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'elkWorker.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.css'),
    );
    // The loading screen's first state (webview/components/LoadingScreen: the
    // spinner alone, its lines held in place unseen), byte for byte what React
    // first draws, so it shows while the script bundle loads and runs and
    // React takes it over without a flash (`loadingScreenMarkup.test.tsx`).
    // Styled by webview.css alone: no inline style, no script.
    const loadingMarkup = '<div class="editor-message loading-screen loading-screen--quiet"><div class="loading-screen__main"><span class="editor-message__spinner" aria-hidden="true"></span><div class="loading-screen__lines" role="status" aria-live="polite"><p class="loading-screen__title">Loading diagram…</p><p class="loading-screen__step"></p></div><div class="loading-screen__more"><div class="loading-screen__bar-slot"></div><p class="loading-screen__elapsed"></p><p class="loading-screen__patience" aria-live="polite"></p></div></div></div>';

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none';
      script-src ${webview.cspSource} 'nonce-${nonce}';
      style-src ${webview.cspSource} 'unsafe-inline';
      img-src ${webview.cspSource} data: blob:;
      font-src ${webview.cspSource};
      connect-src ${webview.cspSource};
      worker-src blob:;">
  <title>ERD Studio Diagram</title>
  <link rel="stylesheet" href="${styleUri}">
</head>
<body>
  <div id="root">${loadingMarkup}</div>
  <script nonce="${nonce}" src="${elkWorkerUri}"></script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/** Bytes of the file at `filePath`, or 0 when it cannot be read. */
function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function isTypedMessage(value: unknown): value is { type: string } {
  return typeof value === 'object' && value !== null && 'type' in value && typeof (value as Record<string, unknown>).type === 'string';
}
