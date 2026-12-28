import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { holdCommands, registerCommand, releaseHeldCommands, resetHeldCommands } from './commands/heldCommands';

import { SubjectAreaService, renameSubjectAreaInRaw, subjectAreaTableNames } from './services/domainService';
import { LayerService, LayersFileUnreadableError, NEW_PROJECT_LAYERS_WITHOUT_DBT, reservedLayerNameMessage } from './services/layerService';
import { removedSubjectAreaPaths } from './services/removedSubjectAreas';
import { WRITTEN_SCHEMA_VERSION, detectSubjectAreaFormat, getRawSubjectAreaTableNames, type SubjectAreaSummary, type Layer, type Stage, type UnifiedSubjectArea, type StageData } from './types/semantic';
import { ManifestService, type ManifestLoadFailure } from './services/manifestService';
import { TemplateService } from './services/templateService';
import { DIAGRAMS_DROP_MIME_TYPES, LAYER_DRAG_MIME_TYPE, SubjectAreaTreeProvider, type TreeElement } from './providers/DomainTreeProvider';
import { DeferredTreeDataProvider } from './providers/deferredTreeDataProvider';
import { DBML_CONVERSION_DECLINED_KEY, DBML_OFFER_CONVERT_SETTING, SemanticEditorProvider } from './providers/SemanticEditorProvider';
import { cachedRelationshipsCount, SemanticFileDecorationProvider } from './providers/SemanticFileDecorationProvider';
import { DiagramMembers } from './services/diagramMembers';
import { CodeOwnersReader } from './services/codeOwners';
import { tableHomesById, tableHomesOf, type TableHome } from './services/tableHomes';
import { tableUsageOf, type TableUsageKeys } from './services/sidebarTables';
import { tablesOfTreeDrop } from './services/tableDrop';
import { distinctTableCount } from './services/tableLibraryIndex';
import { FileWatcherService, classifyWatchedSemanticPath } from './watchers/FileWatcherService';
import { OutsideChangeRecorder, type OutsideChangeKind } from './services/outsideChange';
import {
  GIT_API_WAIT_MS,
  MODEL_REPO_DAY_KEY,
  MODEL_REPO_DELAY_MS,
  SHARED_MODEL_DECIDED_KEY,
  detectModelRepo,
  isSharedModelArrival,
  modelRepoCheckDue,
  modelRepoFeatures,
} from './services/modelShareTelemetry';
import { askGitExtension } from './services/gitExtensionApi';
import { HarnessService, HARNESS_TARGETS, HARNESS_VERSION, extractHarnessVersion, recommendedHookAssistants, type HarnessInstallResult, type HarnessTarget } from './services/harnessService';
import { SelectorsService, type WrittenSelector } from './services/selectorsService';
import { LegacyTagCleanupService } from './services/legacyTagCleanupService';
import { TABLES_DIR, TableLibraryService } from './services/logicalModelService';
import { detectLegacyDbmlTree, legacyDbmlTreeMessage } from './services/legacyDbmlTree';
import { LibraryWarmUp } from './services/libraryWarmUp';
import { projectStorageOf } from './services/projectStorage';
import type { ProjectStorage, TableId } from '@erd-studio/core';
import { ownWrites } from './services/ownWriteTracker';
import { ownFileOperations } from './services/ownFileOperations';
import { MigrationFailed, MigrationService, migrateLegacySemanticDir } from './services/migrationService';
import {
  DRAW_FROM_DBT_NEEDS_DBT_MESSAGE,
  firstOpenFolder,
  hasErdStudioData,
  hostSearchCannotChangeRoot,
  resolveDbtProject,
  samePath,
  withHostCandidates,
  type DbtProjectResolution,
} from './services/projectDiscovery';
import { YmlParserService, emptyYmlData } from './services/ymlParserService';
import { dbtKeyIndexOf } from './services/stageDisplay';
import { CatalogService } from './services/catalogService';
import { erdStudioSettingSource, getErdStudioSetting } from './services/configService';
import { LAYER_DEFINITION, WHICH_LAYER_FOR_DIAGRAM, defaultDiagramLayer } from './services/layerWording';
import { manifestDisplayPath, readDbtProjectConfig, resolveManifestPath, type DbtProjectConfig } from './services/dbtProjectConfig';
import { detectPhysicalTooling, toolingExclude, type ToolingProbe } from './services/physicalTooling';
import { DBT_SEARCH_EXCLUDE_GLOB, hasDbtProjectFile, sortDbtCandidates } from './services/dbtProjectSearch';
import { pathKey } from './services/pathKey';
import { getLastDbtParseLaunchAt, RUN_DBT_PARSE_ACTION, runDbtParse } from './commands/runDbtParse';
import { workspaceFolderOf } from './commands/dbtCandidate';
import { openPhysicalCanvas, setDbtRunHost } from './commands/dbtRunHost';
import { disposeDbtRuns, isDbtRunActiveOrRecent } from './commands/dbtTerminal';
import {
  manifestAppearanceFeature,
  manifestMissingReasons,
  type ManifestMissingReason,
  type ManifestMissingReasonDeps,
} from './services/manifestMissingReasons';
import { TableLibraryTreeProvider, tableOwnerOf, type TableLibraryNode, type TableLibraryTableNode } from './providers/ModelLibraryTreeProvider';
import { TableLibraryDragController, tablesOfDraggedRows } from './providers/tableLibraryDrag';
import { describeOrganizePlan, planOrganizeByLayer, type SubjectAreaTableUsage } from './services/modelLibraryOrganizer';
import { describeDuplicateFix, duplicateNamePrefix, duplicateNamePrompt, planDuplicateFix, repointSubjectAreaTable, suggestDuplicateName, type SubjectAreaReference } from './services/duplicateModelResolver';
import { validateNewDbmlTableName, validateTableName } from './providers/payloadValidation';
import { AUTO_DETECT_COLORS, RELATIONSHIPS_DIR, SubjectAreaFileError, dbmlTablePath, diagramFilePath, isDbmlLayerName, isReservedLayerName, normaliseSubjectAreaDocument, parseTableText, subjectAreaStorageOf, tableIdKey, toTableNamingDocument } from '@erd-studio/core';
import { parseTableDbml } from '@erd-studio/core/dbml';
import { rewriteJsonScalars } from './services/minimalEdits';
import { migrateToTableNaming, planProjectNamingMigration } from './commands/migrateNaming';
import { convertProjectToDbml, dbmlConversionGoesNowhere } from './commands/convertProjectToDbml';
import { slugFromName, validateTypedDiagramName } from './commands/diagramName';
import { countDbmlConversionCandidates } from './services/dbmlConversionFiles';
import { CONVERT_NOTICE_BUTTON, convertNoticeMessage, convertOfferApplies, convertRowShows, type ConvertOfferState } from './services/convertOffer';
import { RefreshGate } from './services/refreshGate';
import { projectNamingOf } from './services/projectNaming';
import { SUBJECT_AREA_EDITOR_VIEW_TYPE, activeSubjectAreaCanvasPath, diagramViewColumn, hasOpenSubjectAreaCanvas, openDiagramPaths, saveAllAndReload } from './services/recoveryService';
import { watchMissedCanvasDrops } from './providers/missedCanvasDrop';
import { openFixedLink, submitFeedback } from './services/feedbackService';
import { clearFeedbackApiKey, setFeedbackApiKey } from './services/feedbackAnalysisService';
import { ReportTrackingService } from './services/reportTrackingService';
import { TelemetryService, majorUpdateRecorded, notePendingUpdate, telemetry } from './services/telemetryService';
import { startKnownFixes } from './services/knownFixesService';
import type { TelemetryErrorCode, TelemetryFeature } from './services/telemetryPayload';
import { saveFailureCodes, tableFileErrorCode, type SaveFailure } from './services/telemetryPayload';
import {
  REFRESH_FAILED,
  SLOW_ACTIVATION_MS,
  activationFailureCodes,
  dbtSearchFailureCodes,
  harnessFailureKeys,
  loggedErrorCodes,
  projectPathInvalidDetailCodes,
  slowActivationFeature,
  startLookFoldersFeature,
  type ActivationPhase,
  type DbtSearchResult,
  type RefreshKind,
} from './services/runtimeTelemetry';
import { setErrorHook } from './services/logger';
import { tableFileDetailCode, tableFileNoTableFeature } from './services/telemetryCanvas';
import { notifyTableFileError, openTableFileAt, shouldWarnAboutTableFile, showRefusedWrite } from './commands/openModelFile';
import { isRefusedWrite } from './services/newSubjectAreaWriter';
import { nearestExisting, showCommandFailure } from './commands/commandFailure';
import {
  ADD_LAYER_BUTTON,
  CHOOSE_ANOTHER_NAME_BUTTON,
  NO_LAYERS_MESSAGE,
  OPEN_FILE_BUTTON,
  OPEN_GITHUB_ISSUES_BUTTON,
  OPEN_IT_BUTTON,
  RELOAD_WINDOW_BUTTON,
  SAVE_ALL_BUTTON,
  SEND_FEEDBACK_BUTTON,
  TRY_AGAIN_BUTTON,
  classifyWriteFailure,
  diagramNameTakenMessage,
  feedbackPrefill,
  oursMessage,
  PROJECT_PATH_WARN_OFF_BUTTON,
  projectPathInvalidMessage,
  reportNotOpenedMessage,
  showErrorWithActions,
} from './services/commandErrors';
import {
  REFRESH_MANIFEST_TITLE,
  RUN_DBT_PARSE_BUTTON,
  SHOW_MODIFIED_FILES_BUTTON,
  SHOW_SKIPPED_FILES_BUTTON,
  STRIP_LEGACY_TAGS_TITLE,
  manifestStaleNotice,
  manifestTimeoutFeedbackPrefill,
  skippedFileItems,
  stripTagsSummary,
  type MaintenanceNotice,
} from './services/dbtMaintenanceMessages';
import {
  MANIFEST_RETRY_FAILED_MESSAGE,
  MANIFEST_STILL_WRITING_MESSAGE,
  MIGRATE_AGAIN_BUTTON,
  MIGRATE_V5_TITLE,
  describeMigrationResult,
  migrationFailedMessage,
  moveRefusedMessage,
} from './services/migrationMessages';
import {
  NEW_DIAGRAM_TITLE,
  RENAME_DIAGRAM_TITLE,
  SHOW_FOLDER_BUTTON,
  SELECTORS_TITLE,
  SET_UP_TITLE,
  deleteFailure,
  editNotAppliedError,
  knownCauseOrOurs,
  layerGone,
  layersFailure,
  renameReadFailure,
  renameRefused,
  unsavedSaveFailure,
  writeFailure,
  type CommandFailure,
} from './services/diagramCommandErrors';
import {
  INSTALL_HELPERS_TITLE,
  UPDATE_HELPERS_TITLE,
  harnessAttempt,
  harnessFailureNotice,
  type HarnessFailureNotice,
  type HarnessVerb,
} from './services/harnessFailureMessages';
import type { MyReportNode } from './providers/MyReportsTreeProvider';
import { HelpTreeProvider } from './providers/HelpTreeProvider';
import { RelationshipsTreeProvider, type RelationshipsGrouping, type RelationshipsNode } from './providers/RelationshipsTreeProvider';
import { registerSidebarFilters } from './providers/sidebarFilter';
import { registerRowDetails } from './providers/rowDetails';
import { installContextKeyRecorder } from './providers/glassSidebar/contextKeys';
import { DbtLookNotice } from './services/dbtLookNotice';
import { FOCUS_GLASS_SEARCH_COMMAND, TOGGLE_GLASS_SIDEBAR_COMMAND, glassSidebarEnabled, registerGlassSidebar } from './providers/glassSidebar/GlassSidebarProvider';
import { diagramsShowing, openInDiagram, openRelationshipSource, openTableFile, type RelationshipsViewDeps } from './commands/relationshipsView';
import { PendingOpens, RowActivations, diagramTheClickChooses, openDiagramFile, rowActivationKey } from './commands/sidebarRowClick';
import {
  ADD_TO_DIAGRAM_COMMAND,
  ADD_TO_OPEN_DIAGRAM_COMMAND,
  GO_TO_TABLE_COMMAND,
  REVEAL_IN_TABLE_LIBRARY_COMMAND,
  addToDiagramCommand,
  goToTableCommand,
  tableRowsFromTreeArgs,
  type AddToDiagramDeps,
  type GoToTableDeps,
  type TableDetails,
} from './commands/goToTable';
import { GITHUB_NEW_ISSUE_URL, type FeedbackKind } from './types/feedback';
import { CliLauncherService, type CliLauncherOptions } from './services/cliLauncherService';
import {
  GettingStartedPanel,
  detectAiAssistants,
  detectClaude,
  keepMineInstalls,
  openClaudeCode,
  openCopilotChat,
  runSetupAiHelper,
  SETUP_CANCELLED_MESSAGE,
  TRY_SAMPLE_COMMAND,
  trySampleProject,
  computeProjectSummary,
  type GettingStartedDeps,
} from './providers/GettingStartedPanel';
import { listDraftModels } from './services/dbtDraft';
import { readManifestMtime } from './services/manifestStaleness';
import { UPGRADE_NOTICE_MESSAGE, deriveAiHelperState, promptFor, SETUP_PROMPT, type GettingStartedStatus } from './types/gettingStarted';
import { assistantInfo } from './types/aiAssistants';
import { DRAW_FROM_DBT_COMMAND, drawFromDbt, type DbtDraftOptions, type DrawFromDbtDeps } from './commands/drawFromDbt';
import { IMPORT_DBML_COMMAND, importDbml, quickImportDbml, type ImportDbmlDeps, type ImportDraftOptions } from './commands/importDbml';
import { OPEN_EXAMPLE_DIAGRAM_COMMAND } from './commands/openExampleDiagram';
import {
  IMPORT_MODEL_COMMAND,
  QUICK_IMPORT_LOOK_AGE_MS,
  folderStartLook,
  runImportModel,
  vscodeFindImportDbmlFile,
  vscodeImportModelDeps,
} from './commands/importModel';
import { FolderLooks } from './services/folderLook';
import { IMPORT_SQL_DDL_COMMAND, importSqlDdl, quickImportSqlDdl, sqlImportTimeLimitMs, type ImportSqlDdlDeps } from './commands/importSqlDdl';
import { sqlDialectOfImportArg } from './services/sqlDdlImport';
import { importGuideSourceOfImportArg } from './services/importOutcomeTelemetry';
import {
  IMPORT_GUIDE_COMMAND,
  IMPORT_GUIDE_OPENED_FEATURE,
  IMPORT_GUIDE_SURFACE_FEATURES,
  parseImportGuideArgs,
  type ImportGuideContext,
} from './services/importGuide';
import { ImportGuidePanel } from './providers/ImportGuidePanel';
import { IMPORT_SEMANTIC_MODEL_COMMAND, importSemanticModel, quickImportSemanticModel, type ImportSemanticModelDeps } from './commands/importSemanticModel';
import { SHOW_IMPORT_REPORT_COMMAND, showImportReport } from './commands/showImportReport';
import { recordStartSuggested, runStart } from './commands/start';
import { OPEN_EXAMPLE_PROJECT_COMMAND, openExampleDraft } from './commands/openExampleProject';
import { PENDING_EXAMPLE_OPEN_KEY, takePendingExample } from './services/exampleProjects';
import { START_COMMAND, START_INTENT_CONTEXT_KEY, START_PICK_PLACEHOLDER, START_PICK_TITLE, TOUR_LABEL, isQuickImportArg, startDraftTriggerOf, type StartContext, type StartIntent } from './types/startActions';
import { createDraftPreview } from './providers/DraftPreviewPanel';
import { DraftGeneration, draftPreviewEvents, trackedDraftPreview } from './providers/draftWiring';
import { DRAFT_DROP_FEATURES, STORAGE_FEATURES, draftUnavailableFeature, type DraftDropReason } from './services/importTelemetry';
import { OnboardingGuide, guideDefersPrompt } from './providers/guideWiring';
import { GUIDE_RERUN_STATUS_MS, GUIDE_STATE_KEY, SHOW_ME_AROUND_COMMAND, SHOW_ME_AROUND_LABEL, isGuideStatus } from './types/onboardingGuide';
import { DRAFT_AFTER_OPEN_FOLDER_KEY, EXAMPLE_DRAFT_SHOWN_KEY, autoDraftDue, draftAfterOpenFolderDue, draftAfterOpenFolderShows, draftSourceForIntent, walkthroughAutoOpens, type AutoDraft, type DraftAfterOpenFolder } from './services/draftTriggers';
import type { Draft, DraftPreview, DraftTrigger } from './types/draft';
import { StartIntentTracker } from './commands/startIntent';
import { EXPORT_DIAGRAM_COMMAND, exportDiagramCommand } from './commands/exportDiagram';
import { CUSTOMISE_FIELDS_COMMAND, customiseFields } from './commands/customiseFields';
import { SUGGEST_RELATIONSHIPS_COMMAND } from './providers/suggestRelationshipsFlow';
import { EXPORT_ALL_DIAGRAMS_COMMAND, exportAllDiagramsCommand } from './commands/exportAllDiagrams';
import { exportSubjectAreaFile, exportSubjectAreaFiles } from './services/diagramExport';
import { moveRelationshipsToLibrary } from './commands/moveRelationshipsToLibrary';
import { newDbmlSubjectAreaText, planDbmlDuplicateRename, planDbmlSubjectAreaRename, planDbmlTableMoves } from './commands/dbmlLifecycle';
import { MOVE_DIAGRAM_COMMAND, MOVE_TABLE_COMMAND, moveDiagramCommand, moveTableCommand, type MoveDbmlDeps } from './commands/moveDbml';
import { NEW_SCHEMA_COMMAND, NEW_TABLE_COMMAND, newSchemaCommand, newTableCommand, type NewTableDeps } from './commands/newTable';
import { declaredNameState, onDbmlFilesRenamed, type ExplorerMoveDeps } from './commands/explorerMoves';
import { semanticReadmeCreate } from './services/semanticReadme';
import { applyFileWrites } from './providers/applyFileWrites';
import { UnsavedFilesRefused, type FileWrite } from './services/fileWrites';
import { isTheirsToFix, tableFileDeleteFailure, tableFileDeleteRefused, tableFilesPartlyDeleted } from './services/tableFileDeleteErrors';
import { isErdStudioSaving, saveDocumentByUri } from './providers/documentSave';
import { dirtyFiles, openOrDiskText } from './providers/dirtyDocuments';
import { log, elapsedMs, setLogSink, setLogLevel, createLogger, type LogLevel } from './services/logger';
import { startHostLagMonitor } from './services/hostLag';
import { diskSpeedLine, timedSync } from './services/trace';
import { registerDbmlFormatting } from './providers/dbmlFormattingProvider';
import { dbmlFileIcon } from './providers/dbmlFileKinds';
import { guardDbmlLanguages } from './providers/dbmlLanguageGuard';
import { LOG_CHANNEL_NAME, SHOW_LOGS_BUTTON, SHOW_LOGS_COMMAND } from './services/showLogs';
import { selectorNameGaps, selectorNameGapsNote, type SelectorNameGap } from './services/dbtCommand';
import { pickActivationPrompt, SessionPromptGate, type SessionPromptKind } from './services/activationPrompts';
import {
  MAJOR_NOTICE_NOT_NOW,
  MARKDOWN_PREVIEW_COMMAND,
  WHATS_NEW_FILE,
  WHATS_NEW_LABEL,
  majorNoticeDue,
  majorUpdateNoticeMessage,
  markMajorNoticeShown,
  noteMajorUpdate,
} from './services/majorUpdateNotice';
import {
  OPEN_SETTINGS_BUTTON,
  START_SUGGESTIONS_OFF_CONTEXT_KEY,
  START_SUGGESTIONS_OFF_MESSAGE,
  START_SUGGESTIONS_ON_MESSAGE,
  START_SUGGESTIONS_SETTING,
  START_SUGGESTIONS_SETTING_OFF_MESSAGE,
  UNDO_BUTTON,
  START_SUGGESTION_MACHINE_KEY,
  START_SUGGESTION_STATE_KEY,
  START_SUGGESTIONS_UNDO_ARG,
  TURN_OFF_START_SUGGESTIONS_COMMAND,
  TURN_ON_START_SUGGESTIONS_COMMAND,
  dbtProjectAboveOpenFolders,
  isStartSuggestionsUndo,
  readStartSuggestionMachine,
  readStartSuggestionState,
  runStartSuggestion,
  startSuggestionDue,
  startSuggestionsOff,
  type StartSuggestionMachine,
  type StartSuggestionState,
} from './services/startSuggestion';

/**
 * globalState key for the last extension version this host activated under.
 * If activation sees a different version stored here, the previous extension
 * host was torn down by an update — any open domain canvas is now orphaned
 * and the only reliable recovery is a window reload.
 */
const LAST_ACTIVATED_VERSION_KEY = 'lastActivatedVersion';

/**
 * workspaceState key set once the harness install QuickPick has been offered
 * for a workspace with no harness files, so it is not shown on every activation.
 */
const HARNESS_INSTALL_PROMPTED_KEY = 'erdStudio.harnessInstallPrompted';

/**
 * How long after activation the background read of the table library starts
 * (`LibraryWarmUp`): after the views' first render and a restored canvas's
 * first load, which it would otherwise compete with.
 */
const LIBRARY_WARM_UP_DELAY_MS = 1500;

/**
 * globalState: the Welcome panel has been opened automatically (or the
 * upgrade notice shown) on this machine. Once per user, never per workspace.
 */
export const GETTING_STARTED_SHOWN_KEY = 'erdStudio.gettingStartedShown';

/**
 * globalState: a fresh install (no `lastActivatedVersion`) is still owed the
 * Welcome panel. Set at the very top of activate() — before the no-project
 * early return — because the panel only auto-opens in a dbt project, and by
 * the time the user opens one `lastActivatedVersion` is already stored, so
 * that activation would otherwise look like an upgrade.
 */
export const GETTING_STARTED_PENDING_KEY = 'erdStudio.gettingStartedPending';

/**
 * Set as activation starts. The walkthrough's `when` is
 * `workspaceFolderCount == 0 || erdStudio.activated`: VS Code opens an
 * extension's walkthrough the moment it is installed from the Marketplace
 * (`workbench.welcomePage.walkthroughs.openOnInstall`) only when its `when`
 * holds, so in a folder it no longer opens on install beside the start
 * suggestion (two interruptions in the first minute; Draft-first §3.4: the
 * walkthrough opens by itself only with no folder open). It is listed (the
 * Welcome page, Welcome: Open Walkthrough…) once ERD Studio has activated.
 */
export const WALKTHROUGH_READY_CONTEXT_KEY = 'erdStudio.activated';

/**
 * globalState: the Welcome panel has already opened once in a window with no
 * dbt project. It does not clear the pending flag — the panel still opens
 * once more in the first dbt project, where its setup steps can actually run
 * (typically the sample project the no-project panel offered).
 */
export const GETTING_STARTED_NO_PROJECT_SHOWN_KEY = 'erdStudio.gettingStartedShownNoProject';

/**
 * The contributed walkthrough (package.json `contributes.walkthroughs`), as
 * `workbench.action.openWalkthrough` names it: `<publisher>.<name>#<id>`.
 */
export const WALKTHROUGH_ID = 'liamwynne.erd-studio#erdStudio.getStarted';

/**
 * workspaceState: the one-time "This project has N ERD Studio diagrams"
 * notice has been shown in this workspace.
 */
export const DIAGRAMS_NUDGE_SHOWN_KEY = 'erdStudio.diagramsNudgeShown';

/** Status bar item id (also the id users see in "Hide 'ERD Studio diagrams'"). */
export const DIAGRAMS_STATUS_ID = 'erdStudio.diagrams';

/**
 * Open the Get Started walkthrough. A host without the command (a fork, an
 * older build) gets the Welcome panel instead.
 */
async function openWalkthrough(fallback: () => void): Promise<void> {
  try {
    await vscode.commands.executeCommand('workbench.action.openWalkthrough', WALKTHROUGH_ID, false);
    telemetry.feature('walkthroughOpened');
  } catch (err) {
    telemetry.error('walkthroughFailed');
    log.warn('[ERD Studio] Could not open the walkthrough, showing the Welcome panel instead:', err);
    fallback();
  }
}

/**
 * The major update notice's What's New: the changelog that ships inside the
 * extension (`WHATS_NEW_FILE` under `extensionUri`, never a URL), in VS
 * Code's Markdown preview. A host without the preview command (the built-in
 * Markdown extension switched off, a fork without it) gets the file as text.
 */
async function openWhatsNew(extensionUri: vscode.Uri): Promise<void> {
  const changelog = vscode.Uri.joinPath(extensionUri, WHATS_NEW_FILE);
  try {
    await vscode.commands.executeCommand(MARKDOWN_PREVIEW_COMMAND, changelog);
  } catch (err) {
    log.info(`No Markdown preview for What's New (${err instanceof Error ? err.name : 'error'}): opening the changelog as text`);
    await vscode.window.showTextDocument(changelog, { preview: true });
  }
}

/**
 * One automatic open per extension host, even if activation runs twice. Two
 * windows are two hosts; that race is accepted (both may open the panel once).
 */
let gettingStartedAutoOpened = false;

/**
 * The one activation-time prompt of this window session (one extension
 * host): activation and the canvas's project-wide offers claim it, the first
 * claim wins and the rest wait for the next window
 * (`src/services/activationPrompts.ts`).
 */
const sessionPrompts = new SessionPromptGate();

/** Tests run activate() many times in one module instance. */
export function _resetFirstRunGuardForTests(): void {
  gettingStartedAutoOpened = false;
  unusedDbtProjectNoted = false;
  sessionPrompts.reset();
}

export { findDbtProjectCandidates, hasErdStudioData, resolveDbtProjectRoot } from './services/projectDiscovery';

/** workspaceState: how the Relationships view groups its rows, `table` (the default) or `file`. */
const RELATIONSHIPS_GROUPING_KEY = 'erdStudio.relationshipsGrouping';

/**
 * workspaceState: the dbt project picked with **Select dbt Project…** (#82).
 * Per machine and never in a settings file — a personal choice must not land
 * in a `.code-workspace` or `.vscode/settings.json` a team commits.
 * `erdStudio.projectPath` stays the shareable, explicit override.
 */
export const SELECTED_PROJECT_KEY = 'erdStudio.selectedProjectRoot';

/** Filesystem paths of the open workspace folders, in workspace order. */
function workspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
}

/**
 * Resolve the project for this window: `erdStudio.projectPath`, then the
 * picked project, then dbt auto-detection, then (logical-only) the first
 * folder holding ERD data, then the first folder. See `resolveDbtProject`.
 * `below`: the dbt projects below the open folders, from the window's shared
 * look ({@link dbtProjectsBelowFolders}); always given, so the extension
 * never makes `resolveDbtProject`'s own synchronous walk (#347).
 * `hostCandidates`: the host's own search for dbt_project.yml
 * ({@link findHostDbtProjects}), merged with them.
 */
function resolveWorkspaceProject(
  context: vscode.ExtensionContext,
  found: { below: readonly string[]; hostCandidates?: readonly string[] },
): DbtProjectResolution {
  return resolveDbtProject(workspaceFolderPaths(), { ...workspaceProjectChoice(context), hostCandidates: found.hostCandidates, below: found.below });
}

/**
 * The window's shared looks at its folders (`src/services/folderLook.ts`,
 * #347): git's index first, then one bounded walk, read by activation's dbt
 * project search, the start screen, Import… and the quick imports. Set by
 * `activate`, cleared when the extension is disposed.
 */
let folderLooks: FolderLooks | undefined;

/**
 * The sidebar's status for the look activation waits on, and the notice of
 * a look that stopped early (#357). Set by `activate`, so a failed
 * activation can take what it shows away.
 */
let dbtLookNotice: DbtLookNotice | undefined;
/** Set once the user dismissed that notice in this workspace: it does not come back on later starts. */
export const DBT_LOOK_NOTICE_DISMISSED_KEY = 'erdStudio.dbtLookNoticeDismissed';
/**
 * dbt projects a longer look found (Look for Longer, #357) that the window's
 * ordinary look does not reach: kept for the session, so Select dbt Project…
 * and the count of the workspace's projects still see them.
 */
let dbtProjectsFoundLater: string[] = [];

/**
 * The dbt projects below the open folders, from the window's shared look:
 * the tracked ones git's index lists and the ones the walk meets, as deep as
 * the dbt project walk has always gone. Asynchronous: the extension host is
 * never held. Empty before activation and when the look fails.
 */
async function dbtProjectsBelowFolders(): Promise<string[]> {
  const looks = folderLooks;
  if (!looks) return [];
  try {
    const below = await looks.dbtProjectsBelow(workspaceFolderPaths());
    // What a longer look found stays known while it is still a dbt project.
    const later = dbtProjectsFoundLater.filter((dir) => hasDbtProjectFile(dir));
    return later.length === 0 ? below : [...below, ...later.filter((dir) => !below.some((b) => pathKey(b) === pathKey(dir)))];
  } catch (err) {
    log.warn('[ERD Studio] Looking for dbt projects below the open folders failed:', err);
    return [];
  }
}

/** The user's own say in the project: `erdStudio.projectPath`, the picked project, and where ERD data lives. */
function workspaceProjectChoice(context: vscode.ExtensionContext): { projectPath: string; picked: string | undefined; semanticDir: string } {
  return {
    projectPath: getErdStudioSetting('projectPath', ''),
    picked: context.workspaceState.get<string>(SELECTED_PROJECT_KEY),
    semanticDir: getErdStudioSetting('semanticDir', '.erd-studio'),
  };
}

/**
 * How long activation waits for the host's dbt_project.yml search before the
 * look alone decides. The search runs beside the look (#347), so this is the
 * most it can add, not a wait before the look starts.
 */
export const ACTIVATION_DBT_SEARCH_MS = 1000;
/**
 * When the host's search cannot change the project that opens, the look for
 * the projects below it (which only reveals Select dbt Project) starts this
 * long after activation, out of its way.
 */
export const LATE_DBT_LOOK_DELAY_MS = 1500;
/** At most this many dbt projects are listed by the host's search. */
const HOST_DBT_SEARCH_MAX = 50;

/**
 * The folders holding dbt_project.yml by the host's own search
 * (`workspace.findFiles`: every depth, hidden folders, symbolic links, as
 * the `workspaceContains` activation event looks), skipping the folders the
 * walk skips (`DBT_SEARCH_EXCLUDE_GLOB`), shallowest first. No `paths` when
 * it does not answer within `timeoutMs` (`timeout`) or fails (`error`): the
 * walk alone decides. The outcome is for usage telemetry (B4), and a failure
 * says which step failed (#304): `rejected` (findFiles rejected), `sort`
 * (reading or sorting what it returned threw) or `threw` (findFiles threw
 * before returning a promise). Nothing is recorded here: a rejection that
 * arrives after the timeout (the `finally` cancels the search) is ignored.
 */
export async function findHostDbtProjects(timeoutMs: number): Promise<DbtSearchResult> {
  const folders = workspaceFolderPaths();
  if (folders.length === 0) return { paths: [], outcome: 'ok' };
  const source = new vscode.CancellationTokenSource();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const search = Promise.resolve(vscode.workspace.findFiles('**/dbt_project.yml', DBT_SEARCH_EXCLUDE_GLOB, HOST_DBT_SEARCH_MAX, source.token))
      .then(
        (uris): DbtSearchResult => {
          try {
            return { paths: sortDbtCandidates((uris ?? []).map((u) => u.fsPath), folders), outcome: 'ok' };
          } catch {
            return { outcome: 'error', reason: 'sort' };
          }
        },
        (): DbtSearchResult => ({ outcome: 'error', reason: 'rejected' }),
      );
    const timedOut = new Promise<DbtSearchResult>((resolve) => { timer = setTimeout(() => resolve({ outcome: 'timeout' }), timeoutMs); });
    return await Promise.race([search, timedOut]);
  } catch {
    return { outcome: 'error', reason: 'threw' };
  } finally {
    if (timer) clearTimeout(timer);
    source.cancel();
    source.dispose();
  }
}

/** The one log line (per window) for a dbt project this window does not use. */
let unusedDbtProjectNoted = false;

/**
 * Never miss a dbt project silently: the window opened `root` without dbt,
 * yet a dbt_project.yml exists (`found`, from `seenBy`). One log line saying
 * where and why, and the `dbtProjectUnused` presence flag; no prompt (the
 * window's one prompt belongs to the start screen).
 */
function noteUnusedDbtProject(root: string, found: string | undefined, seenBy: 'discovery' | 'setting' | 'search' | 'look' | 'tooling'): void {
  telemetry.featureOnce('dbtProjectUnused');
  if (unusedDbtProjectNoted) return;
  unusedDbtProjectNoted = true;
  const why = seenBy === 'setting'
    ? 'erdStudio.projectPath names a folder without dbt_project.yml'
    : 'it was found after this window had opened';
  log.info(
    `ERD Studio: a dbt project${found ? ` at ${found}` : ''} is not used by this window, which opened ${root} without dbt (${why}). ` +
    'Run Select dbt Project… or set erdStudio.projectPath to open it.',
  );
}

/** Where a project sits in the workspace, for picker rows and messages. */
function describeProjectLocation(projectRoot: string): string {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(projectRoot));
  if (!folder) { return projectRoot; }
  const rel = path.relative(folder.uri.fsPath, projectRoot);
  if (rel) { return `${folder.name}/${rel.split(path.sep).join('/')}`; }
  return folder.name === path.basename(projectRoot) ? 'workspace folder' : `workspace folder ${folder.name}`;
}

/** "In repo/analytics." plus a blank line for a nested project; nothing for a root folder, whose name is already in the title. */
function nestedLocation(projectRoot: string): string {
  const where = describeProjectLocation(projectRoot);
  return where.startsWith('workspace folder') ? '' : `In ${where}.\n\n`;
}

/**
 * **Select dbt Project…** — choose which dbt project ERD Studio opens when the
 * workspace holds more than one (multi-root workspaces, monorepos; #82).
 *
 * The first row, **Auto-detect**, clears the choice. Any other pick is kept
 * in `workspaceState` (this machine only) and applied by reloading the
 * window, which the confirmation offers directly. `target` skips the list —
 * the editor's "open this project instead" button passes the project that
 * owns the domain file the user just opened.
 */
async function selectDbtProject(
  context: vscode.ExtensionContext,
  currentRoot: string,
  semanticDir: string,
  target?: string,
): Promise<void> {
  // The host's whole search, so a project deeper than the walk is listed too.
  const [search, below] = await Promise.all([findHostDbtProjects(5000), dbtProjectsBelowFolders()]);
  if (search.outcome === 'error') for (const code of dbtSearchFailureCodes(search.reason)) telemetry.error(code);
  const resolution = resolveWorkspaceProject(context, { below, hostCandidates: search.paths });
  if (resolution.candidates.length === 0) {
    // A window always has a root here (the command is registered only then),
    // so no candidates means a plain folder: there is no dbt project to pick.
    void vscode.window.showInformationMessage(NEEDS_DBT_PROJECT_MESSAGE);
    return;
  }

  if (resolution.source === 'setting') {
    const choice = await vscode.window.showWarningMessage(
      `ERD Studio: the erdStudio.projectPath setting chooses the dbt project for this workspace (${path.basename(currentRoot)}). ` +
        'Clear it to pick a project here.',
      'Open Settings',
    );
    if (choice === 'Open Settings') {
      void vscode.commands.executeCommand('workbench.action.openSettings', 'erdStudio.projectPath');
    }
    return;
  }

  type ProjectPick = vscode.QuickPickItem & { projectRoot: string | undefined };
  let chosen: string | undefined;
  let fromAuto = false;
  if (target) {
    chosen = target;
  } else {
    const autoRoot = resolution.autoRoot;
    const items: ProjectPick[] = [
      {
        projectRoot: undefined,
        label: `${resolution.source === 'auto' ? '$(check)' : '$(sparkle)'} Auto-detect`,
        description: autoRoot ? `→ ${path.basename(autoRoot)}` : undefined,
        detail: 'Open the project that already has ERD diagrams' +
          (resolution.source === 'auto' ? ' · Current choice' : ''),
      },
      { projectRoot: undefined, label: 'dbt projects in this workspace', kind: vscode.QuickPickItemKind.Separator },
      ...resolution.candidates.map((projectRoot): ProjectPick => ({
        projectRoot,
        label: `${projectRoot === currentRoot ? '$(check)' : '$(folder)'} ${path.basename(projectRoot)}`,
        description: describeProjectLocation(projectRoot),
        detail: [
          projectRoot === currentRoot ? 'Open now' : undefined,
          hasErdStudioData(projectRoot, semanticDir) ? `Has ERD diagrams (${semanticDir})` : 'No ERD diagrams yet',
        ].filter(Boolean).join(' · '),
      })),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: 'ERD Studio — Select dbt Project',
      placeHolder: 'Which dbt project should ERD Studio open in this workspace?',
      matchOnDescription: true,
    });
    if (!picked) { return; }
    if (picked.projectRoot === undefined) {
      // Auto-detect: forget the pick. Reload only if that moves the project.
      await context.workspaceState.update(SELECTED_PROJECT_KEY, undefined);
      if (!autoRoot || samePath(autoRoot, currentRoot)) { return; }
      chosen = autoRoot;
      fromAuto = true;
    } else {
      chosen = picked.projectRoot;
    }
  }

  if (samePath(chosen, currentRoot)) {
    // Already open. An explicit pick still pins it, so a project that gains
    // ERD data later cannot pull auto-detection away from it.
    await context.workspaceState.update(SELECTED_PROJECT_KEY, chosen);
    return;
  }

  const confirm = await vscode.window.showInformationMessage(
    `Switch ERD Studio to “${path.basename(chosen)}”?`,
    {
      modal: true,
      detail: `${nestedLocation(chosen)}The window reloads to open it. ` +
        'The choice is saved for this workspace on this machine only.',
    },
    'Switch and Reload',
  );
  if (confirm !== 'Switch and Reload') { return; }
  await context.workspaceState.update(SELECTED_PROJECT_KEY, fromAuto ? undefined : chosen);
  await vscode.commands.executeCommand('workbench.action.reloadWindow');
}

/**
 * Manifest failures counted as errors. `missing` is deliberately absent
 * (#110): no manifest.json is the normal state of a fresh clone before
 * `dbt parse`, and canvas opens already report it in the `manifest` field.
 */
export const MANIFEST_FAILURE_CODES: Partial<Record<ManifestLoadFailure, TelemetryErrorCode>> = {
  malformed: 'manifestMalformed',
  timeout: 'manifestTimeout',
};

/** The telemetry error a manifest load failure records, or null when it is not an error. */
export function manifestFailureCode(failure: ManifestLoadFailure): TelemetryErrorCode | null {
  return MANIFEST_FAILURE_CODES[failure] ?? null;
}

/** One once-per-day feature per reason a manifest is missing (#113). Booleans only, never a path. */
export const MANIFEST_MISSING_REASON_FEATURES: Record<ManifestMissingReason, TelemetryFeature> = {
  noTargetDir: 'manifestNoTargetDir',
  customTargetPath: 'manifestCustomTargetPath',
  noDbtFound: 'manifestNoDbtFound',
};

/**
 * Record why the manifest is missing (#113) — called from ManifestService's
 * `missing` load failure. Stat-only (never spawns dbt) and never throws.
 */
export function recordManifestMissingReasons(
  root: string,
  dbtConfig: DbtProjectConfig,
  deps?: ManifestMissingReasonDeps,
): void {
  try {
    for (const reason of manifestMissingReasons(root, dbtConfig, { venvSearchUpTo: workspaceFolderOf(root), ...deps })) {
      telemetry.featureOnce(MANIFEST_MISSING_REASON_FEATURES[reason]);
    }
  } catch { /* telemetry must never break a manifest load */ }
}

const HARNESS_INSTALL_FEATURES: Record<HarnessTarget['id'], TelemetryFeature> = {
  claude: 'harnessInstallClaude',
  agents: 'harnessInstallAgents',
  copilot: 'harnessInstallCopilot',
  gemini: 'harnessInstallGemini',
  codex: 'harnessInstallCodex',
};

/**
 * Domain files ERD Studio itself is about to create outside the own-write
 * tracker (createDomain, renameDomain), so the watcher's create event for them
 * is not counted as `domainCreatedExternal`. Entries are removed when the event
 * arrives.
 */
const subjectAreasCreatedHere = new Set<string>();

/**
 * The `.yml` and `.json` files Convert Project to DBML deleted this session:
 * an Edit > Undo brings them back, which is not an AI helper writing YAML
 * into the DBML project (the foreign-format toast skips them).
 */
const convertedSourcesHere = new Set<string>();

/**
 * Usage telemetry: which AI assistants this machine has. Deferred so the PATH
 * scan never sits on the activation path; it reads the file system only and
 * never runs an assistant.
 */
function recordDetectedAssistants(): void {
  setTimeout(() => {
    try {
      telemetry.assistants(detectAiAssistants());
    } catch { /* telemetry must never break activation */ }
  }, 0);
}

/** workspaceState: the UTC day this workspace's physical tooling was last looked at. */
const PHYSICAL_TOOLING_DAY_KEY = 'erdStudio.telemetry.physicalToolingDay';
/** Long enough that the scan never competes with opening the first diagram. */
const PHYSICAL_TOOLING_DELAY_MS = 15_000;

/**
 * Usage telemetry: how this workspace builds its physical tables, and on which
 * platform, as fixed flags (`detectPhysicalTooling()`). Once per workspace per
 * UTC day, and not at all while telemetry is off. It searches file names and
 * reads the start of a few small files; it runs nothing and sends no path,
 * name or content.
 */
function recordPhysicalTooling(context: vscode.ExtensionContext, session?: { root: string; hasDbt: boolean }): void {
  try {
    if (!telemetry.enabled() || !vscode.workspace.workspaceFolders?.length) return;
    const today = new Date().toISOString().slice(0, 10);
    if (context.workspaceState.get<string>(PHYSICAL_TOOLING_DAY_KEY) === today) return;
    setTimeout(() => {
      void detectPhysicalTooling(hostToolingProbe()).then(found => {
        telemetry.physicalTooling(found);
        if (session && !session.hasDbt && found.tools.includes('dbt')) {
          noteUnusedDbtProject(session.root, undefined, 'tooling');
        }
        void context.workspaceState.update(PHYSICAL_TOOLING_DAY_KEY, today);
      }, () => { /* telemetry must never break activation */ });
    }, PHYSICAL_TOOLING_DELAY_MS);
  } catch { /* telemetry must never break activation */ }
}

/**
 * Usage telemetry (#332): whether the model folder is in a Git repository and
 * whether that has a remote (`detectModelRepo()`), as fixed flags. Once per
 * workspace per UTC day, off the activation path, only while telemetry is on
 * and the model folder exists. The Git extension is asked only when it is
 * already running; nothing in the project is written (only the day, in
 * workspaceState), and no URL, path or name is sent.
 */
function recordModelRepo(context: vscode.ExtensionContext, modelDir: string): void {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const due = modelRepoCheckDue({
      enabled: telemetry.enabled(),
      folderExists: fs.existsSync(modelDir),
      lastDay: context.workspaceState.get<string>(MODEL_REPO_DAY_KEY),
      today,
    });
    if (!due) return;
    setTimeout(() => {
      void detectModelRepo(modelDir, { askGit: (dir) => askGitExtension(dir, GIT_API_WAIT_MS) }).then((repo) => {
        const keys = modelRepoFeatures(repo);
        if (keys.length === 0) return; // no answer: look again in a later window
        for (const key of keys) telemetry.featureQuiet(key, true);
        void context.workspaceState.update(MODEL_REPO_DAY_KEY, today);
      }, () => { /* telemetry must never break activation */ });
    }, MODEL_REPO_DELAY_MS);
  } catch { /* telemetry must never break activation */ }
}

/**
 * Whether an earlier activation (any version) left state in this workspace
 * (#332's arrival never counts such a workspace). A Memento that cannot list
 * its keys reads as "yes", so nothing is counted on a guess.
 */
function workspaceHasErdState(state: vscode.Memento): boolean {
  try {
    return state.keys().length > 0;
  } catch {
    return true;
  }
}

function hostToolingProbe(): ToolingProbe {
  const exclude = toolingExclude(getErdStudioSetting('semanticDir', '.erd-studio'));
  return {
    find: async (include, max) =>
      (await vscode.workspace.findFiles(include, exclude, max)).map(uri => uri.fsPath),
    readHead: async (file, bytes) => {
      const handle = await fs.promises.open(file, 'r');
      try {
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
        return buffer.toString('utf8', 0, bytesRead);
      } finally {
        await handle.close();
      }
    },
    manifestPathFor: dbtProjectFile => {
      const root = path.dirname(dbtProjectFile);
      return resolveManifestPath(root, readDbtProjectConfig(root));
    },
  };
}

/**
 * Install AI Helper Files… and Update All: each target installed, and each
 * that failed with its target and write class (B16), plus
 * `harnessUpdateFailed` once when any did. Fixed codes only.
 */
export function recordHarnessInstalls(results: HarnessInstallResult[]): void {
  let failed = false;
  for (const r of results) {
    const feature = r.success ? HARNESS_INSTALL_FEATURES[r.target.id] : undefined;
    if (feature) telemetry.feature(feature);
    if (r.success) continue;
    failed = true;
    const keys = harnessFailureKeys(r.target.id, r.errno);
    for (const code of keys.errors) telemetry.error(code);
    for (const key of keys.features) telemetry.feature(key);
  }
  if (failed) telemetry.error('harnessUpdateFailed');
}

/**
 * Install or update the AI helper files of `targets` (#388), the one path
 * Update All, the DBML project's Update AI Helper Files and Install AI Helper
 * Files… share: each install is recorded as before (`recordHarnessInstalls`),
 * then `onSuccess` runs, or the failure is said in words
 * (`harnessFailureNotice`) with its buttons. Try Again installs only the
 * targets that failed, with the same `install` (so the same options), and
 * never asks `detectStale` again: a target left part-updated may no longer
 * read as stale (a missing setup skill never does).
 */
export function runHarnessInstalls(
  targets: readonly HarnessTarget[],
  install: (target: HarnessTarget) => HarnessInstallResult,
  words: { workspaceRoot: string; verb: HarnessVerb; title: string },
  onSuccess: (results: HarnessInstallResult[]) => void,
): void {
  const results = targets.map(install);
  recordHarnessInstalls(results);
  const notice = harnessFailureNotice(results.map(harnessAttempt), words);
  if (!notice) {
    onSuccess(results);
    return;
  }
  const failedTargets = results.filter((r) => !r.success).map((r) => r.target);
  showHarnessFailure(notice, () => runHarnessInstalls(failedTargets, install, words, onSuccess));
}

/** The argument Set Up's Try Again passes when only the checking tool failed (#415). */
export const SETUP_LAUNCHER_ONLY_ARG = Object.freeze({ launcherOnly: true });

/** Whether `erdStudio.setupAiHelper` was run by that Try Again (anything else runs the whole setup). */
export function isSetupLauncherOnlyArg(arg: unknown): boolean {
  return typeof arg === 'object' && arg !== null && (arg as { launcherOnly?: unknown }).launcherOnly === true;
}

/**
 * An AI helper failure's toast, each button given its action (#388). Showing
 * it records nothing (the install's keys, `recordHarnessInstalls` /
 * `setupHarnessFailed`, are the count); a button that fails records
 * `loggedErrorAtFailureAction`, as every failure button does (#354).
 */
export function showHarnessFailure(notice: HarnessFailureNotice, retry: () => unknown): void {
  const { folder, feedback } = notice;
  const available: Record<string, (() => unknown) | undefined> = {
    [SHOW_FOLDER_BUTTON]: folder ? () => vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(nearestExisting(folder))) : undefined,
    [SEND_FEEDBACK_BUTTON]: feedback ? () => vscode.commands.executeCommand('erdStudio.reportBug', feedback) : undefined,
    [TRY_AGAIN_BUTTON]: retry,
  };
  const actions = Object.fromEntries(notice.buttons.flatMap((b) => (available[b] ? [[b, available[b]!]] : [])));
  showErrorWithActions((m, ...items) => vscode.window.showErrorMessage(m, ...items), notice.message, actions, (choice, err) => {
    log.error(`[ERD Studio] AI helper files: "${choice}" failed:`, err);
    telemetry.error('loggedErrorAtFailureAction');
  });
}

/**
 * The empty window's message: any folder now opens (logical-only without
 * dbt), so the only "no project" left is no folder at all.
 */
export const NO_PROJECT_MESSAGE =
  'ERD Studio: Open a folder first. Any folder works.';

/** A dbt-only command run in a folder without dbt_project.yml (logical-only mode). */
export const NEEDS_DBT_PROJECT_MESSAGE =
  'ERD Studio: this folder is not a dbt project. Open the folder that holds dbt_project.yml to compare your design with what dbt built.';

/** Regenerate dbt selectors.yml in a folder without dbt_project.yml. */
const NOT_DBT_SELECTORS_MESSAGE = 'This folder is not a dbt project, so there is no selectors.yml to generate.';

/** Added to Regenerate dbt selectors.yml's message when it created the file: from now on edits keep it up to date. */
export const SELECTORS_CREATED_SENTENCE = 'ERD Studio now updates it whenever you edit a diagram.';

/**
 * The longest Regenerate dbt selectors.yml waits, after it wrote the file,
 * for dbt's files to be read so it can name the tables dbt names otherwise.
 * Past it the command says what it wrote and nothing about names.
 */
export const SELECTOR_NAMES_CHECK_MS = 8000;

/**
 * Who is told that a guarded refresh failed ({@link guardRefresh}): the
 * editor provider, set by `activate()`, so the open canvases can say they
 * may be out of date. Unset outside a project.
 */
let refreshFailureSink: ((kind: RefreshKind) => void) | undefined;

/** Set (or, with `undefined`, clear) who {@link guardRefresh} tells about a failed refresh. */
export function setRefreshFailureSink(sink: ((kind: RefreshKind) => void) | undefined): void {
  refreshFailureSink = sink;
}

/**
 * A file watcher's listener, guarded (B12): a refresh that throws or rejects
 * counts `refreshFailed` and its kind, is logged here instead of becoming an
 * unhandled rejection, and is reported to the open canvases (a "not shown"
 * note with Reload from disk). What the listener does is unchanged.
 */
export function guardRefresh<A extends unknown[]>(kind: RefreshKind, listener: (...args: A) => unknown): (...args: A) => void {
  const failed = (err: unknown): void => {
    telemetry.error('refreshFailed');
    telemetry.error(REFRESH_FAILED[kind]);
    log.error(`[ERD Studio] A refresh after a ${kind} change failed:`, err);
    // The open canvases may be out of date now: they say so (never thrown from here).
    try {
      refreshFailureSink?.(kind);
    } catch (sinkErr) {
      log.error('[ERD Studio] Telling the canvases about a failed refresh failed:', sinkErr);
    }
  };
  return (...args: A): void => {
    try {
      const result = listener(...args);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        Promise.resolve(result).catch(failed);
      }
    } catch (err) {
      failed(err);
    }
  };
}

/** Run `fn`; a throw counts `code` (a fixed error code) and is rethrown unchanged. */
async function countThrow<T>(code: TelemetryErrorCode, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    telemetry.error(code);
    throw err;
  }
}

/**
 * workspaceState key: the User-settings projectPath this workspace was last
 * warned about (#370), as `settingKey|scope|value`, so the warning is shown
 * once per workspace and comes back when any of the three changes.
 */
const PROJECT_PATH_INVALID_SHOWN_KEY = 'erdStudio.projectPathInvalidShown';

/**
 * globalState key: the absolute User-settings projectPath the user chose
 * "Don't Warn Again" for, as `settingKey|scope|value` (#463), so a changed
 * value warns again. Never passed to `setKeysForSync`: the path may be right
 * on another computer that syncs the same settings, and wrong only here.
 */
const PROJECT_PATH_WARN_OFF_KEY = 'erdStudio.projectPathWarnOff';

/**
 * Report a projectPath that names no folder (`invalidSetting`, from the
 * resolver). `opened` is the folder ERD Studio opened instead, or undefined
 * in an empty window. `projectPathInvalid` is counted on every start, before
 * any gate, with its scope and form beside it. The warning names the key and
 * the scope that hold the value (#370):
 *
 * - a relative value with no project opened (an empty window, or folders
 *   that are not on disk) gets none: there is no folder to resolve it
 *   against, so it is not wrong there;
 * - a relative value in User settings is said once per workspace (it applies
 *   to every folder, so it misses in every folder it was not written for);
 * - an absolute value in User settings is said on every start until the user
 *   picks Don't Warn Again, which holds in every workspace on this computer
 *   until the value changes (#463);
 * - anything else (a value in the workspace's settings) is a fault in this
 *   window and is said on every start.
 *
 * Never writes a setting: the settings button only opens the settings that hold it.
 */
function reportInvalidProjectPath(context: vscode.ExtensionContext, invalidSetting: string, opened: string | undefined): void {
  const found = erdStudioSettingSource<string>('projectPath');
  // The resolver's read and this one disagree only if the setting changed while
  // the window started: then where it is set is unknown, and the plain words say it.
  // The resolver trims the value (a pasted space or newline), so this compares it trimmed too.
  const source = found && typeof found.value === 'string' && found.value.trim() === invalidSetting ? found : undefined;
  const absolute = path.isAbsolute(invalidSetting);
  telemetry.error('projectPathInvalid');
  for (const code of projectPathInvalidDetailCodes(source?.scope, absolute)) telemetry.error(code);

  if (opened === undefined && !absolute) return;
  const setting = source ? `${source.settingKey}|${source.scope}|${source.value}` : undefined;
  if (source?.scope === 'user' && !absolute && opened !== undefined) {
    if (context.workspaceState.get<string>(PROJECT_PATH_INVALID_SHOWN_KEY) === setting) return;
    void context.workspaceState.update(PROJECT_PATH_INVALID_SHOWN_KEY, setting);
  }
  if (absolute && setting !== undefined && context.globalState.get<string>(PROJECT_PATH_WARN_OFF_KEY) === setting) return;
  const warning = projectPathInvalidMessage({
    value: invalidSetting,
    settingKey: source?.settingKey ?? 'erdStudio.projectPath',
    scope: source?.scope,
    absolute,
    opened,
    // Where a relative value was looked for: each workspace folder, not the folder that opened.
    searched: (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.name),
  });
  showErrorWithActions(
    (message, ...items) => vscode.window.showWarningMessage(message, ...items),
    warning.message,
    {
      [warning.button]: () => {
        telemetry.feature('projectPathOpenSettings');
        return vscode.commands.executeCommand(warning.command, ...warning.args);
      },
      ...(warning.canWarnOff && setting !== undefined ? {
        [PROJECT_PATH_WARN_OFF_BUTTON]: () => {
          telemetry.feature('projectPathWarnOff');
          return context.globalState.update(PROJECT_PATH_WARN_OFF_KEY, setting);
        },
      } : {}),
    },
    (choice, err) => log.warn(`ERD Studio: ${choice} failed:`, err),
  );
}

/** "Open a folder first", with a button for each way out (#205). */
export async function showNoProjectWarning(): Promise<void> {
  telemetry.feature('noFolderWarned');
  const choice = await vscode.window.showWarningMessage(NO_PROJECT_MESSAGE, 'Open Folder…', 'Open Settings');
  if (choice === 'Open Folder…') {
    void vscode.commands.executeCommand('vscode.openFolder');
  } else if (choice === 'Open Settings') {
    void vscode.commands.executeCommand('workbench.action.openSettings', 'erdStudio.projectPath');
  }
}

/**
 * Commands added after the `dbtSemantic.*` → `erdStudio.*` rename. They never
 * had a legacy id, so no user keybinding can reference one — registering an
 * alias for them would only widen the compatibility surface we are stuck with.
 * Consumed by `registerFallbackCommands` and mirrored by
 * `test/unit/extension.activate.test.ts`; `LEGACY_ALIASED_COMMANDS` at the end
 * of `activate()` is the matching allow-list of pre-rename names.
 */
export const NO_LEGACY_ALIAS = new Set([
  'erdStudio.reportBug',
  'erdStudio.showGettingStarted',
  'erdStudio.trySampleProject',
  'erdStudio.setupAiHelper',
  'erdStudio.drawFromDbt',
  'erdStudio.importDbml',
  'erdStudio.openExampleDiagram',
  'erdStudio.setFeedbackApiKey',
  'erdStudio.clearFeedbackApiKey',
  'erdStudio.refreshMyReports',
  'erdStudio.openTrackedReport',
  'erdStudio.organizeModelLibrary',
  'erdStudio.selectDbtProject',
  'erdStudio.resolveDuplicateModel',
  'erdStudio.moveRelationshipsToLibrary',
  'erdStudio.exportDiagram',
  'erdStudio.exportAllDiagrams',
  'erdStudio.migrateToTableNaming',
  'erdStudio.convertProjectToDbml',
  'erdStudio.showLogs',
  'erdStudio.moveTable',
  'erdStudio.moveDiagram',
  'erdStudio.newTable',
  'erdStudio.newSchema',
  'erdStudio.openRelationshipSource',
  'erdStudio.openInDiagram',
  'erdStudio.openTableFile',
  'erdStudio.openDiagramFile',
  'erdStudio.showOnAnotherDiagram',
  'erdStudio.groupRelationshipsByFile',
  'erdStudio.groupRelationshipsByTable',
  'erdStudio.goToTable',
  'erdStudio.addToDiagram',
  'erdStudio.addToOpenDiagram',
  'erdStudio.revealInTableLibrary',
  'erdStudio.reloadFromDisk',
  'erdStudio.filterDiagrams',
  'erdStudio.clearDiagramsFilter',
  'erdStudio.filterTableLibrary',
  'erdStudio.clearTableLibraryFilter',
  'erdStudio.filterRelationships',
  'erdStudio.clearRelationshipsFilter',
  'erdStudio.cancelSidebarFilter',
  'erdStudio.showRowDetails',
  'erdStudio.hideRowDetails',
  'erdStudio.start',
  'erdStudio.openExampleProject',
  'erdStudio.importModel',
  'erdStudio.importSqlDdl',
  'erdStudio.importSemanticModel',
  'erdStudio.turnOffStartSuggestions',
  'erdStudio.turnOnStartSuggestions',
  'erdStudio.showImportGuide',
  'erdStudio.showMeAround',
  'erdStudio.customiseFields',
  'erdStudio.showImportReport',
  'erdStudio.suggestRelationships',
  TOGGLE_GLASS_SIDEBAR_COMMAND,
  FOCUS_GLASS_SEARCH_COMMAND,
]);

/**
 * Commands activate() registers before the no-project early return, because
 * they work without a dbt project. registerFallbackCommands skips them —
 * registering an id twice throws.
 */
export const PRE_REGISTERED_COMMANDS = new Set([
  'erdStudio.reportBug',
  'erdStudio.showGettingStarted',
  'erdStudio.trySampleProject',
  'erdStudio.showLogs',
  'erdStudio.start',
  'erdStudio.openExampleProject',
  // Hidden from the palette (the setup skill names it): the same example draft as Open an Example….
  'erdStudio.openExampleDiagram',
  'erdStudio.showImportGuide',
  // Show Me Around: the onboarding guide (an empty window gets the example's draft).
  'erdStudio.showMeAround',
  // The glass sidebar (prototype) shows in an empty window too, and so does its search field.
  TOGGLE_GLASS_SIDEBAR_COMMAND,
  FOCUS_GLASS_SEARCH_COMMAND,
]);

/**
 * Register every contributed command (and its legacy dbtSemantic.* alias)
 * with a handler that explains why ERD Studio is inactive, plus a stub
 * custom editor for domain files. Used only in an empty window (any folder
 * opens, logical-only without dbt) so the palette, sidebar welcome buttons
 * and domain JSON files show a helpful message instead of "command not
 * found" / a blank editor error.
 */
/**
 * The file or folder a side-panel row's Reveal in Explorer shows: a Table
 * Library row's own (`filePath`: a table's file, a schema's, layer's or
 * folder's folder), or a Diagrams diagram row's file. Undefined for anything else.
 */
export function revealInExplorerPath(node: unknown): string | undefined {
  if (typeof node !== 'object' || node === null) return undefined;
  const n = node as { type?: unknown; filePath?: unknown; summary?: { filePath?: unknown } };
  if (n.type === 'domain') return typeof n.summary?.filePath === 'string' ? n.summary.filePath : undefined;
  if (n.type === 'model' || n.type === 'folder' || n.type === 'layer') return typeof n.filePath === 'string' && n.filePath !== '' ? n.filePath : undefined;
  return undefined;
}

function registerFallbackCommands(context: vscode.ExtensionContext): void {
  const contributed = (context.extension.packageJSON as {
    contributes?: { commands?: Array<{ command: string }> };
  }).contributes?.commands ?? [];

  for (const { command } of contributed) {
    // PRE_REGISTERED_COMMANDS are registered by activate() before this fallback
    // runs and work without a project; registering again would throw ("already exists").
    if (!command.startsWith('erdStudio.') || PRE_REGISTERED_COMMANDS.has(command)) { continue; }
    context.subscriptions.push(registerCommand(command, showNoProjectWarning));
    // Post-rename commands never had a dbtSemantic.* id — see NO_LEGACY_ALIAS.
    if (NO_LEGACY_ALIAS.has(command)) { continue; }
    context.subscriptions.push(
      registerCommand(command.replace(/^erdStudio\./, 'dbtSemantic.'), showNoProjectWarning),
    );
  }

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(SUBJECT_AREA_EDITOR_VIEW_TYPE, {
      resolveCustomTextEditor(_document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
        panel.webview.options = { enableScripts: false };
        panel.webview.html =
          '<!DOCTYPE html><html><body style="font-family:var(--vscode-font-family);padding:1.5em">' +
          '<h2>ERD Studio is inactive</h2>' +
          `<p>${NO_PROJECT_MESSAGE}</p>` +
          '<p>Reload the window after fixing the project location.</p>' +
          '</body></html>';
      },
    }),
  );
}

// ---------------------------------------------------------------------------
// Shared helper functions
// ---------------------------------------------------------------------------

/**
 * Modification times closer together than this are treated as one checkout:
 * git keeps no mtimes, so a fresh clone stamps every file within moments and
 * "the newest" would only be checkout order.
 */
export const SAME_CHECKOUT_WINDOW_MS = 5_000;

/**
 * The domain whose file changed last (the only one, when there is one);
 * undefined for none. When every file's mtime falls within
 * `SAME_CHECKOUT_WINDOW_MS` — a fresh clone — the first domain in list (tree)
 * order is returned instead of an arbitrary checkout-order pick.
 */
export function mostRecentlyModified(domains: readonly SubjectAreaSummary[]): SubjectAreaSummary | undefined {
  let best: SubjectAreaSummary | undefined;
  let bestTime = -Infinity;
  let oldest = Infinity;
  for (const d of domains) {
    let time = 0;
    try { time = fs.statSync(d.filePath).mtimeMs; } catch { /* unreadable: oldest */ }
    oldest = Math.min(oldest, time);
    if (best === undefined || time > bestTime) {
      best = d;
      bestTime = time;
    }
  }
  if (domains.length > 1 && bestTime - oldest < SAME_CHECKOUT_WINDOW_MS) { return domains[0]; }
  return best;
}

/**
 * How many `.dbml` files a layer folder's `tables/` (any depth) and
 * `relationships/` hold: Remove Layer refuses while there are any. Other files (Finder's `.DS_Store`, a `.gitkeep`) do not count.
 */
function layerLibraryFiles(layerDir: string): { tables: number; relationships: number } {
  const count = (dir: string, deep: boolean): number => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let n = 0;
    for (const e of entries) {
      // Only what the tree reads: a .DS_Store or .gitkeep is not a table.
      if (e.isFile() && /\.dbml$/i.test(e.name)) n++;
      else if (deep && e.isDirectory()) n += count(path.join(dir, e.name), true);
    }
    return n;
  };
  return { tables: count(path.join(layerDir, TABLES_DIR), true), relationships: count(path.join(layerDir, RELATIONSHIPS_DIR), false) };
}

/** Files that do not keep a layer's folder: Finder's own, and Git's empty-folder marker. */
const EMPTY_FOLDER_FILES = new Set(['.DS_Store', '.gitkeep']);

/**
 * Every file left in a layer's folder (posix, relative to it; the top ones
 * first), so Remove Layer never deletes one it has not named (#488): the
 * user's notes, a diagram in a subfolder, a 1.9 pre-release file. A link is
 * listed, never followed; a folder that can't be read is listed as itself.
 */
export function filesLeftInLayer(layerDir: string): string[] {
  const walk = (dir: string, prefix: string): string[] => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [prefix || './'];
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return [
      ...entries.filter((e) => !e.isDirectory() && !EMPTY_FOLDER_FILES.has(e.name)).map((e) => `${prefix}${e.name}`),
      ...entries.filter((e) => e.isDirectory()).flatMap((e) => walk(path.join(dir, e.name), `${prefix}${e.name}/`)),
    ];
  };
  return walk(layerDir, '');
}

/** Remove Layer's question: the folder, and what in it keeps it (#488). */
function removeLayerQuestion(label: string, folder: string, exists: boolean, left: readonly string[]): string {
  if (!exists) return `Remove the layer "${label}"?`;
  if (left.length === 0) return `Remove the layer "${label}"? Its empty folder, ${folder}, is deleted too.`;
  const more = left.length - 3;
  const named = more > 0
    ? `${left.slice(0, 3).join(', ')} and ${more} more`
    : [...(left.length > 1 ? [left.slice(0, -1).join(', ')] : []), left[left.length - 1]].join(' and ');
  return `Remove the layer "${label}"? Its folder, ${folder}, holds ${left.length} other file${left.length === 1 ? '' : 's'} (${named}), so the folder is kept.`;
}

/**
 * A Table Library command failed for a reason that is not a refusal written
 * for the user (#482): a folder that may not be used or a full disk is said
 * in plain words, anything else is ERD Studio's. Never the exception's text,
 * which goes to the log and to Send Feedback's report.
 */
function tableCommandFailed(title: string, err: unknown, doing: string, outcome: string, retry?: () => unknown): void {
  const line = `[ERD Studio] ${title} failed ${doing}:`;
  if (classifyWriteFailure(err) !== 'other') log.warn(line, err); else log.error(line, err);
  showCommandFailure(knownCauseOrOurs(title, err, { doing, outcome, retry: retry !== undefined }), err, retry ? { retry } : {});
}

/** `run`, whose own failures are said ({@link tableCommandFailed}) rather than left to reject the command, which VS Code shows as raw text. */
function saysWhenItFails<A extends unknown[]>(title: string, doing: string, outcome: string, run: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await run(...args);
    } catch (err) {
      tableCommandFailed(title, err, doing, outcome);
    }
  };
}

/** VS Code refused a set of file moves or a rename, with Save All (#243). */
function showMoveRefused(what: 'the file moves' | 'the rename', prefix = ''): void {
  void vscode.window.showErrorMessage(moveRefusedMessage(what, prefix), SAVE_ALL_BUTTON).then((pick) => {
    if (pick === SAVE_ALL_BUTTON) void vscode.workspace.saveAll(false);
  });
}

/**
 * Apply a lifecycle command's DBML writes (§5.7) as ONE WorkspaceEdit
 * (`applyFileWrites`), save every replaced document and record own writes
 * after the bytes land. Returns false when VS Code did not apply it
 * (`applyFileWrites` reconciled), or the files it could not save.
 */
async function applyLifecycleWrites(
  writes: readonly FileWrite[],
  libraryRoot: string,
  renames: ReadonlyArray<{ from: string; to: string }> = [],
  onSaveFailure?: (reason: SaveFailure) => void,
): Promise<{ ok: boolean; unsaved: string[]; unrestored: string[] }> {
  // The watchers wait for these files (both ends of each rename) instead of
  // deciding while the saves run, so none is taken for an outside change.
  const expectation = ownWrites.expectWrite([...writes.map((w) => w.path), ...renames.flatMap((r) => [r.from, r.to])]);
  try {
    const applied = await applyFileWrites(writes, {
      ensureDir: (filePath) => {
        const rel = path.relative(libraryRoot, filePath);
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) fs.mkdirSync(path.dirname(filePath), { recursive: true });
      },
      renames,
      // DBML creates in the tree's order: tables, relationships files, diagrams (§2.8). YAML keeps its order.
      ...(writes.some((w) => /\.dbml$/i.test(w.path)) ? { semanticRoot: libraryRoot } : {}),
    });
    // The reconcile's modal already named any file it could not put back: the
    // caller says "nothing was changed" only when `unrestored` is empty.
    if (!applied.ok) return { ok: false, unsaved: [], unrestored: applied.unrestored };
    // Creates, deletes and renames landed with the edit itself: recorded before the saves.
    for (const filePath of applied.created) ownWrites.recordWrite(filePath);
    for (const filePath of applied.deleted) ownWrites.recordDelete(filePath);
    for (const { from, to } of applied.renamed) {
      ownWrites.recordWrite(to);
      ownWrites.recordDelete(from);
    }
    const unsaved: string[] = [];
    for (const uri of applied.replaced) {
      if (await saveDocumentByUri(uri, onSaveFailure)) ownWrites.recordWrite(uri.fsPath);
      else unsaved.push(uri.fsPath);
    }
    return { ok: true, unsaved, unrestored: [] };
  } finally {
    ownWrites.settleWrites(expectation);
  }
}

function findMatchingTabs(fileUri: vscode.Uri): vscode.Tab[] {
  const allTabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
  return allTabs.filter(tab => {
    const input = tab.input;
    return input && typeof input === 'object' && 'uri' in input &&
      (input as { uri: vscode.Uri }).uri.toString() === fileUri.toString();
  });
}

async function handleUnsavedChanges(
  fileUri: vscode.Uri,
  domainName: string,
  operation: 'deleting' | 'renaming',
): Promise<boolean> {
  const matchingTabs = findMatchingTabs(fileUri);
  const dirtyTab = matchingTabs.find(tab => tab.isDirty);

  if (!dirtyTab) {
    return true;
  }

  const saveChoice = await vscode.window.showWarningMessage(
    `The diagram "${domainName}" has unsaved changes. Save before ${operation}?`,
    { modal: true },
    'Save',
    'Discard',
    'Cancel',
  );

  if (saveChoice === 'Cancel' || saveChoice === undefined) {
    return false;
  }

  if (saveChoice === 'Save') {
    const doc = vscode.workspace.textDocuments.find(
      d => d.uri.toString() === fileUri.toString(),
    );
    if (doc) {
      const saved = await doc.save();
      if (!saved) {
        // save() resolves false with no reason (usually the file changed on disk): the tab says why.
        showCommandFailure(unsavedSaveFailure(domainName, operation), undefined, {
          showTab: () => vscode.commands.executeCommand('vscode.openWith', fileUri, SUBJECT_AREA_EDITOR_VIEW_TYPE),
        });
        return false;
      }
    }
  }

  return true;
}

/** The file name a typed name becomes (`src/commands/diagramName.ts`); re-exported for its tests. */
export { slugFromName };

/** A layer's id (its folder) from the name the user typed for it. */
const layerIdFromName = slugFromName;

function validateSubjectAreaSlug(
  value: string,
  layer: Layer,
  existingDomains: SubjectAreaSummary[],
  currentDomainName?: string,
): string | undefined {
  if (!value || !value.trim()) {
    return 'Give the diagram a name';
  }

  const slug = value.trim();

  if (currentDomainName && slug === currentDomainName) {
    return 'That is its name already';
  }

  if (!/^[a-z][a-z0-9_-]*$/.test(slug)) {
    return 'Use lowercase letters, numbers, - and _, starting with a letter (e.g. customer-360)';
  }

  if (slug.length > 64) {
    return 'Keep the name to 64 characters or fewer';
  }

  const collision = existingDomains.find(
    d => d.domain === slug && d.layer === layer,
  );
  if (collision) {
    return `There is already a diagram named "${slug}" in this layer`;
  }

  return undefined;
}

/** Shared color options for layer creation and editing. */
const LAYER_COLOR_OPTIONS = [
  { label: '⚪ Silver', value: '#a0a0a0' },
  { label: '🟡 Gold', value: '#d4a800' },
  { label: '🔵 Blue', value: '#3b82f6' },
  { label: '🟢 Green', value: '#22c55e' },
  { label: '🟣 Purple', value: '#a855f7' },
  { label: '🟠 Orange', value: '#f97316' },
  { label: '🩵 Cyan', value: '#06b6d4' },
  { label: '🔴 Red', value: '#ef4444' },
  { label: '$(edit) Custom hex color...', value: 'custom' },
];

/** QuickPick labels for the canvas-less kind step, one per `FeedbackKind`. */
const FEEDBACK_KIND_PICKS: ReadonlyArray<{ label: string; kind: FeedbackKind }> = [
  { label: 'Report a bug', kind: 'bug' },
  { label: 'Request a feature', kind: 'feature' },
];

/**
 * "Send Feedback" without an active canvas: pick the kind, then gather a title
 * and a one-line description via input boxes, then open the prefilled GitHub
 * issue form. No duplicate check and no analysis — both of those need the
 * webview's dialog.
 *
 * Cancelling any of the three steps abandons the report.
 */
async function sendFeedbackWithoutCanvas(
  context: vscode.ExtensionContext,
  prefill?: { kind?: FeedbackKind; title?: string; description?: string },
  tracking?: ReportTrackingService,
): Promise<void> {
  const picked = await vscode.window.showQuickPick(
    FEEDBACK_KIND_PICKS.map(p => p.label),
    { title: 'ERD Studio — Send Feedback (1/3)', placeHolder: 'What would you like to send?' },
  );
  if (picked === undefined) return;
  const kind = FEEDBACK_KIND_PICKS.find(p => p.label === picked)?.kind ?? prefill?.kind ?? 'bug';

  const title = await vscode.window.showInputBox({
    title: 'ERD Studio — Send Feedback (2/3)',
    prompt: 'One-line summary of the problem',
    value: prefill?.title ?? '',
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : 'Please enter a short title'),
  });
  if (title === undefined) return;
  const description = await vscode.window.showInputBox({
    title: 'ERD Studio — Send Feedback (3/3)',
    prompt: 'What happened? You can add more detail on GitHub before submitting.',
    value: prefill?.description ?? '',
    ignoreFocusOut: true,
  });
  if (description === undefined) return;
  const result = await submitFeedback(context, { kind, title, description, includeDiagnostics: true });
  // The browser is where the issue is actually filed, so all we can record is
  // that one was opened; the tracker reconciles it against GitHub later. A
  // failed globalState write is never reported as a failed report.
  if (result.ok && result.commentedOn === undefined) {
    try {
      await tracking?.recordPending(title, kind);
    } catch (err) {
      log.error('[ERD Studio] Send Feedback: recording the report failed:', err);
      telemetry.error('loggedErrorAtFeedbackSend');
    }
  }
  // A failure of ours would otherwise end silently, with what the user typed
  // gone (#285): keep the text on the clipboard and say what to do next. A
  // browser failure has already been shown, with its own buttons.
  if (!result.ok && result.failure === 'ours') {
    let copied = false;
    try {
      await vscode.env.clipboard.writeText(description.trim() ? `${title}\n\n${description}` : title);
      copied = true;
    } catch (err) {
      log.error('[ERD Studio] Send Feedback: copying the text failed:', err);
      telemetry.error('loggedErrorAtFeedbackSend');
    }
    showErrorWithActions(
      (message, ...items) => vscode.window.showErrorMessage(message, ...items),
      reportNotOpenedMessage(copied),
      {
        [OPEN_GITHUB_ISSUES_BUTTON]: () => openFixedLink(GITHUB_NEW_ISSUE_URL),
        [TRY_AGAIN_BUTTON]: () => sendFeedbackWithoutCanvas(context, { kind, title, description }, tracking),
      },
      (choice, err) => {
        log.error(`[ERD Studio] Send Feedback: "${choice}" failed:`, err);
        telemetry.error('loggedErrorAtFailureAction');
      },
    );
  }
}

/** Welcome panel deps in an empty window: the steps ask for a folder. */
function noProjectGettingStartedDeps(): GettingStartedDeps {
  return {
    workspaceRoot: null,
    semanticDir: getErdStudioSetting('semanticDir', '.erd-studio'),
    runSetup: async () => ({ ok: false, filesWritten: [], message: NO_PROJECT_MESSAGE }),
    getStatus: async () => ({
      hasProject: false,
      harness: {
        claude: { schemaSkill: 'missing', setupSkill: 'missing' },
        agents: { schemaSkill: 'missing', setupSkill: 'missing' },
      },
      cli: 'missing',
      helper: 'missing',
      claude: detectClaude().availability,
      assistants: detectAiAssistants(),
      domainCount: 0,
      project: null,
    }),
    clipboardText: (assistant) => (assistant && assistant !== 'claude' ? assistantInfo(assistant).prompt : SETUP_PROMPT),
  };
}

/**
 * One line that says what kind of project this is, for anyone reading the log
 * of a slow or broken one: storage, table and diagram counts, dbt or not,
 * and how far into activation the project was read (the total is logged as
 * `Activated in X ms` at the end of `activate()`). Never throws (a count
 * that fails is shown as `?`).
 */
export function logProjectSummary(facts: {
  storage: ProjectStorage;
  tables: () => number;
  diagrams: () => number;
  hasDbt: boolean;
  activationMs: number;
}): void {
  const count = (read: () => number): string => {
    try { return String(read()); } catch { return '?'; }
  };
  const storage = facts.storage === 'dbml' ? 'DBML' : facts.storage === 'yaml' ? 'YAML' : 'mixed (DBML and YAML)';
  log.info(
    `Project: ${storage} storage, ${count(facts.tables)} table file(s), ${count(facts.diagrams)} diagram(s), ` +
      `${facts.hasDbt ? 'dbt project' : 'no dbt project (logical only)'}; project read ${facts.activationMs} ms into activation`,
  );
}

/**
 * The stretch of activation running now (B4): set at six checkpoints in
 * {@link activateInner}, read only if it throws.
 */
let activationPhase: ActivationPhase = 'Discovery';

/** Enter `phase`; a no-op Disposable, so a checkpoint can sit in a `subscriptions.push(…)` list. */
function activationCheckpoint(phase: ActivationPhase): vscode.Disposable {
  activationPhase = phase;
  return { dispose: () => {} };
}

/**
 * Activation, observed (B4): a throw records `activationFailed` and the phase
 * it happened in, then is rethrown unchanged (VS Code reports it as before).
 * A throw before the TelemetryService exists (the first lines of
 * activateInner) cannot be recorded: the facade is a no-op until then. The
 * exception's text stays in the local log.
 */
/**
 * Lets `activate()` resolve while activation carries on (#357). VS Code draws
 * no webview view, so no glass sidebar, until `activate()` resolves: a look
 * through the open folders that runs long calls this, so the sidebar can say
 * what the look is doing. Until activation is over, every contributed command
 * it has not registered yet is held (`heldCommands.ts`): invoked meanwhile, it
 * waits and then runs, as it waited before. The project that opens, and
 * everything activation does, are unchanged; only when VS Code is told.
 * A no-op once activation is over, and for a look that answers in time.
 */
let letActivationCarryOn: (() => void) | undefined;
/** Resolves when the activation now running is over, whether or not `activate()` resolved before it (never rejects). */
let activationOver: Promise<void> = Promise.resolve();

/** When the activation now running (or the last one) is over. For tests: `activate()` itself may resolve first (#357). */
export function _activationOverForTests(): Promise<void> {
  return activationOver;
}

/** A `vscode.LogLevel` (0 Off … 5 Error) as the logger's own level. */
function logLevelOfChannel(level: vscode.LogLevel | undefined): LogLevel | 'off' {
  switch (level) {
    case vscode.LogLevel.Off: return 'off';
    case vscode.LogLevel.Trace: return 'trace';
    case vscode.LogLevel.Debug: return 'debug';
    case vscode.LogLevel.Warning: return 'warn';
    case vscode.LogLevel.Error: return 'error';
    default: return 'info';
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  resetHeldCommands();
  let carriedOn = false;
  let carryOn!: () => void;
  const carryingOn = new Promise<'carriedOn'>((resolve) => { carryOn = () => resolve('carriedOn'); });
  const whole = activateGuarded(context, () => carriedOn);
  // Over either way: the stand-ins go first, then whatever waited on them runs.
  const over = whole.then(() => undefined, () => undefined).then(() => {
    if (letActivationCarryOn === release) letActivationCarryOn = undefined;
    releaseHeldCommands();
  });
  activationOver = over;
  const release = (): void => {
    if (carriedOn) return;
    carriedOn = true;
    const contributed = (context.extension?.packageJSON as { contributes?: { commands?: Array<{ command?: unknown }> } } | undefined)?.contributes?.commands ?? [];
    holdCommands(contributed.map((c) => c.command).filter((id): id is string => typeof id === 'string'), over);
    carryOn();
  };
  letActivationCarryOn = release;
  if (await Promise.race([whole.then(() => 'over' as const, () => 'over' as const), carryingOn]) === 'carriedOn') return;
  return whole;
}

/** `activateInner`, with a failure recorded and what activation had put up taken down. */
async function activateGuarded(context: vscode.ExtensionContext, carriedOn: () => boolean): Promise<void> {
  activationPhase = 'Discovery';
  try {
    return await activateInner(context);
  } catch (err) {
    try {
      for (const code of activationFailureCodes(activationPhase)) telemetry.error(code);
      log.error(`[ERD Studio] Activation failed (${activationPhase}):`, err);
    } catch {
      // Recording must never replace the activation error.
    }
    // The Diagrams view can exist before the look for dbt projects (#357):
    // a failure from there on would leave its "Loading diagrams…" up for good.
    try {
      dbtLookNotice?.clear();
      void vscode.commands.executeCommand('setContext', 'erdStudio.diagramsLoading', false);
      void vscode.commands.executeCommand('setContext', 'erdStudio.tablesLoading', false);
    } catch {
      // Best effort: never replace the activation error.
    }
    // `activate()` already resolved (#357): VS Code will not report this, so ERD Studio does.
    if (carriedOn()) {
      void vscode.window.showErrorMessage('ERD Studio could not finish starting. Its output channel (ERD Studio) has the details.');
    }
    throw err;
  }
}

async function activateInner(context: vscode.ExtensionContext): Promise<void> {
  // The ERD Studio output channel (a LogOutputChannel: the user picks its
  // level). Plugged in first so every later line reaches it.
  const activationStart = Date.now();
  // #332: read before anything below writes workspaceState, so the arrival
  // (sharedModelFirstOpened) can tell this workspace's first activation apart.
  const ranHereBefore = workspaceHasErdState(context.workspaceState);
  // The glass sidebar (prototype) evaluates the views' `when` clauses itself:
  // mirror every erdStudio.* setContext from here on (each still reaches VS
  // Code unchanged). Its view and toggle are registered below, before the
  // no-project return.
  installContextKeyRecorder();
  // The walkthrough is listed from now on (its `when`, WALKTHROUGH_READY_CONTEXT_KEY).
  void vscode.commands.executeCommand('setContext', WALKTHROUGH_READY_CONTEXT_KEY, true);
  const outputChannel = vscode.window.createOutputChannel(LOG_CHANNEL_NAME, { log: true });
  setLogSink(outputChannel);
  // The channel's own level (Developer: Set Log Level… → ERD Studio) decides
  // which lines are built at all, so debug and trace cost nothing until asked for.
  const followLogLevel = (): void => setLogLevel(logLevelOfChannel(outputChannel.logLevel));
  followLogLevel();
  const logLevelSubscription = outputChannel.onDidChangeLogLevel?.(() => {
    followLogLevel();
    log.info(`Log level is now ${logLevelOfChannel(outputChannel.logLevel)}`);
  });
  // Says in the log when the extension host stops answering, and what ERD Studio was doing.
  // Each gap is also counted, in numbers only, by usage telemetry (a no-op until its service starts below).
  const hostLag = startHostLagMonitor({ logger: createLogger('Host'), onBlock: (block) => telemetry.hostWait(block) });
  context.subscriptions.push(outputChannel, hostLag, { dispose: () => { logLevelSubscription?.dispose(); setLogSink(undefined); } });
  log.info(
    `ERD Studio ${String(context.extension.packageJSON.version ?? 'unknown')} activating ` +
      `(VS Code ${vscode.version}, ${process.platform} ${process.arch}, ${os.release()}, ` +
      `${os.cpus().length} CPU threads, ${Math.round(os.totalmem() / 2 ** 30)} GB memory, Node ${process.versions.node}, ` +
      `${vscode.env.remoteName ?? 'local'}, log level ${logLevelOfChannel(outputChannel.logLevel)})`,
  );

  // Auto-recover from extension updates that orphaned an open domain canvas.
  // VS Code 1.88+ restarts the extension host without a window reload when
  // an extension version changes — the new host has no message handler bound
  // for the existing webview, leaving a blank canvas. Detect by comparing
  // the version we last activated under to the current one. The globalState
  // update is awaited *before* the reload to prevent a reload loop if the
  // host crashes mid-recovery.
  const currentVersion = context.extension.packageJSON.version as string;
  const previousVersion = context.globalState.get<string>(LAST_ACTIVATED_VERSION_KEY);
  // Telemetry's update flag (no version text), written before the reload
  // below can return, so the next activation still counts the update.
  await notePendingUpdate(context, previousVersion, currentVersion);
  // The major update notice (src/services/majorUpdateNotice.ts): whether it
  // is owed is recorded here, before the version last activated is
  // overwritten, because the notice itself may wait for a later window. One
  // or two globalState keys; nothing in the workspace. Never throws.
  {
    const guideStatus = context.globalState.get<unknown>(GUIDE_STATE_KEY);
    await noteMajorUpdate(context.globalState, previousVersion, currentVersion, {
      majorUpdateSeen: majorUpdateRecorded(context),
      guideStarted: isGuideStatus(guideStatus),
    });
  }
  /**
   * The guide ran, or is about to (any route: the command, the Help & Feedback
   * row, a draft's own start, the diagrams notice): a major update notice
   * still waiting has nothing left to say, so it is marked shown.
   */
  const spendMajorUpdateNotice = (): void => {
    void markMajorNoticeShown(context.globalState, currentVersion).then((major) => {
      if (major !== undefined) log.info('The major update notice is spent: the guide ran before it showed');
    });
  };
  await context.globalState.update(LAST_ACTIVATED_VERSION_KEY, currentVersion);
  // Fresh install: remember that the Welcome panel is owed, even if this
  // activation has no dbt project and returns early below. Captured here,
  // before telemetry exists, for the funnel's `firstRun` (below).
  const freshInstall = previousVersion === undefined && !context.globalState.get<boolean>(GETTING_STARTED_SHOWN_KEY);
  if (freshInstall) {
    await context.globalState.update(GETTING_STARTED_PENDING_KEY, true);
    // The start suggestion's own record that this install was new here (#305): this
    // activation is the only one that can tell, and telemetry (which may be off) is
    // never asked. A later window's start suggestion keeps once per folder for it;
    // every install without it is an upgrader, asked once per machine.
    await context.globalState.update(START_SUGGESTION_MACHINE_KEY, {
      ...readStartSuggestionMachine(context.globalState.get(START_SUGGESTION_MACHINE_KEY)),
      newInstall: true,
    } satisfies StartSuggestionMachine);
  }
  if (previousVersion && previousVersion !== currentVersion && hasOpenSubjectAreaCanvas()) {
    // If the user cancels the reload (unsaved files), keep activating so
    // commands and the custom editor are still registered for this host.
    if (await saveAllAndReload(`ERD Studio updated to v${currentVersion}`)) {
      return;
    }
  }

  // Usage telemetry: one anonymous heartbeat per UTC day, never while VS Code's
  // telemetry or erdStudio.telemetry.enabled is off. Constructed before the
  // project check so a no-project activation is counted too.
  const telemetryService = new TelemetryService(context);
  context.subscriptions.push(telemetryService);
  telemetryService.start();
  // Every logged error, by area (B19): the hook hears only the line's source
  // tag, mapped to a fixed code; never the text. Removed on deactivation.
  setErrorHook((source) => { for (const code of loggedErrorCodes(source)) telemetry.error(code); });
  context.subscriptions.push({ dispose: () => setErrorHook(undefined) });
  // The onboarding funnel's denominator: a true first run on this machine
  // (the one that owes the walkthrough), not an existing user's first
  // heartbeat from a telemetry-bearing version (telemetry/README.md).
  if (freshInstall) telemetry.featureOnce('firstRun');

  // "ERD Studio X fixes this — Update": checks recorded error codes against
  // the known-fixes registry. Independent of telemetry (it sends nothing about
  // the user); its own switch is erdStudio.checkKnownFixes.
  startKnownFixes(context);

  // Format Document for .dbml files: before the no-project early return, so a
  // .dbml file opened anywhere (a lone file, a folder with no ERD Studio
  // project) formats exactly as ERD Studio writes it.
  registerDbmlFormatting(context);

  // "Send Feedback" is registered before any early return so it is always
  // reachable from the command palette, even when no dbt project is open.
  // When a canvas is active the report is routed through its webview so it can
  // include the diagnostics chips and the optional AI analysis.
  let editorProviderForFeedback: SemanticEditorProvider | undefined;
  let trackingServiceForFeedback: ReportTrackingService | undefined;
  context.subscriptions.push(
    registerCommand(
      'erdStudio.reportBug',
      async (prefill?: { kind?: FeedbackKind; title?: string; description?: string }) => {
        if (editorProviderForFeedback?.requestFeedbackDialog(prefill)) return;
        telemetry.feature('feedbackOpened');
        await sendFeedbackWithoutCanvas(context, prefill, trackingServiceForFeedback);
      },
    ),
  );

  // "Watch the Tour" works without a project too: the panel
  // asks for a folder. The project path fills in
  // gettingStartedDeps below (late-bound, like editorProviderForFeedback).
  let gettingStartedDeps: GettingStartedDeps | undefined;
  context.subscriptions.push(
    registerCommand('erdStudio.showGettingStarted', () => {
      GettingStartedPanel.createOrShow(context, gettingStartedDeps ?? noProjectGettingStartedDeps());
    }),
  );

  // "Try the Sample Project" is for people with no dbt project yet, so it must
  // work in any window: confirm, then clone the fixed public sample repo.
  context.subscriptions.push(
    registerCommand(TRY_SAMPLE_COMMAND, async () => {
      if (await trySampleProject() !== 'cancelled') { telemetry.feature('trySample'); }
    }),
  );

  // "Show Logs" opens the ERD Studio output channel; it works in any window.
  context.subscriptions.push(
    registerCommand(SHOW_LOGS_COMMAND, () => { outputChannel.show(true); }),
  );

  // The start screen's one door (src/types/startActions.ts): every start
  // button on the Welcome panel, the walkthrough and the empty Diagrams view
  // runs it with `{ action, from }`, so the funnel counts where the click
  // came from. Pre-registered: an empty window's Open an Example goes
  // through it too. The project path fills in startContext below.
  let startContext: () => StartContext = () => ({ hasProject: false, hasDbt: false });
  // Draft-first (docs/dev/draft-first.md): the one draft preview of this
  // extension host, shared by every flow. It writes nothing; the flow that
  // asked writes on Keep. Wrapped so a draft claims the window's one prompt,
  // counts its funnel keys (fixed keys only), runs an Other Way to Start's
  // fixed command and, on Keep, marks the folder as started.
  let onDraftKept: (draft: Draft) => unknown = () => undefined;
  let onDraftAsk: (draft: Draft) => void = () => {};
  // The onboarding guide, Show Me Around (src/providers/guideWiring.ts): phase A on the
  // first draft, phase B on the first diagram opened after it. Its progress is per
  // machine; the project path fills in the folder's semantic dir and storage.
  let guideSemanticDir: () => string = () => '.erd-studio';
  let guideDbml: () => boolean = () => true;
  const onboardingGuide = new OnboardingGuide({
    getStatus: () => {
      const status = context.globalState.get<unknown>(GUIDE_STATE_KEY);
      return isGuideStatus(status) ? status : undefined;
    },
    setStatus: (status) => context.globalState.update(GUIDE_STATE_KEY, status),
    feature: (key) => telemetry.feature(key),
    executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
    // The onboarding stories (test/stories) prove Star on GitHub by its log line without
    // opening the machine's browser; nothing else sets this variable.
    openExternal: (url) => (process.env.ERD_STUDIO_STORIES_NO_BROWSER === '1'
      ? Promise.resolve(false)
      : vscode.env.openExternal(vscode.Uri.parse(url))),
    semanticDir: () => guideSemanticDir(),
    dbml: () => guideDbml(),
    holdPrompts: () => { sessionPrompts.reserve('guide'); },
    onShown: spendMajorUpdateNotice,
    statusMessage: (text) => { vscode.window.setStatusBarMessage(text, GUIDE_RERUN_STATUS_MS); },
    log: (message) => log.info(message),
    warn: (message, err) => log.warn(`[ERD Studio] ${message}`, err),
  });
  // The tracked preview's listener for the page's details being opened (a discard after it is not a rejection at a glance).
  let draftDetailsOpened: () => void = () => {};
  const draftPreview: DraftPreview = trackedDraftPreview(
    createDraftPreview(context.extensionUri, draftPreviewEvents(
      (key) => telemetry.feature(key),
      (code) => telemetry.error(code),
      (action) => onboardingGuide.onDraftAction(action),
      () => draftDetailsOpened(),
      // The crash screen's Send Feedback: the canvas-less flow (a draft tab is no canvas).
      (prefill) => vscode.commands.executeCommand('erdStudio.reportBug', prefill),
      // The banner's Show Import Report: the import's report (in memory, read-only).
      (reportId?: number) => (reportId === undefined
        ? vscode.commands.executeCommand(SHOW_IMPORT_REPORT_COMMAND)
        : vscode.commands.executeCommand(SHOW_IMPORT_REPORT_COMMAND, reportId)),
    )),
    {
      // The first draft's quality flags, counted off the onboarding trail.
      featureQuiet: (key) => telemetry.featureQuiet(key),
      onDetailsOpened: (listener) => { draftDetailsOpened = listener; },
      guide: {
        takeDraft: (draft) => onboardingGuide.takeDraft(draft),
        draftKept: (draft) => onboardingGuide.draftKept(draft),
        draftLeft: (draft) => onboardingGuide.draftLeft(draft),
      },
      // Held at once, or as soon as the start suggestion's look hands the window on:
      // nothing that was waiting (the AI helper offer, the upgrade notice) pops over a draft.
      claim: () => { sessionPrompts.reserve('draft'); },
      executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
      feature: (key) => telemetry.feature(key),
      onKept: (draft) => onDraftKept(draft),
      onAsk: (draft) => onDraftAsk(draft),
      warn: (message, err) => log.warn(`[ERD Studio] ${message}`, err),
      // The window Open Folder… reloads into shows that folder's draft at once (and the guide carries on).
      beforeOpenFolder: () => context.globalState.update(DRAFT_AFTER_OPEN_FOLDER_KEY, { at: Date.now(), guide: onboardingGuide.draftRunning() } satisfies DraftAfterOpenFolder),
    },
  );
  // Open an Example… (§9): the example draft (the coffee shop, with the Example
  // switcher over the bundled projects). Works in an empty window too; in a
  // folder Keep This Example writes the coffee shop there (exampleImportDeps,
  // filled in once the folder's services exist).
  let exampleImportDeps: () => ImportDbmlDeps | undefined = () => undefined;
  const runExampleDraft = (trigger: DraftTrigger, quiet = false): Promise<void> => openExampleDraft({
    preview: draftPreview,
    trigger,
    ...(quiet ? { quiet } : {}),
    importDeps: () => exampleImportDeps(),
    project: { globalState: context.globalState },
  });
  // Show Me Around (the onboarding guide): on an open diagram, phase B there; else the
  // folder's draft (or, with nothing to draw or no folder, the example's) and phase A.
  // The project path fills in the folder's part; an empty window gets the example.
  let showMeAroundInProject: () => Promise<boolean> = async () => false;
  context.subscriptions.push(
    registerCommand(SHOW_ME_AROUND_COMMAND, () => countThrow('guideOpenFailed', async () => {
      if (await showMeAroundInProject()) return;
      if (draftPreview.isOpen()) {
        draftPreview.startGuide?.(onboardingGuide.startOnOpenDraft());
        return;
      }
      onboardingGuide.requestDraft();
      await runExampleDraft('example');
    })),
  );
  context.subscriptions.push(
    registerCommand(OPEN_EXAMPLE_PROJECT_COMMAND, () => countThrow('exampleOpenFailed', () => runExampleDraft('example'))),
    // Open Example Diagram stays registered (hidden from the palette) as an alias of the
    // one example command, so old keybindings and the setup skill's mention keep working.
    registerCommand(OPEN_EXAMPLE_DIAGRAM_COMMAND, () => vscode.commands.executeCommand(OPEN_EXAMPLE_PROJECT_COMMAND)),
  );
  context.subscriptions.push(
    registerCommand(START_COMMAND, (arg?: unknown) => runStart(arg, {
      context: () => startContext(),
      // With its arguments: a direct import's { quick: true } (startActionArgs) is its quick path.
      executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
      pick: (items) => vscode.window.showQuickPick(items, { title: START_PICK_TITLE, placeHolder: START_PICK_PLACEHOLDER }),
    })),
  );
  // Import Your Data Model… (src/services/importGuide.ts): how to export from
  // Databricks, Snowflake, Power BI, Fabric and more, each card's import one click away.
  // Pre-registered, so it opens in an empty window too (its imports then say "Open a
  // folder first"). The project path fills in the folder's context and suggestion.
  let importGuideContext: () => ImportGuideContext = () => ({ hasProject: false, hasDbt: false });
  let refreshImportGuideIntent: () => Promise<unknown> = async () => undefined;
  context.subscriptions.push(
    registerCommand(IMPORT_GUIDE_COMMAND, async (arg?: unknown) => {
      const from = parseImportGuideArgs(arg);
      telemetry.feature(IMPORT_GUIDE_OPENED_FEATURE);
      if (from) telemetry.feature(IMPORT_GUIDE_SURFACE_FEATURES[from]);
      const panel = ImportGuidePanel.createOrShow({
        context: () => importGuideContext(),
        executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
        writeClipboard: (text) => vscode.env.clipboard.writeText(text),
        noFolder: () => { void showNoProjectWarning(); },
        feature: (key) => telemetry.feature(key),
      });
      // The suggestion may not be known yet (no look so far): look (bounded), then lead with it.
      const before = importGuideContext().intent;
      try {
        await refreshImportGuideIntent();
      } catch { /* the guide still shows every source */ }
      if (importGuideContext().intent !== before) panel.render();
    }),
  );

  // The glass sidebar (prototype): its WebviewView and Toggle Glass Sidebar work in an empty window too.
  const glassSidebar = registerGlassSidebar(context);

  // The dbt projects below the open folders (#347). One shared look answers,
  // and the start screen and Import… read the same one later: git's index
  // (every tracked dbt_project.yml, at any depth, from one file) and one
  // asynchronous walk as deep as the dbt project walk has always gone. The
  // extension host is never held by a synchronous walk, and no listing is
  // made twice.
  //
  // The host's own search (workspace.findFiles) is still waited for, bounded,
  // but beside the look instead of before it: only it finds a project that
  // git does not track and the walk does not reach. Nothing
  // is waited for at all when nothing found below can change the project
  // that opens (#295: the first dbt workspace folder already holds ERD data):
  // the look and the host's search then run on, off activation's path, only
  // to count the workspace's dbt projects for the Select dbt Project button
  // (below, with the project row).
  const looks = new FolderLooks({ semanticDir: getErdStudioSetting('semanticDir', '.erd-studio') });
  folderLooks = looks;
  context.subscriptions.push({ dispose: () => {
    looks.dispose();
    if (folderLooks === looks) folderLooks = undefined;
  } });

  // The ERD Studio view gets its provider now, before the look below and the
  // services it lists from: it answers with no rows, so the view shows
  // "Loading diagrams…" (viewsWelcome needs a registered provider that
  // returned nothing, and that entry needs only `erdStudio.diagramsLoading`)
  // rather than a blank pane while the look walks the folder, which on a
  // slow disk is many seconds (#357), and while the first listing runs. The
  // real provider is attached below; the view then lists once.
  // `erdStudio.diagramsLoading` and `erdStudio.tablesLoading` are set first,
  // before either view can show, and each is cleared only by a listing of
  // its view that finds no rows: "No diagrams yet" / "No tables yet" never
  // flash while activation runs ahead of the views, nor over a project whose
  // rows VS Code has not drawn yet. It happens only when a folder is open:
  // then the project resolved below always has a root (firstOpenFolder).
  // `erdStudio.hasProject` is still set after the look, so the `+` menu, Help
  // & Feedback and the palette entries it gates never show before their
  // commands exist.
  const createDiagramsView = (): { data: DeferredTreeDataProvider<TreeElement>; view: vscode.TreeView<TreeElement> } => {
    void vscode.commands.executeCommand('setContext', 'erdStudio.diagramsLoading', true);
    void vscode.commands.executeCommand('setContext', 'erdStudio.tablesLoading', true);
    const data = new DeferredTreeDataProvider<TreeElement>(DIAGRAMS_DROP_MIME_TYPES, [LAYER_DRAG_MIME_TYPE]);
    const view = vscode.window.createTreeView('erdStudio.domainTree', {
      treeDataProvider: data,
      dragAndDropController: data,
      canSelectMany: false,
      // Collapse All folds every layer to its row, as in the Table Library and Relationships.
      showCollapseAll: true,
    });
    context.subscriptions.push(view, data);
    return { data, view };
  };
  const earlyDiagramsView = firstOpenFolder(workspaceFolderPaths()) !== undefined ? createDiagramsView() : undefined;
  // What the sidebar says while the look below runs, and after one that
  // stopped early (#357): folders checked, the time left, Look for Longer.
  /** Set where the tree's project row is made: reveals Select dbt Project for projects found later. */
  let revealLaterDbtProjects: (paths: readonly string[]) => void = () => undefined;
  dbtProjectsFoundLater = [];
  const lookNotice = new DbtLookNotice({
    looks,
    show: (status, onAction) => glassSidebar.setSectionStatus('diagrams', status, onAction),
    hostSearch: async (timeoutMs) => {
      const search = await findHostDbtProjects(timeoutMs);
      if (search.outcome === 'error') for (const code of dbtSearchFailureCodes(search.reason)) telemetry.error(code);
      return search;
    },
    selectProject: () => { void vscode.commands.executeCommand('erdStudio.selectDbtProject'); },
    found: (paths) => {
      dbtProjectsFoundLater = [...dbtProjectsFoundLater, ...paths];
      revealLaterDbtProjects(paths);
    },
    dismissed: () => context.workspaceState.get<boolean>(DBT_LOOK_NOTICE_DISMISSED_KEY) === true,
    setDismissed: () => { void context.workspaceState.update(DBT_LOOK_NOTICE_DISMISSED_KEY, true); },
    lookIsSlow: () => letActivationCarryOn?.(),
    stoppedEarly: () => telemetry.featureQuiet('dbtLookStopped'),
    askedLonger: () => telemetry.feature('dbtLookLonger'),
    longerFound: () => telemetry.feature('dbtLookLongerFound'),
  });
  dbtLookNotice = lookNotice;
  context.subscriptions.push({ dispose: () => {
    lookNotice.dispose();
    if (dbtLookNotice === lookNotice) dbtLookNotice = undefined;
  } });
  /** Whether activation waited on the look (only then is there anything to say about it). */
  let waitedForLook = false;
  const dbtSearchStart = Date.now();
  // Undefined when activation did not wait for the search (dbtSearchSkipped).
  let hostDbtSearch: DbtSearchResult | undefined;
  let lateHostDbtSearch: Promise<string[] | undefined> | undefined;
  /** The look for the projects below, when activation did not wait for it. */
  let lateDbtLook: Promise<string[]> | undefined;
  let dbtProjectsBelow: string[] = [];
  // Activation's stretches, for a slow one (slowActivationFeature, below).
  let dbtSearchMs = 0;
  let walkMs = 0;
  if (hostSearchCannotChangeRoot(workspaceFolderPaths(), workspaceProjectChoice(context))) {
    // What activation found, not something the user did: off the onboarding trail.
    telemetry.featureQuiet('dbtSearchSkipped');
    lateHostDbtSearch = findHostDbtProjects(60_000).then((late) => {
      if (late.outcome === 'error') {
        for (const code of dbtSearchFailureCodes(late.reason)) telemetry.error(code);
        // No projectPath, no pick, and the folder itself is the dbt project
        // that opens (hostSearchCannotChangeRoot), so this failure lost nothing.
        telemetry.feature('dbtSearchFailedWalkFound');
      }
      return late.paths;
    });
    lateDbtLook = new Promise<string[]>((resolve) => {
      const timer = setTimeout(() => { void dbtProjectsBelowFolders().then(resolve); }, LATE_DBT_LOOK_DELAY_MS);
      context.subscriptions.push({ dispose: () => { clearTimeout(timer); resolve([]); } });
    });
  } else {
    const folders = workspaceFolderPaths();
    const below = looks.dbtProjectsBelow(folders).catch((err: unknown) => {
      log.warn('[ERD Studio] Looking for dbt projects below the open folders failed:', err);
      return [] as string[];
    });
    // The host's search still runs, beside the look: only it finds a project
    // that is neither tracked by git nor within the walk's reach.
    const hostSearch = findHostDbtProjects(ACTIVATION_DBT_SEARCH_MS);
    waitedForLook = true;
    lookNotice.watch(folders);
    // Milliseconds as a rule: one file read per folder (none outside a repository), 3 s at the very most.
    if (await looks.indexed(folders)) telemetry.featureQuiet('dbtSearchFromIndex');
    dbtProjectsBelow = await below;
    walkMs = elapsedMs(dbtSearchStart);
    hostDbtSearch = await hostSearch;
    // Only the wait the host's search added once the look had answered.
    dbtSearchMs = elapsedMs(dbtSearchStart) - walkMs;
    if (hostDbtSearch?.outcome === 'timeout') telemetry.feature('dbtSearchTimedOut');
    else if (hostDbtSearch?.outcome === 'error') for (const code of dbtSearchFailureCodes(hostDbtSearch.reason)) telemetry.error(code);
  }
  const hostDbtProjects = hostDbtSearch?.paths;
  const projectResolution = resolveWorkspaceProject(context, { below: dbtProjectsBelow, hostCandidates: hostDbtProjects });
  // The search failed and the walk alone still found a dbt project (#304):
  // a failure without this is one that may have cost the user their project.
  // `autoRoot` is what the walk resolves (a projectPath setting or a pick does
  // not make it), so a setting or a pick says nothing either way.
  if (hostDbtSearch?.outcome === 'error' && projectResolution.autoRoot !== undefined) telemetry.feature('dbtSearchFailedWalkFound');
  const workspaceRoot = projectResolution.root;
  // Logical-only mode: a root without dbt_project.yml (any folder now opens).
  // No Physical stage, no dbt services or watchers, nothing written unasked.
  const hasDbt = projectResolution.hasDbt;
  // The look is over: its status goes. One that stopped before it had been
  // everywhere, with no answer from the host's search either, may have missed
  // a project: the sidebar says so and offers to look for longer (#357).
  if (waitedForLook && workspaceRoot) {
    lookNotice.settled({ hostSearchAnswered: hostDbtSearch?.outcome === 'ok', opened: workspaceRoot, hasDbt, known: projectResolution.candidates });
  } else {
    lookNotice.clear();
  }
  // Pick which sidebar welcome text shows (package.json viewsWelcome):
  // hasProject = a folder is open; hasDbtProject = it holds dbt_project.yml.
  // The ERD Studio view and its loading keys were set up before the look
  // (createDiagramsView, above). A root that the look's start could not
  // promise (an absolute erdStudio.projectPath beside folders that are not
  // directories) gets them here instead, still before hasProject, so the
  // view always exists once there is a root.
  const diagramsView = earlyDiagramsView ?? (workspaceRoot ? createDiagramsView() : undefined);
  void vscode.commands.executeCommand('setContext', 'erdStudio.hasProject', Boolean(workspaceRoot));
  const domainTreeData = diagramsView?.data;
  const domainTreeView = diagramsView?.view;
  void vscode.commands.executeCommand('setContext', 'erdStudio.hasDbtProject', hasDbt);
  if (!workspaceRoot) {
    // No project: a .dbml that only its folder's shape labelled a DBML project file is plain DBML.
    context.subscriptions.push(guardDbmlLanguages(undefined));
    // The only folder stopped being a directory while the look ran: the
    // view made before it goes, and its loading text with it.
    if (diagramsView) {
      void vscode.commands.executeCommand('setContext', 'erdStudio.diagramsLoading', false);
      void vscode.commands.executeCommand('setContext', 'erdStudio.tablesLoading', false);
      diagramsView.view.dispose();
      diagramsView.data.dispose();
    }
    telemetry.activation('no_project', false, 0);
    // Every window's outcome, not only the day's last (`activation`).
    telemetry.feature('activatedNoFolder');
    recordDetectedAssistants();
    recordPhysicalTooling(context);
    // Register stub commands / editor so palette entries and the sidebar
    // welcome buttons explain the problem instead of "command not found".
    registerFallbackCommands(context);
    // A fresh install first activated in an empty window (usually by
    // clicking the ERD Studio icon) still starts on the Get Started
    // walkthrough: the video, the sample project and how to open a folder.
    const pending = context.globalState.get<boolean>(GETTING_STARTED_PENDING_KEY) === true;
    // It is this session's one prompt (there is nothing else to offer here).
    // An empty window is the only place it opens by itself (walkthroughAutoOpens):
    // in a folder the draft takes its place.
    const owed = pending && !context.globalState.get<boolean>(GETTING_STARTED_NO_PROJECT_SHOWN_KEY) && !gettingStartedAutoOpened;
    if (walkthroughAutoOpens({ hasFolder: false, owed })) {
      if (sessionPrompts.claim('walkthrough')) {
        gettingStartedAutoOpened = true;
        await context.globalState.update(GETTING_STARTED_NO_PROJECT_SHOWN_KEY, true);
        await openWalkthrough(() => GettingStartedPanel.createOrShow(context, noProjectGettingStartedDeps()));
      } else {
        // Owed, but another prompt had this window: it waits (measured, not guessed).
        telemetry.featureOnce('walkthroughWaited');
      }
    }
    // No toast for the ordinary case: an empty window is normal (the
    // extension activates on any of its commands), and the sidebar's welcome
    // view already says how to open a folder. An explicit
    // erdStudio.projectPath that points nowhere is a mistake, though, and is
    // still reported (an absolute one; a relative one has nothing to miss
    // with no folder to resolve it against, #370).
    if (projectResolution.invalidSetting !== undefined) {
      reportInvalidProjectPath(context, projectResolution.invalidSetting, undefined);
    }
    return;
  }

  activationPhase = 'Services';
  const servicesStartMs = elapsedMs(activationStart);
  log.info(hasDbt
    ? `ERD Studio: Found dbt project at ${workspaceRoot}`
    : `ERD Studio: Opened ${workspaceRoot} (no dbt_project.yml: logical-only)`);

  const semanticDir = getErdStudioSetting('semanticDir', '.erd-studio');
  // A .dbml shaped like a project file but outside this project's semantic folder is plain DBML again;
  // the project's own keep their languages, so an extension keyed on `dbml` never checks them (dbmlLanguageGuard.ts).
  context.subscriptions.push(guardDbmlLanguages(path.join(workspaceRoot, semanticDir)));
  // Draft-first's staleness (§5.1): bumped by the semantic-dir watchers below for
  // changes that are not ERD Studio's own (the watchers drop own writes), and
  // for ERD Studio's own writes under the semantic dir as each lands (a canvas
  // edit in this window while a draft is open). A Keep after a bump plans the
  // draft again, so it never writes a library snapshot older than the file.
  const draftGeneration = new DraftGeneration();
  const draftSemanticRoot = path.normalize(path.join(workspaceRoot, semanticDir)) + path.sep;
  context.subscriptions.push(ownWrites.onRecorded((filePath) => {
    if (path.normalize(filePath).startsWith(draftSemanticRoot)) draftGeneration.bump();
  }));

  // More than one dbt project in the workspace (multi-root or monorepo, #82):
  // reveal the sidebar's Select dbt Project button. Re-checked when folders
  // are added or removed (see the domain tree view below). Only in a dbt
  // project: `erdStudio.projectPath` can name a plain folder in a workspace
  // that holds several dbt projects, and a plain folder shows no dbt control
  // (the button, or the tree's project row).
  let hasMultipleProjects = hasDbt && projectResolution.candidates.length > 1;
  void vscode.commands.executeCommand('setContext', 'erdStudio.hasMultipleDbtProjects', hasMultipleProjects);

  if (projectResolution.invalidSetting !== undefined) {
    // Visible, not just a console line: a projectPath copied from someone
    // else's machine otherwise looks like the setting being ignored.
    reportInvalidProjectPath(context, projectResolution.invalidSetting, path.basename(workspaceRoot));
  }

  // v0.6.44 moved the default data directory from erd-studio/ to .erd-studio/.
  // Rename legacy folders in place before any service reads from disk so
  // existing projects keep working without intervention.
  try {
    if (migrateLegacySemanticDir(workspaceRoot, semanticDir)) {
      void vscode.window.showInformationMessage(
        'ERD Studio: your erd-studio/ folder was renamed to .erd-studio/ (the new default location). ' +
          'Commit the rename so collaborators stay in sync.',
      );
    }
  } catch (err) {
    // Never let a filesystem oddity (permissions, dangling symlink, …) in a
    // legacy folder abort activation — the rest of the extension still works.
    log.error('[ERD Studio] Legacy erd-studio/ migration failed:', err);
    telemetry.error('loggedErrorAtLegacyRename');
  }

  // Read target-path / model-paths / seed-paths / snapshot-paths from
  // dbt_project.yml once; every consumer (manifest parser, catalog reader,
  // schema walker, watchers) shares this. A change to these keys is picked up
  // by the dbt_project.yml watcher below, which prompts for a window reload.
  const dbtConfig = readDbtProjectConfig(workspaceRoot);

  const layerService = new LayerService(workspaceRoot, semanticDir);
  // A brand-new project without dbt starts with one neutral layer, not
  // silver and gold; anything already on disk keeps what it has.
  if (!hasDbt && !fs.existsSync(path.join(workspaceRoot, semanticDir))) {
    layerService.useDefaultLayers(NEW_PROJECT_LAYERS_WITHOUT_DBT);
  }
  const subjectAreaService = new SubjectAreaService(layerService);
  const tableLibraryService = new TableLibraryService(workspaceRoot, semanticDir);
  // What the start screen suggests here (src/types/startActions.ts): Convert
  // for a project from before 2.0, Import from dbt in a dbt project, else what a
  // bounded look at the folder finds (a Power BI semantic model, CREATE TABLE scripts,
  // a DBML file) or a blank diagram. Looked up only when a start surface asks
  // (the empty Diagrams view, the Welcome panel, the walkthrough), never here.
  const startIntent = new StartIntentTracker({
    context: () => ({
      hasProject: true,
      hasDbt,
      storage: projectStorageOf(tableLibraryService),
      hasDiagrams: subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir).length > 0,
    }),
    // What the look met on the way (git's index used or not), not something the user did: once a day, off the onboarding trail.
    look: folderStartLook(looks, workspaceRoot, semanticDir, { feature: (key) => telemetry.featureQuiet(key, true) }),
    publish: (intent) => { void vscode.commands.executeCommand('setContext', START_INTENT_CONTEXT_KEY, intent); },
    onDbtProjectSeen: () => noteUnusedDbtProject(workspaceRoot, undefined, 'look'),
    // How far the walk had got when the first look ran late (a fixed range, never a count).
    onLate: () => {
      const folders = looks.peek(workspaceRoot)?.stats().folders;
      if (folders !== undefined) telemetry.featureQuiet(startLookFoldersFeature(folders), true);
    },
    feature: (key) => telemetry.featureOnce(key),
    error: (code) => telemetry.error(code),
  });
  context.subscriptions.push({ dispose: () => startIntent.dispose() });
  startContext = () => startIntent.startContext();
  importGuideContext = () => ({ hasProject: true, hasDbt, intent: startIntent.known() });
  refreshImportGuideIntent = () => startIntent.refresh();
  tableLibraryService.onParseFailure = (error) => {
    // Fixed keys only — `error.message` may quote the file and never leaves the machine.
    telemetry.error('modelFileParse');
    telemetry.error(tableFileErrorCode(error.kind));
    // 2.0 B14: a `.dbml` table file's own rule or DBML class, from its fixed code.
    const detail = tableFileDetailCode(error.kind, error.code);
    if (detail) telemetry.error(detail);
    // #416: a file with no Table yet (started by hand), told apart from one with two or more.
    const noTable = tableFileNoTableFeature(error);
    if (noTable) telemetry.featureQuiet(noTable);
    // Once per broken file per session (the service never re-reports a path, #113),
    // and not again in a later session while the file is unchanged (#164).
    if (shouldWarnAboutTableFile(context.workspaceState, error.filePath)) {
      const { declared, filePath } = error;
      notifyTableFileError(error, declared === undefined ? undefined : {
        state: declaredNameState(tableLibraryService, filePath, declared),
        stillDeclares: () => tableLibraryService.getTableFileErrorAt(filePath, error.name)?.declared === declared,
      });
    }
  };
  // A model file's relationships: list could not be rewritten in place, so an edit was refused.
  tableLibraryService.onSyncRefused = () => telemetry.error('relSyncRefused');
  subjectAreaService.setTableLibraryService(tableLibraryService);
  // Set once a manifest's (re)appearance has been counted, cleared when it is
  // seen missing again, so a manifest with no canvas to reload it (isMissing
  // then stays true) is not counted again on every later change (#113).
  let manifestAppearanceCounted = false;
  // Without dbt_project.yml the three dbt readers answer empty and never read
  // the folder (a plain folder's models/ or target/ is not dbt's).
  const manifestService = new ManifestService({ dbtConfig, enabled: hasDbt, onLoadFailure: f => {
    const code = manifestFailureCode(f);
    if (code) { telemetry.error(code); }
    if (f === 'missing') {
      manifestAppearanceCounted = false;
      recordManifestMissingReasons(workspaceRoot, dbtConfig);
    }
  } });
  const ymlParserService = new YmlParserService({ dbtConfig, enabled: hasDbt });
  // target/catalog.json — present only after `dbt docs generate`, and the only
  // source of the types the warehouse actually has. Shares the one dbtConfig
  // read above; never re-read dbt_project.yml for a second consumer.
  const catalogService = new CatalogService({ dbtConfig, enabled: hasDbt, onReadFailure: () => telemetry.error('catalogUnreadable') });
  const templateService = new TemplateService();
  // Status bar item shown while selectors.yml is out of sync: a write that
  // was skipped (unsaved edits, malformed), or a check that found the file
  // stale or unreadable. Hidden when a regenerate succeeds, or a check finds
  // the file current or gone. It runs Regenerate dbt selectors.yml.
  let selectorsOutOfSyncStatus: vscode.StatusBarItem | undefined;
  const showSelectorsOutOfSync = (tooltip: string): void => {
    if (!selectorsOutOfSyncStatus) {
      selectorsOutOfSyncStatus = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Right,
        0,
      );
      selectorsOutOfSyncStatus.command = 'erdStudio.syncDomainTags';
      selectorsOutOfSyncStatus.backgroundColor = new vscode.ThemeColor(
        'statusBarItem.warningBackground',
      );
      context.subscriptions.push(selectorsOutOfSyncStatus);
    }
    selectorsOutOfSyncStatus.text = '$(warning) selectors.yml out of sync';
    selectorsOutOfSyncStatus.tooltip = tooltip;
    selectorsOutOfSyncStatus.show();
  };
  const malformedSelectorsTooltip = (detail: string): string =>
    `selectors.yml is malformed (${detail.split('\n')[0]}) — fix the YAML, then click to resync.`;

  // Whether what selectors.yml should say depends on dbt's files, as the last
  // check or write found; undefined before the first, or when a diagram could not be read.
  let diagramsNeedDbtNames: boolean | undefined;
  const selectorsService = new SelectorsService(
    subjectAreaService,
    workspaceRoot,
    semanticDir,
    {
      // Paths compared as the file system does (a `c:` drive letter, a folder in another case).
      isFileDirtyInEditor: (filePath) => dirtyFiles([filePath]).length > 0,
      // A table whose name two schema folders share is written as the dbt model it was found as (D-12).
      dbtModelsOf: (unified) => subjectAreaService.dbtModelNamesOf(unified, ymlParserService.peekYmlData() ?? emptyYmlData(), manifestService.peekManifest()),
      onSkipped: (info) => {
        const message = info.reason === 'unsaved-edits'
          ? 'selectors.yml has unsaved edits in your editor — ERD Studio won\'t overwrite to avoid losing your work. ' +
            'Save (or revert) the file, then click "Resync now" to update selectors.yml.'
          : `selectors.yml has a YAML syntax error and can't be safely regenerated: ${info.detail} ` +
            'Fix the syntax error in selectors.yml, save the file, then click "Resync now" to update.';

        void vscode.window
          .showWarningMessage(message, 'Show file', 'Resync now')
          .then((choice) => {
            if (choice === 'Show file') {
              void vscode.window.showTextDocument(vscode.Uri.file(info.filePath));
            } else if (choice === 'Resync now') {
              void vscode.commands.executeCommand('erdStudio.syncDomainTags');
            }
          });

        showSelectorsOutOfSync(info.reason === 'unsaved-edits'
          ? 'selectors.yml has unsaved edits — save the file, then click to resync.'
          : malformedSelectorsTooltip(info.detail));
      },
      onWritten: () => {
        selectorsOutOfSyncStatus?.hide();
      },
      // Activation loads no dbt data (a canvas, a command or the Welcome
      // summary loads it when first needed), and dbtModelsOf above reads only
      // what is loaded. A diagram with a table whose name two schema folders
      // share is the only one that reads it: load it for such a diagram, so a
      // check never reads that table as missing and a write never leaves it
      // out (the command and the post-edit write run this too). Cached after the first load.
      prepareCheck: async () => {
        // Reads every diagram, from a watcher as often as from the user: timed, so the host-lag monitor names it.
        // Kept before the load below is awaited: a dbt file that changes meanwhile is then checked again.
        diagramsNeedDbtNames = timedSync(createLogger('Selectors'), 'selectors', 'Read every diagram to see whether selectors.yml needs dbt\'s names', () =>
          subjectAreaService.anyDiagramNeedsDbtNames(workspaceRoot, semanticDir));
        if (!diagramsNeedDbtNames) return;
        await ymlParserService.loadYmlData(workspaceRoot);
        await manifestService.loadManifest(workspaceRoot).catch(() => undefined);
      },
      // A check only ever shows or hides the status item: never a message.
      onChecked: (result) => {
        if (result.status === 'stale') {
          const names = [...result.added, ...result.changed, ...result.removed];
          const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
          showSelectorsOutOfSync(`selectors.yml doesn't match your diagrams (${shown}). Click to regenerate it.`);
        } else if (result.status === 'unreadable') {
          showSelectorsOutOfSync(malformedSelectorsTooltip(result.detail));
        } else {
          selectorsOutOfSyncStatus?.hide();
        }
      },
      onNameCollision: (info) => {
        void vscode.window.showWarningMessage(
          `ERD Studio: selector name "${info.requestedName}" for diagram ${info.domain} collides with ` +
            `${info.conflictsWith}. Wrote "${info.assignedName}" to selectors.yml instead — ` +
            'rename one of the diagrams to avoid the suffix.',
        );
      },
    },
  );
  /**
   * The tables the selectors just written do not select because dbt names
   * their model otherwise (`selectorNameGaps`), for Regenerate dbt
   * selectors.yml's note. Advisory only, and only ever run by that command:
   * it reads dbt's files as the canvas's dbt command does, never writes, and
   * nothing the read-only check or the file's content depends on comes from
   * it. Answers none (so the command says what it wrote and no more) when
   * dbt's files cannot be read in `SELECTOR_NAMES_CHECK_MS`, the read fails,
   * or the manifest in hand is an older one kept after a failed parse. The
   * file is already written by then: this never fails the command.
   */
  const selectorNameGapsOf = async (selectors: readonly WrittenSelector[]): Promise<SelectorNameGap[]> => {
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    try {
      // The wait starts before the read: reading the schema yml files is
      // synchronous, so a timer started after it would add to it.
      const waitedLongEnough = new Promise<undefined>((resolve) => { giveUp = setTimeout(() => resolve(undefined), SELECTOR_NAMES_CHECK_MS); });
      const read = (async () => {
        const ymlData = await ymlParserService.loadYmlData(workspaceRoot);
        const manifest = await manifestService.loadManifest(workspaceRoot);
        // Asked of this load, before anyone else's load can change the answer.
        const manifestIsStale = manifestService.isStale;
        const catalog = await catalogService.loadCatalog(workspaceRoot);
        return { ymlData, manifest, manifestIsStale, catalog };
      })();
      // A read that outlives the wait may still fail: nobody is listening by then.
      read.catch(() => undefined);
      const dbt = await Promise.race([read, waitedLongEnough]);
      if (!dbt) {
        log.info('[Selectors] dbt\'s files were not read in time to compare model names; none reported.');
        return [];
      }
      if (dbt.manifestIsStale) {
        log.info('[Selectors] The manifest could not be read just now, so model names were not compared.');
        return [];
      }
      const gaps: SelectorNameGap[] = [];
      for (const selector of selectors) {
        try {
          const unified = subjectAreaService.getSubjectArea(selector.diagramPath);
          const dbtNodes = subjectAreaService.dbtNodeNamesOf(unified, dbt.ymlData, dbt.manifest, dbt.catalog);
          const tables = unified.logical.models.map((model) => ({ name: model.name, dbtModel: dbtNodes.get(model.name.toLowerCase()) ?? null }));
          // The diagram is read again here: a table added since the write is
          // not among the members yet, under its own name too. Only a table
          // dbt names otherwise is one to report.
          const found = selectorNameGaps(tables, selector.members).filter((gap) => gap.table !== gap.dbtModel);
          for (const gap of found) log.info(`[Selectors] ${selector.name} lists ${gap.table}; dbt names that model ${gap.dbtModel}.`);
          gaps.push(...found);
        } catch (err) {
          log.warn(`[Selectors] Could not compare model names for ${selector.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return gaps;
    } catch (err) {
      log.warn(`[Selectors] Could not read dbt's files to compare model names: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    } finally {
      if (giveUp) clearTimeout(giveUp);
    }
  };
  /**
   * The manifest or a schema yml changed: check selectors.yml again only when
   * dbt's files can change the answer (#450). dbt rewrites them on every run,
   * and a check reads every diagram on the extension host, whether or not one
   * is open. The library is asked now: a table created since the last look may
   * have made a name shared. A change to a diagram, a table, layers.json or
   * selectors.yml always checks (`scheduleCheck`).
   */
  const scheduleCheckAfterDbtChange = (): void => {
    if (diagramsNeedDbtNames !== false || tableLibraryService.hasSharedNames()) selectorsService.scheduleCheck();
  };
  const legacyTagCleanupService = new LegacyTagCleanupService(workspaceRoot);

  // Activation never writes selectors.yml: it checks the file against the
  // diagrams (read-only, debounced) and shows the out-of-sync status item
  // when they differ. No file, no item: a project that never ran Regenerate
  // dbt selectors.yml has nothing to see. Never in a folder without
  // dbt_project.yml (check() itself answers 'not-dbt-project' there, and
  // regenerate() does for every post-edit caller).
  if (hasDbt) { selectorsService.scheduleCheck(); }

  // The prompts activation may show, by kind. Each block only offers its
  // prompt here; the end of activate() shows the most useful one and the
  // rest wait for the next window (src/services/activationPrompts.ts).
  const activationPrompts = new Map<SessionPromptKind, () => void | Promise<void>>();

  // Check for v4 → v5 migration (non-blocking)
  const migrationService = new MigrationService(workspaceRoot, layerService, tableLibraryService, semanticDir);
  if (migrationService.needsMigration()) activationPrompts.set('migrateToV5', () => {
    void vscode.window.showInformationMessage(
      'Some diagrams here keep their tables inside the diagram file, an older format. Move their tables into the Table Library, so diagrams can share them?',
      'Migrate Now',
      'Later',
    ).then((choice) => {
      // The command's own path (#243): the same refreshes, counts and messages. The prompt was the confirm.
      if (choice === 'Migrate Now') return runMigrateToV5Command({ confirmed: true });
      return undefined;
    });
  });
  // Each DBML table's layer and schema, which every view groups and labels by.
  const tableHomes = (): Map<string, TableHome> => tableHomesOf(tableLibraryService.listTableFiles());
  // The empty Diagrams view was drawn in this window: the user came to ERD Studio here
  // (the nothing-found notification's one trigger, set up with the start suggestion below).
  let emptyDiagramsViewShown = false;
  let onEmptyDiagramsViewShown: () => void = () => {};
  // A root listing found no rows, and the empty view it means has not yet been
  // counted as on screen (see emptyDiagramsOnScreen): `undefined` when none is waiting,
  // else who listed it.
  let emptyDiagramsListed: 'native' | 'glass' | undefined;
  /**
   * The empty Diagrams view is on screen: the funnel's sidebar step, and the
   * automatic draft's one trigger. VS Code lists a native view only to draw
   * it, so a native listing with no rows is the signal. The glass sidebar
   * lists every section as soon as its page loads, folded or not, so its
   * listing waits until its Diagrams card is drawn open in a visible view
   * (`sectionShown`). Once per listing that found the tree empty.
   *
   * A glass listing still waiting when the user turns the glass sidebar off
   * (Toggle Glass Sidebar fires onDidChangeShownSections) counts as the
   * native view's: the standard Diagrams view now draws that same empty
   * tree, and its provider lists nothing again to say so (it reports only a
   * change of its loading state).
   */
  const emptyDiagramsOnScreen = (): void => {
    if (!emptyDiagramsListed) return;
    if (emptyDiagramsListed === 'glass' && glassSidebarEnabled(context.globalState) && !glassSidebar.sectionShown('diagrams')) return;
    emptyDiagramsListed = undefined;
    telemetry.featureOnce('sidebarStartShown');
    emptyDiagramsViewShown = true;
    // Its start variants follow the suggestion, so look now (deferred: this
    // can be the first listing, still inside activation) and count what it shows.
    // The view says "Looking at your folder…" meanwhile, so the look gets the
    // longer on-screen time (#328), and stretches a look an unseen ask started.
    setTimeout(() => {
      void startIntent.refresh({ onScreen: true }).then((intent) => {
        if (intent) recordStartSuggested(intent);
        onEmptyDiagramsViewShown();
      });
    }, 0);
  };
  context.subscriptions.push(glassSidebar.onDidChangeShownSections(emptyDiagramsOnScreen));
  const treeProvider = new SubjectAreaTreeProvider(
    subjectAreaService,
    layerService,
    workspaceRoot,
    semanticDir,
    (loading) => {
      void vscode.commands.executeCommand('setContext', 'erdStudio.diagramsLoading', loading);
      // A listing with no rows: the empty view, with its start buttons (counted once it is on screen).
      emptyDiagramsListed = loading ? undefined : glassSidebar.listingNow ? 'glass' : 'native';
      emptyDiagramsOnScreen();
    },
    (kind) => dbmlFileIcon(context.extensionUri, kind),
    tableHomes,
    // The listing threw (B18): counted; the view keeps "Loading diagrams…" rather than a fake empty start.
    () => telemetry.error('sidebarListFailed'),
  );
  /** Where Convert Project to DBML stands in this project (src/services/convertOffer.ts). */
  const convertOfferState = (): ConvertOfferState => ({
    storage: projectStorageOf(tableLibraryService),
    declined: context.workspaceState.get<boolean>(DBML_CONVERSION_DECLINED_KEY) === true,
    offerSetting: getErdStudioSetting<boolean>(DBML_OFFER_CONVERT_SETTING, true) !== false,
  });
  // A pre-2.0 project with diagrams: Convert to DBML… above the layers (the empty view's Convert entry is gone once there are rows).
  treeProvider.setConvertRow(() => convertRowShows(convertOfferState()));
  // `erdStudio.tablesLoading` (set above, before the views) holds until a
  // Table Library listing finds no rows, and while a full rebuild of the
  // library runs, so its view shows "Loading tables…" rather than the
  // empty-state text meanwhile.
  // Each diagram's member names by file version, shared by the Table Library and the Explorer's tooltips.
  const diagramMembers = new DiagramMembers();
  // Which table a sidebar row or command means, and which diagrams show it: by name, or, where the
  // library tells tables apart by their schema folders, by the file each diagram's `use` line reads.
  const tableUsage = (): TableUsageKeys => tableUsageOf(tableLibraryService, diagramMembers);
  // The Diagrams view's other-layer counts and `schema:` facet count each table by the same rule.
  treeProvider.setTableIdentity(tableUsage, () => tableHomesById(tableLibraryService.listTableFiles()));
  // The repository's CODEOWNERS (read only): "Reviewed by …" on a table's tooltip.
  const codeOwners = new CodeOwnersReader(() => {
    const folder = vscode.workspace.getWorkspaceFolder?.(vscode.Uri.file(workspaceRoot))?.uri.fsPath;
    return folder && path.resolve(folder) !== path.resolve(workspaceRoot) ? [folder, workspaceRoot] : [workspaceRoot];
  });
  const tableLibraryProvider = new TableLibraryTreeProvider(
    tableLibraryService,
    subjectAreaService,
    workspaceRoot,
    semanticDir,
    () => layerService.getAllLayers(),
    (loading) => { void vscode.commands.executeCommand('setContext', 'erdStudio.tablesLoading', loading); },
    (kind) => dbmlFileIcon(context.extensionUri, kind),
    codeOwners,
    diagramMembers,
  );
  tableLibraryProvider.setHasDbtProject(hasDbt);
  // Reading table files for a col: filter shows progress on the native view and the glass Table Library section.
  tableLibraryProvider.setProgress((task) => glassSidebar.withSectionProgress('tables', task));
  // Held while Convert Project to DBML writes: one refresh of each view after, not one per file.
  const viewRefreshes = new RefreshGate();
  viewRefreshes.gateMethod(treeProvider, 'refresh', 'subjectAreas');
  viewRefreshes.gateMethod(tableLibraryProvider, 'refresh', 'tableLibrary');
  // Relationships live in the table files (and, in a YAML/JSON project, the
  // diagrams), so the view lists again whenever the Table Library does —
  // after the gate, so a bulk change still refreshes it once. VS Code asks
  // only while the view is visible.
  const relationshipsProvider = new RelationshipsTreeProvider(
    tableLibraryService,
    subjectAreaService,
    workspaceRoot,
    semanticDir,
    (kind) => dbmlFileIcon(context.extensionUri, kind),
    tableHomes,
    () => layerService.getAllLayers(),
    (rel) => tableLibraryService.relationshipLocation(rel),
  );
  context.subscriptions.push(tableLibraryProvider.onDidChangeTreeData(() => relationshipsProvider.refresh()));
  // The two views a table is revealed in (Reveal in Table Library; Go to
  // Table → Show Relationships); set where they are created, below.
  let tableLibraryView: vscode.TreeView<TableLibraryNode> | undefined;
  let tableLibraryDrag: TableLibraryDragController | undefined;
  let relationshipsView: vscode.TreeView<RelationshipsNode> | undefined;
  // Grouped under each table (the default) or by relationships file: the
  // view-title toggle, remembered for this workspace.
  const savedGrouping: RelationshipsGrouping = context.workspaceState.get<string>(RELATIONSHIPS_GROUPING_KEY) === 'file' ? 'file' : 'table';
  relationshipsProvider.setGrouping(savedGrouping);
  void vscode.commands.executeCommand('setContext', 'erdStudio.relationshipsGrouping', savedGrouping);
  const setRelationshipsGrouping = (grouping: RelationshipsGrouping): void => {
    relationshipsProvider.setGrouping(grouping);
    void context.workspaceState.update(RELATIONSHIPS_GROUPING_KEY, grouping);
    void vscode.commands.executeCommand('setContext', 'erdStudio.relationshipsGrouping', grouping);
  };
  // Diagram opens under way: a diagram row's double-click (its file as text) waits for its click's canvas.
  const diagramOpens = new PendingOpens();
  const editorProvider = new SemanticEditorProvider(
    context,
    subjectAreaService,
    manifestService,
    ymlParserService,
    templateService,
    layerService,
    workspaceRoot,
    selectorsService,
    tableLibraryService,
  );
  editorProviderForFeedback = editorProvider;
  // The detail panel's "Reviewed by" reads the same CODEOWNERS as the Table Library's tooltips.
  editorProvider.useCodeOwners(codeOwners);
  // The Relationships view parses the files its build reads in the canvases' worker pool (a 3 MB relationships file off the host thread).
  relationshipsProvider.useParsePool(() => editorProvider.dbmlParsePool());
  // A watcher's refresh that throws is said on the open canvases, not only in the log.
  setRefreshFailureSink((kind) => editorProvider.noteRefreshFailed(kind));

  // Report tracking is constructed here, before refreshContextKeys() is defined
  // and called below, so nothing can reference a service that does not exist
  // yet. It owns its own `erdStudio.hasTrackedReports` context key (which gates
  // the My Reports view) — refreshContextKeys deliberately knows nothing about it.
  const trackingService = new ReportTrackingService(context);
  // Help & Feedback lists the reports under "My Reports" once there is one.
  const helpProvider = new HelpTreeProvider(trackingService);
  trackingServiceForFeedback = trackingService;
  editorProvider.setReportTracking(trackingService);
  editorProvider.setCatalogService(catalogService);
  editorProvider.setLogicalOnly(!hasDbt);
  // Run dbt parse / compile: their children are killed and terminals closed on deactivate.
  context.subscriptions.push({ dispose: disposeDbtRuns });
  if (hasDbt) {
    // Parse without your credentials keeps its placeholder profile in the
    // extension's own storage, never the workspace; Open Physical view
    // switches a canvas through the existing stage switch.
    setDbtRunHost({
      storageDir: context.globalStorageUri.fsPath,
      dbtConfig: () => dbtConfig,
      physicalTarget: (origin) => editorProvider.physicalSwitchTarget(origin),
      originIsPhysical: (origin) => editorProvider.originIsPhysical(origin),
      openPhysical: (uri) => {
        manifestService.invalidate();
        // The target can be a background tab, or closed since the notice appeared (then another canvas, or the diagram reopened).
        return openPhysicalCanvas(editorProvider, uri, async (u) => {
          if (u.scheme === 'file' && !fs.existsSync(u.fsPath)) return false;
          try {
            await vscode.commands.executeCommand('vscode.openWith', u, SUBJECT_AREA_EDITOR_VIEW_TYPE);
            return true;
          } catch {
            return false;
          }
        });
      },
    });
    context.subscriptions.push({ dispose: () => setDbtRunHost(undefined) });
  }
  // Read the table library in the background, a few milliseconds at a time
  // (reads only), so the first diagram opened finds its tables already read;
  // it steps aside whenever a canvas is working.
  const libraryWarmUp = new LibraryWarmUp(tableLibraryService);
  editorProvider.setLibraryWarmUp(libraryWarmUp);
  void libraryWarmUp.start(LIBRARY_WARM_UP_DELAY_MS);
  context.subscriptions.push({ dispose: () => libraryWarmUp.dispose() });

  // The Explorer's tooltips, with counts read in the background from the
  // library's caches and the diagrams' members (never on a decoration call).
  const decorationProvider = new SemanticFileDecorationProvider(layerService, semanticDir, {
    listTableFiles: () => tableLibraryService.listTableFiles(),
    // Only a file already read, from its cached reading (no read, copy or relationships attach).
    peekAlias: (name) => tableLibraryService.peekTableSummary(name)?.alias,
    listDiagrams: () => subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir),
    diagramMembers: (filePath) => diagramMembers.of(filePath),
    usage: tableUsage,
    listRelationshipsFiles: () => tableLibraryService.listRelationshipsFiles(),
    // Never a parse: a file's count shows once something has read it (onRelationshipsRead below).
    relationshipsCount: cachedRelationshipsCount(tableLibraryService),
  }, {
    // Only this project's semantic dir: a same-named folder elsewhere in the workspace is not decorated.
    semanticRoot: path.join(workspaceRoot, semanticDir),
    tablesDirIsLayer: () => tableLibraryService.tablesDirIsLayer(),
  });
  // A table, relationship or diagram changed, or a relationships file was read: the counts are read again.
  tableLibraryService.onRelationshipsRead = () => decorationProvider.refreshFacts();
  context.subscriptions.push(
    tableLibraryProvider.onDidChangeTreeData(() => decorationProvider.refreshFacts()),
    treeProvider.onDidChangeTreeData(() => decorationProvider.refreshFacts()),
  );

  // Set context keys so view/title menus only show when semantic dir exists.
  // Re-evaluated whenever the semantic dir changes on disk (watcher events) or
  // the extension itself creates it (createDomain, addLayer, setup), so the
  // "+ Add Layer" / "Install Harness" buttons appear without a window reload.
  const fullSemanticDirPath = path.join(workspaceRoot, semanticDir);

  // "ERD N" in the status bar while the project has diagrams: one click from
  // any file back to a canvas. Kept current by refreshContextKeys(), which
  // every create / delete / external-change path already calls.
  const diagramsStatus = vscode.window.createStatusBarItem(DIAGRAMS_STATUS_ID, vscode.StatusBarAlignment.Left, -100);
  diagramsStatus.name = 'ERD Studio diagrams';
  diagramsStatus.tooltip = 'Open an ERD Studio diagram';
  diagramsStatus.command = 'erdStudio.openDomain';
  context.subscriptions.push(diagramsStatus);
  // `erdStudio.hasDiagrams` follows the same count: the walkthrough shows
  // "Open a diagram from this project" instead of the first-diagram steps.
  let hasDiagramsKey: boolean | undefined;
  // `erdStudio.hasTables`: the library holds a table (the automatic draft's own
  // "no table" check). With neither a diagram nor a table the project is empty:
  // the Diagrams view's empty state leads with Import Your Data Model…; once
  // there is either, Help & Feedback's first row does (setProjectHasModel).
  let hasTablesKey: boolean | undefined;
  const refreshHasTables = (): void => {
    const has = tableLibraryService.listTableFiles().length > 0;
    if (hasTablesKey === has) return;
    hasTablesKey = has;
    void vscode.commands.executeCommand('setContext', 'erdStudio.hasTables', has);
    helpProvider.setProjectHasModel(has || hasDiagramsKey === true);
  };
  // A table written or deleted (an import, the canvas, the user's AI assistant, a pull):
  // the Table Library lists again, so look again, once per burst of changes.
  let hasTablesTimer: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push(
    tableLibraryProvider.onDidChangeTreeData(() => {
      if (hasTablesTimer) clearTimeout(hasTablesTimer);
      hasTablesTimer = setTimeout(() => {
        hasTablesTimer = undefined;
        try { refreshHasTables(); } catch (err) { log.warn('[ERD Studio] Checking for tables failed:', err); }
      }, 50);
    }),
    { dispose: () => { if (hasTablesTimer) clearTimeout(hasTablesTimer); } },
  );
  const refreshDiagramsStatus = (): void => {
    const count = subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir).length;
    // The folder's first diagram was made while this window was open (a Keep, New
    // Diagram…, an import, the user's AI assistant): the "This project has N diagrams"
    // notice never names it, and nothing else pops over its canvas in this window.
    if (hasDiagramsKey === false && count > 0) {
      void context.workspaceState.update(DIAGRAMS_NUDGE_SHOWN_KEY, true);
      sessionPrompts.reserve('firstDiagram');
    }
    if (hasDiagramsKey !== count > 0) {
      hasDiagramsKey = count > 0;
      void vscode.commands.executeCommand('setContext', 'erdStudio.hasDiagrams', hasDiagramsKey);
      helpProvider.setProjectHasModel(hasDiagramsKey || hasTablesKey === true);
    }
    if (count === 0) {
      diagramsStatus.hide();
      return;
    }
    diagramsStatus.text = `$(type-hierarchy) ERD ${count}`;
    diagramsStatus.show();
  };

  // The project's storage as the context key last said it (§5.6): the
  // foreign-format warning compares against it, since the file that triggers
  // the warning itself makes the project `mixed`.
  let knownStorage: ProjectStorage = 'yaml';
  // A 1.9 pre-release DBML tree (§1.8) is reported once per session.
  let legacyDbmlTreeShown = false;
  // Its three questions about the library are answered from one look at it.
  const refreshContextKeysNow = (): void => tableLibraryService.withIndexSnapshot(() => {
    const hasSemanticDir = fs.existsSync(fullSemanticDirPath);
    void vscode.commands.executeCommand('setContext', 'erdStudio.hasSemanticDir', hasSemanticDir);
    knownStorage = projectStorageOf(tableLibraryService);
    void vscode.commands.executeCommand('setContext', 'erdStudio.storage', knownStorage);
    // How the project is stored (YAML, DBML or half converted): once a day, off the onboarding trail.
    telemetry.featureQuiet(STORAGE_FEATURES[knownStorage], true);
    // A project that writes the v6 naming (#182) makes `tables/` with its first
    // table, so the view shows from setup on, not only once a table exists;
    // so does a DBML project (its tables live under the layer folders).
    void vscode.commands.executeCommand('setContext', 'erdStudio.hasLogicalModelsDir',
      tableLibraryService.dirExists() || (hasSemanticDir && (tableLibraryService.writesTableNaming() || knownStorage !== 'yaml')));
    refreshHasTables();
    refreshDiagramsStatus();
    if (!legacyDbmlTreeShown && hasSemanticDir) {
      // Path-only and memoised by the directories' signatures: an unchanged project costs a few stats.
      const legacy = detectLegacyDbmlTree(fullSemanticDirPath);
      if (legacy) {
        legacyDbmlTreeShown = true;
        telemetry.feature('legacyDbmlTreeWarned');
        void vscode.window.showWarningMessage(`ERD Studio: ${legacyDbmlTreeMessage(legacy)}`);
      }
    }
  });
  const refreshContextKeys = viewRefreshes.gate('contextKeys', refreshContextKeysNow);
  refreshContextKeys();
  const projectReadMs = elapsedMs(activationStart);
  logProjectSummary({
    storage: knownStorage,
    tables: () => tableLibraryService.listTableFiles().length,
    diagrams: () => subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir).length,
    hasDbt,
    activationMs: projectReadMs,
  });
  if (projectReadMs > SLOW_ACTIVATION_MS) telemetry.featureOnce('activationOver10s');
  // Which stretch held a slow one (#295): the later phases start after this point.
  const slowStretch = slowActivationFeature({
    dbtSearch: dbtSearchMs,
    walk: walkMs,
    discovery: servicesStartMs - dbtSearchMs - walkMs,
    services: projectReadMs - servicesStartMs,
  }, projectReadMs);
  if (slowStretch) telemetry.featureOnce(slowStretch);

  // A diagram in a picker: its layer and table count, and its tables as the
  // detail line, so typing a table's name finds every diagram that shows it.
  const diagramPickItems = (domains: readonly SubjectAreaSummary[]) => domains.map((d) => {
    let tables: string[] | null = null;
    try { tables = subjectAreaTableNames(fs.readFileSync(d.filePath, 'utf-8'), d.filePath); } catch { /* listed without its tables */ }
    return {
      label: d.domain,
      description: tables ? `${layerService.getLabel(d.layer)} · ${tables.length} table${tables.length === 1 ? '' : 's'}` : layerService.getLabel(d.layer),
      ...(tables && tables.length > 0 ? { detail: tables.join(', ') } : {}),
      summary: d,
    };
  });
  // The one domain picker: straight to the only domain, a QuickPick when
  // there are several. Shared by openCanvas and Export Diagram.
  const pickDomainFile = async (
    domains: ReturnType<SubjectAreaService['listSubjectAreas']>,
    placeHolder: string,
  ): Promise<string | undefined> => {
    if (domains.length <= 1) { return domains[0]?.filePath; }
    const picked = await vscode.window.showQuickPick(diagramPickItems(domains), { placeHolder, matchOnDetail: true });
    return picked?.summary.filePath;
  };
  // Rename / Delete Diagram: the row they were run on, else (the Command
  // Palette) the diagram open on the canvas, else one the user picks, even
  // when there is only one: these change files.
  const diagramToChange = async (element: TreeElement | undefined, placeHolder: string): Promise<SubjectAreaSummary | undefined> => {
    if (element?.type === 'domain') { return element.summary; }
    const domains = subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir);
    const active = editorProvider.activeSubjectAreaPath();
    const open = active ? domains.find((d) => samePath(d.filePath, active)) : undefined;
    if (open) { return open; }
    if (domains.length === 0) {
      void vscode.window.showInformationMessage('ERD Studio: There are no diagrams yet.');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(diagramPickItems(domains), { placeHolder, matchOnDetail: true });
    return picked?.summary;
  };
  // "Open a domain" (Welcome panel, status bar, palette): straight in when
  // there is one, a pick when there are several, the create flow when none.
  const openCanvas = async (): Promise<void> => {
    const domains = subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir);
    if (domains.length === 0) {
      // A plain folder goes straight to New Diagram, which makes the ERD
      // folder itself (setup's extra layer folders are for dbt projects).
      await vscode.commands.executeCommand(
        fs.existsSync(fullSemanticDirPath) || !hasDbt ? 'erdStudio.createDomain' : 'erdStudio.setupSemanticDirectory',
      );
      return;
    }
    const target = await pickDomainFile(domains, 'Open which diagram? Type a diagram or a table name');
    if (!target) { return; }
    await vscode.commands.executeCommand('erdStudio.openDomain', target);
  };
  const activatedWithSemanticDir = fs.existsSync(fullSemanticDirPath);
  telemetry.activation('project_found', activatedWithSemanticDir, subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir).length);
  // #331: the Table Library's size, as a range, once per window (never on a
  // refresh). Only where an ERD folder exists, so libraryTablesNone means an
  // empty library rather than a folder with no ERD Studio in it.
  if (activatedWithSemanticDir) {
    try {
      telemetry.libraryTables(distinctTableCount(tableLibraryService.listTableFiles()));
    } catch (err) {
      log.warn('[ERD Studio] Counting the Table Library for usage telemetry failed:', err);
    }
  }
  // Every window's outcome, not only the day's last (`activation`).
  telemetry.feature(hasDbt ? 'activatedDbt' : 'activatedLogical');
  // A presence flag, once a day: activation resolved a root without dbt_project.yml.
  if (!hasDbt) { telemetry.featureOnce('logicalOnlyProject'); }
  if (!hasDbt) {
    // A dbt project this window does not use is never missed silently.
    const unused = projectResolution.candidates[0];
    if (unused) {
      noteUnusedDbtProject(workspaceRoot, unused, projectResolution.source === 'setting' ? 'setting' : 'discovery');
    } else if (hostDbtProjects === undefined) {
      // The host's search was late or failed: let it finish (or try once
      // more), off activation's path. A failure is counted once per window
      // (#304): only when activation's own search timed out and so counted none.
      void findHostDbtProjects(60_000).then((late) => {
        if (late.outcome === 'error' && hostDbtSearch?.outcome === 'timeout') {
          for (const code of dbtSearchFailureCodes(late.reason)) telemetry.error(code);
        }
        const found = late.paths?.find((dir) => !samePath(dir, workspaceRoot));
        if (found) noteUnusedDbtProject(workspaceRoot, found, 'search');
      });
    }
  }
  recordDetectedAssistants();
  recordPhysicalTooling(context, { root: workspaceRoot, hasDbt });
  recordModelRepo(context, fullSemanticDirPath);

  // Surface a broken layers.json once per distinct error. LayerService falls
  // back to default layers in memory but refuses to overwrite the file, so the
  // user must know why their custom layers vanished.
  let lastLayerLoadErrorShown: string | null = null;
  const warnIfLayerConfigBroken = (): void => {
    const loadError = layerService.getLoadError();
    if (!loadError || loadError === lastLayerLoadErrorShown) {
      if (!loadError) { lastLayerLoadErrorShown = null; }
      return;
    }
    lastLayerLoadErrorShown = loadError;
    telemetry.error('layersInvalid');
    void vscode.window.showWarningMessage(
      `ERD Studio: ${semanticDir}/layers.json could not be loaded (${loadError}). ` +
      'Default layers are shown until the file is fixed; layer changes are disabled to avoid overwriting it.',
      'Open layers.json',
    ).then(choice => {
      if (choice === 'Open layers.json') {
        void vscode.window.showTextDocument(vscode.Uri.file(layerService.getConfigPath()));
      }
    });
  };
  warnIfLayerConfigBroken();

  // -------------------------------------------------------------------------
  // File watchers
  // -------------------------------------------------------------------------
  // No manifest / catalog / dbt source / dbt_project.yml watchers without dbt.
  activationPhase = 'Watchers';
  const fileWatcherService = new FileWatcherService(workspaceRoot, semanticDir, dbtConfig, undefined, { dbt: hasDbt });

  // Manifest changed → refresh open editors
  let manifestRetryTimeout: ReturnType<typeof setTimeout> | undefined;
  let manifestChangeGen = 0;
  const manifestChangedSubscription = fileWatcherService.onManifestChanged(guardRefresh('Manifest',
    async () => {
      // Captured before any await: the refresh below can outlast the grace on a
      // large project. A Run dbt parse / compile run says it finished itself.
      const fromDbtRun = isDbtRunActiveOrRecent(workspaceRoot);
      const gen = ++manifestChangeGen;
      // isMissing reflects the last load, before this change (#113).
      const wasMissing = manifestService.isMissing;
      manifestService.invalidate();
      // As for the schema yml: a check reads the manifest a shared-name table is matched by.
      scheduleCheckAfterDbtChange();
      if (!manifestAppearanceCounted) {
        let existsNow = false;
        try { existsNow = fs.existsSync(manifestService.getManifestPath(workspaceRoot)); } catch { /* treat as absent */ }
        const appeared = manifestAppearanceFeature(wasMissing, existsNow, getLastDbtParseLaunchAt(), Date.now());
        if (appeared) {
          manifestAppearanceCounted = true;
          telemetry.feature(appeared);
        }
      }
      await editorProvider.refreshAllOpenSubjectAreas();

      // Superseded by a newer file-change event during the await
      if (gen !== manifestChangeGen) { return; }

      // No diagram open: nothing was redrawn and the manifest was not read, so
      // there is nothing true to say about either (a deleted or half-written
      // one would be announced as updated). The next open reads it.
      if (!editorProvider.hasOpenCanvas()) { return; }

      if (manifestService.isMissing) {
        // Definitive (dbt clean / target removed) — no retry, no stale data.
        void vscode.window.showWarningMessage(
          `dbt manifest removed (${manifestDisplayPath(workspaceRoot, dbtConfig)}). ` +
            'Your dbt models and relationships still come from your schema .yml files. ' +
            'Run dbt parse to write it again, or dbt docs generate for warehouse types.',
          RUN_DBT_PARSE_ACTION,
        ).then(pick => { if (pick === RUN_DBT_PARSE_ACTION) { void runDbtParse(workspaceRoot); } });
        return;
      }

      if (manifestService.isStale) {
        // Manifest likely mid-write by dbt — deduplicate and retry once after 2s
        clearTimeout(manifestRetryTimeout);
        manifestRetryTimeout = setTimeout(async () => {
          const retryGen = manifestChangeGen;
          try {
            manifestService.invalidate();
            await editorProvider.refreshAllOpenSubjectAreas();
            // Superseded by a newer event during retry
            if (retryGen !== manifestChangeGen) { return; }
            if (!manifestService.isStale) {
              if (!fromDbtRun) {
                void vscode.window.showInformationMessage(
                  'dbt manifest updated. Graphs refreshed with latest dbt model data.',
                );
              }
            } else {
              void vscode.window.showWarningMessage(MANIFEST_STILL_WRITING_MESSAGE, RUN_DBT_PARSE_ACTION)
                .then((pick) => { if (pick === RUN_DBT_PARSE_ACTION) { void runDbtParse(workspaceRoot); } });
            }
          } catch (err) {
            log.error('[ERD Studio] Manifest retry failed:', err);
            telemetry.error('manifestRetryFailed');
            void vscode.window.showWarningMessage(MANIFEST_RETRY_FAILED_MESSAGE, RELOAD_WINDOW_BUTTON)
              .then((pick) => { if (pick === RELOAD_WINDOW_BUTTON) { void vscode.commands.executeCommand('workbench.action.reloadWindow'); } });
          }
        }, 2000);
      } else if (!fromDbtRun) {
        void vscode.window.showInformationMessage(
          'dbt manifest updated. Graphs refreshed with latest dbt model data.',
        );
      }
    },
  ));

  // Catalog changed → refresh open editors, SILENTLY. `dbt docs generate`
  // writes manifest.json and catalog.json minutes apart and the manifest
  // handler above already announces itself; a second toast for the same command
  // would say nothing new.
  const catalogChangedSubscription = fileWatcherService.onCatalogChanged(guardRefresh('Catalog', async () => {
    catalogService.invalidate();
    await editorProvider.refreshAllOpenSubjectAreas();
  }));

  // Usage telemetry (#329): where each outside change below came from (git,
  // a save in this window, the disk, or no readable repository), as presence
  // keys. One look at the repository's HEAD per burst, a few seconds after
  // it; never throws into a refresh, and reads nothing while telemetry is off.
  const outsideChanges = new OutsideChangeRecorder({
    repoFrom: fullSemanticDirPath,
    enabled: () => telemetry.enabled(),
    record: (feature) => telemetry.featureQuiet(feature, true),
    // A canvas's undo or redo brings back (or removes) files with no own write recorded.
    restoredAt: () => editorProvider.lastUndoRedoAt(),
  });
  const noteOutsideChange = (kind: OutsideChangeKind, fsPath: string): void => {
    // A file Convert Project to DBML deleted is back: Edit > Undo of Convert,
    // which also deletes the .dbml files it wrote. None of it is counted.
    if (convertedSourcesHere.has(path.resolve(fsPath))) outsideChanges.noteRestored();
    outsideChanges.note(kind, fsPath);
  };

  // A DBML relationships file changed externally: its Refs may belong to any
  // table (a Ref attaches wherever its owner is, from any file), so every open
  // canvas is redrawn (§5.4). Never a table event. Only that file's reading is
  // dropped (with the attach memo): the other files are checked against the
  // disk on every read regardless, so a redraw never parses an unchanged one.
  const relationshipsChangedSubscription = fileWatcherService.onRelationshipsChanged(guardRefresh('Table', async ({ uri }) => {
    noteOutsideChange('change', uri.fsPath);
    draftGeneration.bump();
    tableLibraryService.invalidateRelationships(uri.fsPath);
    await editorProvider.refreshAllOpenSubjectAreas();
    treeProvider.refresh();
    tableLibraryProvider.refresh();
    refreshContextKeys();
  }));

  // A `.yml` table or `.json` diagram ERD Studio did not write appeared in a
  // DBML project: most likely an AI helper set up before 2.0 (§5.4). Said
  // once per session; the file is never converted or deleted.
  let foreignFormatWarned = false;
  const foreignFormatSubscription = fileWatcherService.onForeignFormatCreated(({ uri }) => {
    // New Diagram writes its `.json` outside the own-write tracker and marks
    // it here instead (the change event below consumes the mark, after this
    // one; Rename records own writes, and drops its mark itself): ERD
    // Studio's own file is never blamed on a helper.
    if (foreignFormatWarned || knownStorage !== 'dbml' || subjectAreasCreatedHere.has(uri.fsPath)) return;
    // A file Convert Project to DBML deleted, back after Edit > Undo: not a helper's.
    if (convertedSourcesHere.has(path.resolve(uri.fsPath))) return;
    foreignFormatWarned = true;
    telemetry.featureOnce('dbmlForeignFormatWarned');
    const shown = path.relative(workspaceRoot, uri.fsPath).split(path.sep).join('/');
    void vscode.window.showWarningMessage(
      `A YAML/JSON file was just added to this DBML project (${shown}). It was probably written by an AI helper set up with an ` +
        'older ERD Studio, or by a teammate or another window on an older ERD Studio (they need this version or later to write DBML). ' +
        'Update the AI helper files so they write DBML?',
      'Update AI Helper Files',
      'Not Now',
    ).then((choice) => {
      if (choice !== 'Update AI Helper Files') return;
      const harnessService = new HarnessService(semanticDir);
      runHarnessInstalls(
        harnessService.detectStale(workspaceRoot),
        (target) => harnessService.install(workspaceRoot, target, true),
        { workspaceRoot, verb: 'update', title: UPDATE_HELPERS_TITLE },
        (results) => void vscode.window.showInformationMessage(
          results.length > 0 ? `ERD Studio: Updated ${results.length} AI helper file(s) to v${HARNESS_VERSION}.` : 'ERD Studio: The AI helper files are up to date.',
        ),
      );
    });
  });

  // Semantic file changed externally → refresh tree view + model library
  const semanticChangedSubscription = fileWatcherService.onSemanticFileChanged(guardRefresh('Diagram', ({ uri, created }) => {
    draftGeneration.bump();
    // A change to a diagram file reaches an open canvas through its document
    // (a DBML diagram's positions are in it too, in its erd_layout).
    // A domain file ERD Studio did not write appeared: an AI assistant, a hand
    // edit or a git pull. createDomain writes outside the own-write tracker,
    // so it marks its path in subjectAreasCreatedHere instead.
    if (created) {
      if (!subjectAreasCreatedHere.delete(uri.fsPath)) {
        telemetry.feature('domainCreatedExternal');
        noteOutsideChange('create', uri.fsPath);
      }
    } else if (classifyWatchedSemanticPath(fullSemanticDirPath, uri.fsPath) === 'domain') {
      // An existing diagram file changed (a template or .sync-plan.json is not one).
      noteOutsideChange('change', uri.fsPath);
    }
    // A canvas showing "deleted or renamed" whose file is back redraws (#161).
    editorProvider.syncSubjectAreaFilePresence();
    // A canvas whose document is not following its file (left unsaved by a
    // failed save, or never synced) is redrawn from the file. Never writes.
    void editorProvider.syncSubjectAreaWithDisk(uri.fsPath).catch((err) => {
      log.error('[ERD Studio] Redraw of a diagram from its file failed:', err);
      telemetry.error('loggedErrorAtRedraw');
    });
    treeProvider.invalidateSubjectArea(uri.fsPath);
    treeProvider.refresh();
    tableLibraryProvider.refresh();
    // A pulled/created .erd-studio/ must reveal the view/title buttons without a reload
    refreshContextKeys();
    // A diagram changed outside ERD Studio (a branch switch, a pull, an assistant): check selectors.yml, never write it.
    selectorsService.scheduleCheck();
  }));

  // A .dbml saved where ERD Studio reads no file (a table outside a schema
  // folder, a folder too deep): nothing to redraw, but the open canvases say
  // the file is not read, so it never looks like a reload that failed.
  const unreadFileSubscription = fileWatcherService.onUnreadFileChanged(({ uri }) => {
    editorProvider.noteUnreadFile(uri.fsPath);
  });

  // A relationships file saved in THIS window (typed and saved, formatted or
  // auto-saved here): an open logical canvas whose diagram now needs to
  // import it gets the import added, as Add the import does (one edit, one
  // undo step). A change that only reaches the disk (git, another program,
  // an assistant writing the file) fires no save event and never writes: the
  // strip offers the button. ERD Studio's own saves are skipped inside.
  const savedDocumentSubscription = vscode.workspace.onDidSaveTextDocument((document) => {
    try {
      editorProvider.noteDocumentSaved(document);
    } catch (err) {
      log.warn('[ERD Studio] Could not check a saved file for relationships imports:', err);
    }
    // #329: a file saved here that the watcher then reports is the editor's,
    // not the disk's. ERD Studio's own saves are not.
    if (document.uri.scheme === 'file' && !isErdStudioSaving(document.uri) && !ownWrites.isPending(document.uri.fsPath)) {
      outsideChanges.noteHandledHere(document.uri.fsPath);
    }
    // selectors.yml saved by hand: the status item follows what it now says.
    if (document.uri.scheme === 'file' && samePath(document.uri.fsPath, selectorsService.filePath)) {
      selectorsService.scheduleCheck();
    }
  });
  // #329: a file renamed or deleted in this window (the Explorer) is the editor's too.
  const filesRenamedHereSubscription = vscode.workspace.onDidRenameFiles((event) => {
    for (const { oldUri, newUri } of event.files) {
      outsideChanges.noteHandledHere(oldUri.fsPath);
      outsideChanges.noteHandledHere(newUri.fsPath);
    }
  });
  const filesDeletedHereSubscription = vscode.workspace.onDidDeleteFiles((event) => {
    for (const uri of event.files) outsideChanges.noteHandledHere(uri.fsPath);
  });

  // Rename Subject Area records its created and deleted files as own writes,
  // so the watcher skips them: the side effects its change and delete events
  // drive are issued here instead, and the created-here marks it would have
  // consumed are dropped (the own write already keeps the foreign-format
  // warning quiet for these paths).
  const afterSubjectAreaRename = (
    oldFilePath: string,
    created: readonly string[],
    applied: { created: readonly string[]; deleted: readonly string[] },
  ): void => {
    for (const filePath of applied.created) ownWrites.recordWrite(filePath);
    for (const filePath of applied.deleted) ownWrites.recordDelete(filePath);
    for (const filePath of created) subjectAreasCreatedHere.delete(filePath);
    editorProvider.syncSubjectAreaFilePresence();
    treeProvider.invalidateSubjectArea(oldFilePath);
    treeProvider.refresh();
    tableLibraryProvider.refresh();
    refreshContextKeys();
  };

  // A DBML move's edit, with every open canvas held while it applies. Half-way
  // through, a moved table's new file exists and its old one is not deleted
  // yet; a canvas redrawn then (an open diagram the edit changes) would warn
  // that the table is defined twice, and a warning shown is never taken back.
  // The callers redraw every canvas once after.
  const applyHeldLifecycleWrites = async (...args: Parameters<typeof applyLifecycleWrites>): ReturnType<typeof applyLifecycleWrites> => {
    const release = editorProvider.holdRefreshes();
    let result: Awaited<ReturnType<typeof applyLifecycleWrites>> | undefined;
    try {
      result = await applyLifecycleWrites(...args);
      return result;
    } finally {
      // A rejected edit was put back: the callers return without redrawing.
      if (release() && !result?.ok) void editorProvider.refreshAllOpenSubjectAreas();
    }
  };

  // Move Table and Move Diagram to Layer: the host's half (apply, refresh).
  const moveDbmlDeps: MoveDbmlDeps = {
    workspaceRoot,
    semanticRoot: fullSemanticDirPath,
    tableLibraryService,
    layers: () => layerService.getAllLayers().map((l) => ({ id: l.id, label: l.label })),
    readText: openOrDiskText,
    dirtyFiles,
    applyWrites: (writes) => applyHeldLifecycleWrites(writes, fullSemanticDirPath),
    afterTablesMoved: async (writes) => {
      // Own writes, so the watchers skip them: the refreshes they would drive happen here.
      for (const w of writes) treeProvider.invalidateSubjectArea(w.path);
      tableLibraryService.invalidateCache();
      tableLibraryProvider.refresh();
      treeProvider.refresh();
      refreshContextKeys();
      await editorProvider.refreshAllOpenSubjectAreas();
    },
    afterDiagramMoved: async (oldPath) => {
      afterSubjectAreaRename(oldPath, [], { created: [], deleted: [] });
      selectorsService.scheduleRegenerate();
    },
  };

  // New Table… and New Schema… from the Table Library: the host's half (apply, refresh, show).
  const newTableDeps: NewTableDeps = {
    workspaceRoot,
    semanticRoot: fullSemanticDirPath,
    tableLibraryService,
    storage: () => projectStorageOf(tableLibraryService),
    layers: moveDbmlDeps.layers,
    readText: openOrDiskText,
    dirtyFiles,
    applyWrites: moveDbmlDeps.applyWrites,
    afterCreated: moveDbmlDeps.afterTablesMoved,
    show: async (name, filePath) => {
      try {
        // Its row, when the view's filter shows it (the filter is the user's: never cleared here); then its file.
        // By its file: another schema folder may have a table of its name.
        const node = tableLibraryProvider.findTableNode(name, filePath);
        if (node && tableLibraryView?.visible) await tableLibraryView.reveal(node, { select: true, focus: false });
        else if (node && glassSidebar.visible) await glassSidebar.reveal('tables', node);
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(filePath));
      } catch (err) {
        log.warn('[ERD Studio] New Table: the new table could not be shown:', err);
      }
    },
  };

  // A .dbml file (or a folder of them) moved or renamed in the Explorer: the
  // files that point at it follow, by `erdStudio.dbml.updateReferencesOnMove`.
  // ERD Studio's own edits are left alone (`ownFileOperations`).
  const explorerMoveDeps: ExplorerMoveDeps = {
    workspaceRoot,
    semanticRoot: fullSemanticDirPath,
    tableLibraryService,
    layers: moveDbmlDeps.layers,
    storage: () => projectStorageOf(tableLibraryService),
    readText: openOrDiskText,
    dirtyFiles,
    takeOwnRename: (from, to) => ownFileOperations.takeOwnRename(from, to),
    applyWrites: (writes, renames = []) => applyHeldLifecycleWrites(writes, fullSemanticDirPath, renames),
    afterUpdated: moveDbmlDeps.afterTablesMoved,
    saveFile: async (filePath) => {
      if (!(await saveDocumentByUri(vscode.Uri.file(filePath)))) return false;
      ownWrites.recordWrite(filePath);
      return true;
    },
  };
  context.subscriptions.push(vscode.workspace.onDidRenameFiles((event) => onDbmlFilesRenamed(explorerMoveDeps, event.files).catch((err) => {
    log.error('[ERD Studio] Following an Explorer move failed:', err);
    telemetry.error('loggedErrorAtExplorerMove');
  })));

  // The editor wrote a domain (and possibly model files) itself. Those writes
  // are recorded as own writes so the watchers skip them (a watcher-driven
  // refresh would send a second, identical domainLoaded and clear the user's
  // column selection), so the side effects the watcher used to drive are
  // issued here directly instead.
  const editorWroteSubscription = editorProvider.onDidWriteSubjectArea(({ uri, modelLibraryChanged, layoutOnly }) => {
    // A drag, an auto layout or a note moved or resized: positions only,
    // which neither tree shows. Refreshing them anyway re-rendered both
    // sidebars after every move.
    if (layoutOnly) return;
    treeProvider.invalidateSubjectArea(uri.fsPath);
    treeProvider.refresh();
    // The Model Library lists a "N domains" count and the referencing domain
    // names per model, so ANY domain write can change what it shows — adding or
    // removing a model reference changes the count without creating or deleting
    // a yml file. Refresh on every write; `modelLibraryChanged` only gates the
    // context keys, which turn on the view itself and can only change when a
    // file appears or disappears.
    tableLibraryProvider.refresh();
    if (modelLibraryChanged) {
      refreshContextKeys();
    }
  });

  // Domain file(s) deleted → flag open canvases, refresh tree + model library, prompt for tag cleanup.
  // The watcher coalesces a delete storm (branch switch) into one event and
  // filters out layers.json / templates / logical-models / .sync-plan.json, so
  // one toast covers the whole burst and only real domain files trigger it.
  // NOTE: reconcileAll() is NOT called automatically here because git operations
  // (pull, checkout, merge, rebase) trigger file-delete events on Windows (delete-
  // then-rename) and macOS (atomic rename via FSEvents), causing mass YAML
  // modifications. Instead, offer to run the manual sync command.
  const semanticDeletedSubscription = fileWatcherService.onSemanticFileDeleted(guardRefresh('Diagram', ({ uris }) => {
    draftGeneration.bump();
    // An open canvas whose file is gone says so at once, instead of staying
    // editable until a refresh fails (#161).
    editorProvider.syncSubjectAreaFilePresence();
    for (const uri of uris) {
      treeProvider.invalidateSubjectArea(uri.fsPath);
    }
    treeProvider.refresh();
    tableLibraryProvider.refresh();
    refreshContextKeys();
    // A diagram whose name is back in the other format (Undo of Convert
    // Project to DBML restores each .json as it deletes the .dbml) was not
    // removed.
    const removed = removedSubjectAreaPaths(uris.map((u) => u.fsPath), fs.existsSync);
    for (const filePath of removed) noteOutsideChange('change', filePath);
    if (removed.length === 0) return;
    // The removed diagram's selector is now stale: the status item says so
    // when the project has a selectors.yml. No prompt: a branch switch
    // deletes files too, and nothing here writes.
    selectorsService.scheduleCheck();
  }));

  // layers.json changed externally (git pull, manual edit, delete) → drop the
  // cached layer list so the tree, decorations and domain listing pick up the
  // new layers; warn if the file is now unreadable.
  const layerConfigChangedSubscription = fileWatcherService.onLayerConfigChanged(guardRefresh('Layers', async () => {
    draftGeneration.bump();
    layerService.invalidateCache();
    treeProvider.invalidateSubjectArea();
    treeProvider.refresh();
    tableLibraryProvider.refresh();
    decorationProvider.refresh();
    refreshContextKeys();
    warnIfLayerConfigBroken();
    // A layer's id is part of its diagrams' selector names.
    selectorsService.scheduleCheck();
    // The open canvases draw the layer's label and colour, and a diagram
    // opens only in a configured layer: they follow the file too. Never writes.
    await editorProvider.refreshAllOpenSubjectAreas();
  }));

  // fields.yml (the project's field list) changed outside ERD Studio → drop
  // the cached list and redraw the open canvases with it. Never writes.
  const fieldsConfigChangedSubscription = fileWatcherService.onFieldsConfigChanged(guardRefresh('Layers', () => {
    void editorProvider.onFieldsFileChanged().catch((err) => {
      log.error('[ERD Studio] Redraw after a fields.yml change failed:', err);
      telemetry.error('loggedErrorAtRedraw');
    });
  }));

  // Table files changed outside ERD Studio → refresh the diagrams that use
  // them and the views, once per watcher batch: Edit > Undo of Convert
  // reports 1,100 tables in one batch while it is still deleting files, and
  // per-table work listed the library again for every one of them.
  const logicalModelChangedSubscription = fileWatcherService.onTablesChanged(guardRefresh('Table', ({ tables: changed }) => {
    // A created or deleted table file arrives here too: each is a change to the model.
    for (const t of changed) noteOutsideChange('change', t.uri.fsPath);
    draftGeneration.bump();
    const names = changed.map((t) => t.modelName);
    // By name, and by each changed file's own path: a name two schema folders share is two files.
    tableLibraryService.invalidateTables(names, changed.map((t) => t.uri.fsPath));
    // Batched: a bulk change (git checkout, an assistant's edit) redraws each canvas once.
    for (const name of names) editorProvider.queueTableRefresh(name);
    treeProvider.refresh();
    tableLibraryProvider.refresh();
    // Re-evaluate context key so the Model Library view appears if logical-models/ was just created
    refreshContextKeys();
    // A table's name or schema is what its diagrams' selectors list: check, never write.
    selectorsService.scheduleCheck();
  }));

  // Many project files changing at once (Edit > Undo of Convert Project to
  // DBML, a branch switch): the watcher holds its events until the files are
  // quiet, and the canvases, sidebar views and context keys wait with them,
  // as they do for Convert's own write. One refresh of each after.
  let releaseBulkChange: (() => boolean) | undefined;
  const bulkChangeStartedSubscription = fileWatcherService.onBulkChangeStarted(() => {
    if (releaseBulkChange) return;
    const canvases = editorProvider.holdRefreshes();
    const views = viewRefreshes.hold();
    releaseBulkChange = () => { const dropped = canvases(); views(); return dropped; };
  });
  const bulkChangeSettledSubscription = fileWatcherService.onBulkChangeSettled(({ reported }) => {
    const release = releaseBulkChange;
    releaseBulkChange = undefined;
    const dropped = release?.() ?? false;
    // Outside changes, or a redraw asked for meanwhile (Convert's own, after
    // its write, when the burst of its own files outlasted its hold); our own
    // writes alone were already drawn.
    if (reported > 0 || dropped) void editorProvider.refreshAllOpenSubjectAreas();
  });

  // dbt schema .yml changed → refresh physical stage
  const dbtYmlChangedSubscription = fileWatcherService.onDbtYmlChanged(guardRefresh('DbtYml',
    async () => {
      ymlParserService.invalidate();
      // The dbt model a table whose name two schema folders share is written as comes from it.
      scheduleCheckAfterDbtChange();
      await editorProvider.refreshAllOpenSubjectAreas();
    },
  ));

  // selectors.yml created, changed or deleted (a branch switch, a hand edit,
  // a teammate's regenerate pulled): the status item follows the file. Only
  // ever a check: ERD Studio's own write fires this too, and finds it current.
  const selectorsFileChangedSubscription = fileWatcherService.onSelectorsFileChanged(() => {
    selectorsService.scheduleCheck();
  });

  // dbt_project.yml path config changed → suggest window reload
  const projectChangedSubscription = fileWatcherService.onProjectConfigChanged(() => {
    void vscode.window.showWarningMessage(
      'dbt_project.yml path configuration changed (target-path / model-paths / seed-paths / snapshot-paths). A window reload is needed to pick up the new paths.',
      'Reload Window',
    ).then(action => {
      if (action === 'Reload Window') {
        void vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    });
  });

  // erdStudio.* settings are read once at activation (semanticDir feeds every
  // service constructor), so a mid-session change needs a window reload.
  const activationSettings = {
    semanticDir,
    projectPath: getErdStudioSetting('projectPath', ''),
  };
  const configChangedSubscription = vscode.workspace.onDidChangeConfiguration((e) => {
    if (!e.affectsConfiguration('erdStudio') && !e.affectsConfiguration('dbtSemantic')) {
      return;
    }
    const nextSemanticDir = getErdStudioSetting('semanticDir', '.erd-studio');
    const nextProjectPath = getErdStudioSetting('projectPath', '');
    if (
      nextSemanticDir === activationSettings.semanticDir &&
      nextProjectPath === activationSettings.projectPath
    ) {
      return;
    }
    void vscode.window.showWarningMessage(
      'ERD Studio settings changed (semanticDir / projectPath). A window reload is needed for the new values to take effect.',
      'Reload Window',
    ).then(action => {
      if (action === 'Reload Window') {
        void vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    });
  });

  /**
   * "Migrate Subject Areas to the Central Table Library": v4 → v5, prompted
   * (unless `confirmed`: the activation prompt or Migrate Again already
   * asked). True when every diagram was converted; a partial run names each
   * file it left and why, and is false so a chained step (the file naming,
   * Convert to DBML) stops (#243). A throw is counted and rethrown, for the
   * caller's own message.
   */
  const migrateToV5 = async (options: { confirmed?: boolean } = {}): Promise<boolean> => {
    if (!options.confirmed) {
      const v4Count = migrationService.findV4SubjectAreas().length;
      const confirm = await vscode.window.showWarningMessage(
        `${v4Count} diagram file(s) still keep their tables inside the diagram, the format from before the Table Library. ` +
        'Migrating moves each table into its own file in the Table Library, and the diagrams then list their tables by name. ' +
        'This cannot be undone automatically.',
        'Migrate Now',
        'Cancel',
      );
      if (confirm !== 'Migrate Now') return false;
    }

    let result: ReturnType<typeof migrationService.migrate>;
    try {
      result = migrationService.migrate();
    } catch (err) {
      telemetry.error('migrationFailed');
      // Table files it wrote before the throw are on disk: show them.
      tableLibraryProvider.refresh();
      throw err;
    }
    telemetry.feature('migrateV5');
    const report = describeMigrationResult(result, workspaceRoot);
    const actions: Record<string, () => unknown> = {};
    if (report.openFile) {
      const file = report.openFile;
      actions[OPEN_FILE_BUTTON] = () => vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
    }
    if (report.migrateAgain) actions[MIGRATE_AGAIN_BUTTON] = () => runMigrateToV5Command({ confirmed: true });
    const show = (m: string, ...items: string[]) => (report.level === 'warning'
      ? vscode.window.showWarningMessage(m, ...items)
      : vscode.window.showInformationMessage(m, ...items));
    showErrorWithActions(show, report.message, actions, (choice, err) => {
      log.error(`[ERD Studio] ${MIGRATE_V5_TITLE}: "${choice}" failed:`, err);
      telemetry.error('loggedErrorAtFailureAction');
    });

    treeProvider.refresh();
    tableLibraryProvider.refresh();
    await editorProvider.refreshAllOpenSubjectAreas();
    selectorsService.scheduleRegenerate();
    return result.skipped.length === 0;
  };

  /**
   * The command and the activation prompt (#243): `migrateToV5`, and a throw
   * said as ours with Send Feedback and Try Again, never VS Code's generic
   * "command failed". True when every diagram was converted.
   */
  const runMigrateToV5Command = async (options: { confirmed?: boolean } = {}): Promise<boolean> => {
    try {
      return await migrateToV5(options);
    } catch (err) {
      log.error(`[ERD Studio] ${MIGRATE_V5_TITLE} failed:`, err);
      const cause = err instanceof MigrationFailed ? err.cause : err;
      const modelsCreated = err instanceof MigrationFailed ? err.modelsCreated : 0;
      showErrorWithActions(
        (m, ...items) => vscode.window.showErrorMessage(m, ...items),
        migrationFailedMessage(modelsCreated),
        {
          [SEND_FEEDBACK_BUTTON]: () => vscode.commands.executeCommand('erdStudio.reportBug', feedbackPrefill(MIGRATE_V5_TITLE, 'while migrating', cause)),
          [TRY_AGAIN_BUTTON]: () => runMigrateToV5Command({ confirmed: true }),
        },
        (choice, actionErr) => {
          log.error(`[ERD Studio] ${MIGRATE_V5_TITLE}: "${choice}" failed:`, actionErr);
          telemetry.error('loggedErrorAtFailureAction');
        },
      );
      return false;
    }
  };

  /** "Migrate to the New File Naming" (#182): v5 → v6, prompted. */
  const migrateNaming = () => migrateToTableNaming({
    workspaceRoot,
    semanticDir,
    subjectAreaService,
    tableLibraryService,
    version: currentVersion,
    migrateToV5: () => migrateToV5(),
    // The canvases, and the sidebar views and context keys (one refresh after, not one per moved file).
    holdRefreshes: () => {
      const canvases = editorProvider.holdRefreshes();
      const views = viewRefreshes.hold();
      return () => { canvases(); views(); };
    },
    onMigrated: async (paths) => {
      for (const p of paths) treeProvider.invalidateSubjectArea(p);
      refreshContextKeys();
      tableLibraryProvider.refresh();
      treeProvider.refresh();
      selectorsService.scheduleRegenerate();
      await editorProvider.refreshAllOpenSubjectAreas();
    },
  });
  editorProvider.setNamingMigration(
    () => planProjectNamingMigration({ workspaceRoot, semanticDir, subjectAreaService, tableLibraryService }),
    () => projectNamingOf(path.join(workspaceRoot, semanticDir), tableLibraryService),
    async () => (await migrateNaming()) === 'migrated',
    currentVersion,
  );

  /** "Convert Project to DBML" (native DBML storage, §6.2): YAML/JSON → DBML, prompted. */
  const convertToDbml = () => convertProjectToDbml({
    workspaceRoot,
    semanticDir,
    tableLibraryService,
    migrateToV5: () => migrateToV5(),
    holdRefreshes: () => editorProvider.holdRefreshes(),
    holdViewRefreshes: () => viewRefreshes.hold(),
    workspaceState: context.workspaceState,
    closeCanvasesOf: (paths) => editorProvider.closeCanvasesOf(paths),
    hasDbt,
    onConverted: async (paths) => {
      for (const p of paths) {
        if (p.endsWith('.yml') || p.endsWith('.json')) convertedSourcesHere.add(path.resolve(p));
      }
      for (const p of paths) treeProvider.invalidateSubjectArea(p);
      layerService.invalidateCache();
      refreshContextKeys();
      tableLibraryProvider.refresh();
      treeProvider.refresh();
      selectorsService.scheduleRegenerate();
      await editorProvider.refreshAllOpenSubjectAreas();
    },
  });
  // A restored canvas's Convert / naming offer and activation's own prompt share one per window.
  editorProvider.setSessionPrompts(sessionPrompts);
  editorProvider.setDbmlConversion(
    () => countDbmlConversionCandidates(workspaceRoot, semanticDir),
    async () => (await convertToDbml()) === 'converted',
    () => dbmlConversionGoesNowhere(context.workspaceState, workspaceRoot, semanticDir),
  );

  // After Import from dbt or Import DBML writes a new diagram and its tables.
  // Every file was recorded as an own write, so the watchers stay quiet;
  // issue their refreshes here, as createDomain does.
  const refreshAfterNewSubjectArea = ({ domainPath, modelNames, changedModelNames }: {
    domainPath: string; modelNames: string[]; changedModelNames: string[];
  }): void => {
    // The user just made this diagram: its first open's automatic layout is saved with it.
    editorProvider.saveFirstLayoutWhenOpened(domainPath);
    layerService.invalidateCache();
    treeProvider.invalidateSubjectArea(domainPath);
    treeProvider.refresh();
    if (modelNames.length > 0 || changedModelNames.length > 0) { tableLibraryProvider.refresh(); }
    // A new table file may be one an open diagram already references
    // (a placeholder until now), and an existing one that gained a library
    // relationship is drawn in every open diagram holding both ends; the
    // table watcher skipped both own writes.
    for (const name of [...modelNames, ...changedModelNames]) { void editorProvider.refreshSubjectAreasReferencingTable(name); }
    decorationProvider.refresh();
    refreshContextKeys();
    selectorsService.scheduleRegenerate();
  };

  /**
   * A layer the sidebar showed that layers.json no longer has (#229): the
   * sidebar was stale, so it is refreshed. When layers.json can't be read the
   * layer may well be in it, so that is what is said instead.
   */
  const showLayerGone = (title: string, layerId: string): void => {
    layerService.invalidateCache();
    const loadError = layerService.getLoadError();
    if (loadError && layerService.configFileExists()) {
      const err = new LayersFileUnreadableError(loadError);
      showCommandFailure(layersFailure(title, err, {
        workspaceRoot, layersPath: layerService.getConfigPath(), doing: 'while reading layers.json', outcome: 'Nothing was changed.',
      }), err);
      return;
    }
    treeProvider.refresh();
    decorationProvider.refresh();
    showCommandFailure(layerGone(title, layerId), undefined);
  };

  /**
   * New Diagram's write: the ERD folder, the layer folder and the diagram
   * file, then open it. Its own step so a failure's Try Again re-runs it with
   * the answers already given, never the questions (#229). The file is
   * `.dbml` in a project that writes DBML (a new, empty one too, §3.2), else
   * the JSON diagram as before.
   */
  const createDiagramFile = async (layer: string, slug: string, description: string, modelFolder: string | undefined): Promise<void> => {
    const layerDir = path.join(workspaceRoot, semanticDir, layer);
    const dbml = tableLibraryService.writesDbml();
    // A DBML diagram is `<layer>/diagrams/<slug>.dbml` (§1.1); a JSON one `<layer>/<slug>.json`.
    const jsonPath = path.join(layerDir, `${slug}.json`);
    const dbmlPath = path.join(fullSemanticDirPath, ...diagramFilePath(layer, slug).split('/'));
    const filePath = dbml ? dbmlPath : jsonPath;
    const fileDir = path.dirname(filePath);
    const retry = (): Promise<void> => createDiagramFile(layer, slug, description, modelFolder);
    // The name box checked the diagrams it knew; this one appeared since, or
    // is a file the sidebar cannot list.
    const nameTaken = (existing: string): void => {
      const layerLabel = layerService.getLayer(layer)?.label ?? layer;
      showCommandFailure(
        { title: NEW_DIAGRAM_TITLE, message: diagramNameTakenMessage(slug, layerLabel), buttons: [OPEN_IT_BUTTON, CHOOSE_ANOTHER_NAME_BUTTON], code: 'newDiagramNameTaken' },
        undefined,
        {
          openIt: () => vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(existing), SUBJECT_AREA_EDITOR_VIEW_TYPE),
          chooseAnother: () => vscode.commands.executeCommand('erdStudio.createDomain', layer),
        },
      );
    };
    // One name per diagram, whatever its format: `<slug>.json` beside `diagrams/<slug>.dbml` would be two.
    const otherFormat = dbml ? jsonPath : dbmlPath;
    if (fs.existsSync(otherFormat)) {
      nameTaken(otherFormat);
      return;
    }

    // A folder with no ERD data yet (a plain folder, or a dbt project
    // never set up): New Diagram is the explicit action that makes the
    // ERD folder, with the default layers.json first, as Import from dbt and
    // Import DBML do. Removed again if the diagram cannot be written, as is
    // a layer folder made for it.
    // (Its README.md too, in a DBML project: removed with the folder.)
    const createdSemanticDir = !fs.existsSync(fullSemanticDirPath);
    const createdLayerDir = !fs.existsSync(layerDir);
    const createdFileDir = fileDir !== layerDir && !fs.existsSync(fileDir);
    const undoFolders = (): void => {
      if (createdSemanticDir) {
        try { fs.rmSync(fullSemanticDirPath, { recursive: true, force: true }); } catch { /* leave it */ }
        layerService.invalidateCache();
        return;
      }
      if (createdFileDir) {
        try { fs.rmdirSync(fileDir); } catch { /* not empty, or never made: leave it */ }
      }
      if (createdLayerDir) {
        try { fs.rmdirSync(layerDir); } catch { /* not empty, or never made: leave it */ }
      }
    };
    const failed = (err: unknown, doing: string): void => {
      undoFolders();
      showCommandFailure(writeFailure(NEW_DIAGRAM_TITLE, err, {
        workspaceRoot, target: filePath, doing, outcome: 'Nothing was created.', retry: true,
      }), err, { retry });
    };
    try {
      // Every way a 2.0 project is created writes layers.json (§3.3): a DBML
      // project's own is written when it is missing, not only with the folder.
      if (createdSemanticDir || (dbml && !fs.existsSync(path.join(fullSemanticDirPath, 'layers.json')))) {
        await layerService.saveConfig(layerService.getAllLayers());
        layerService.invalidateCache();
      }
      // A DBML project this command starts gets the README that says what the folder is (§1.7): only ever created.
      if (createdSemanticDir && dbml) {
        const readme = semanticReadmeCreate(fullSemanticDirPath, (p) => fs.existsSync(p), layerService.getAllLayers());
        if (readme && readme.kind === 'create') fs.writeFileSync(readme.path, readme.text, { encoding: 'utf-8', flag: 'wx' });
      }
      if (createdLayerDir || createdFileDir) {
        fs.mkdirSync(fileDir, { recursive: true });
      }
    } catch (err) {
      failed(err, 'while creating the folder for it');
      return;
    }

    const emptyStage: StageData = { models: [], relationships: [] };
    const domainData: UnifiedSubjectArea = {
      schemaVersion: WRITTEN_SCHEMA_VERSION,
      domain: slug,
      layer,
      description: description.trim(),
      ...(modelFolder ? { modelFolder } : {}),
      logical: { ...emptyStage },
      viewConfig: {},
    };

    try {
      subjectAreasCreatedHere.add(filePath);
      if (dbml) {
        // No layout file yet: it is written when something is placed.
        fs.writeFileSync(filePath, newDbmlSubjectAreaText({
          semanticRoot: fullSemanticDirPath,
          filePath,
          domain: slug,
          description: description.trim(),
          ...(modelFolder ? { modelFolder } : {}),
        }), { encoding: 'utf-8', flag: 'wx' });
      } else {
        // In the naming the project writes (#182): v6 for a new or migrated project.
        const fileData = tableLibraryService.writesTableNaming()
          ? toTableNamingDocument(domainData as unknown as Record<string, unknown>)
          : domainData;
        fs.writeFileSync(filePath, JSON.stringify(fileData, null, 2) + '\n', { encoding: 'utf-8', flag: 'wx' });
      }
      tableLibraryService.invalidateCache();
      telemetry.feature('domainCreated');
      // A blank start in a folder without dbt (logical-only mode).
      if (!hasDbt) { telemetry.feature('blankDiagram'); }
    } catch (err) {
      subjectAreasCreatedHere.delete(filePath);
      if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
        nameTaken(filePath);
        return;
      }
      failed(err, 'while writing the diagram file');
      return;
    }

    // Refresh tree, update an existing selectors.yml, and auto-open the diagram.
    // The semantic dir may have just been created — reveal the title buttons.
    if (createdSemanticDir) {
      decorationProvider.refresh();
    }
    refreshContextKeys();
    treeProvider.refresh();
    selectorsService.scheduleRegenerate();
    // The user just made this diagram: its first open's automatic layout is saved with it.
    editorProvider.saveFirstLayoutWhenOpened(filePath);
    await vscode.commands.executeCommand(
      'vscode.openWith',
      vscode.Uri.file(filePath),
      SUBJECT_AREA_EDITOR_VIEW_TYPE,
    );
  };

  // The deps of each draft-ending flow, shared by its command and the
  // automatic draft (the ERD Studio icon), so both write exactly alike.
  const existingSubjectAreas = () => subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir);
  const validateNewSlug = (value: string, layer: string): string | undefined => validateSubjectAreaSlug(value, layer, existingSubjectAreas());
  /** Why a quiet run (the automatic draft) ended before its draft: counted beside `draftUnavailable`. */
  const quietDrop = (reason: DraftDropReason): void => { telemetry.feature(DRAFT_DROP_FEATURES[reason]); };
  /** The draft an import shows: this host's preview, what opened it, staleness, and stage colours only with dbt. */
  const importDraftFor = (trigger: DraftTrigger, quiet = false): ImportDraftOptions => ({
    preview: draftPreview,
    trigger,
    ...(quiet ? { quiet, quietDrop } : {}),
    generation: () => draftGeneration.value,
    logicalOnly: !hasDbt,
  });
  const dbtDraftFor = (trigger: DraftTrigger, quiet = false): DbtDraftOptions => ({
    preview: draftPreview,
    trigger,
    ...(quiet ? { quiet, quietDrop } : {}),
    generation: () => draftGeneration.value,
  });
  // Every import through Import DBML's flow (a DBML file, SQL scripts or a catalog export, a semantic model):
  // once Keep has written the diagram, its canvas offers the relationships it can suggest (it writes none).
  const refreshAfterImport = (written: { domainPath: string; modelNames: string[]; changedModelNames: string[] }): void => {
    refreshAfterNewSubjectArea(written);
    editorProvider.offerSuggestionsWhenOpened(written.domainPath);
  };
  const importDbmlDeps = (draft?: ImportDraftOptions): ImportDbmlDeps => ({
    workspaceRoot,
    semanticDir,
    layerService,
    subjectAreaService,
    tableLibraryService,
    validateDomainName: validateNewSlug,
    onWritten: refreshAfterImport,
    // "This folder has a DBML file": the one the look counted (never ERD Studio's own export);
    // the quick path drafts it and the Open dialog starts on it, chosen.
    findDefaultFile: () => vscodeFindImportDbmlFile(workspaceRoot, semanticDir, undefined, looks),
    ...(draft ? { draft } : {}),
  });
  const sqlDeps = (draft?: ImportDraftOptions): ImportSqlDdlDeps => ({
    workspaceRoot,
    semanticDir,
    layerService,
    subjectAreaService,
    tableLibraryService,
    extensionPath: context.extensionPath,
    validateDomainName: validateNewSlug,
    onWritten: refreshAfterImport,
    timeLimitMs: sqlImportTimeLimitMs(),
    // The scripts the folder holds now, from the shared look (a new one unless the last is seconds old).
    listImportFiles: () => looks.run(workspaceRoot, QUICK_IMPORT_LOOK_AGE_MS).listing(),
    ...(draft ? { draft } : {}),
  });
  const semanticModelDeps = (draft?: ImportDraftOptions): ImportSemanticModelDeps => ({
    workspaceRoot,
    semanticDir,
    layerService,
    subjectAreaService,
    tableLibraryService,
    validateDomainName: validateNewSlug,
    onWritten: refreshAfterImport,
    ...(draft ? { draft } : {}),
  });
  const dbtDeps = (draft?: DbtDraftOptions): DrawFromDbtDeps => ({
    workspaceRoot,
    semanticDir,
    modelPaths: dbtConfig.modelPaths,
    layerService,
    subjectAreaService,
    tableLibraryService,
    loadDbt: async () => {
      const ymlData = await ymlParserService.loadYmlData(workspaceRoot);
      const manifest = await manifestService.loadManifest(workspaceRoot);
      // The catalog only fills column types; undefined when there is none.
      const catalog = await catalogService.loadCatalog(workspaceRoot);
      return { ymlData, manifest: manifestService.isMissing ? undefined : manifest, catalog };
    },
    validateDomainName: validateNewSlug,
    onWritten: refreshAfterNewSubjectArea,
    selectorsFileExists: () => selectorsService.fileExists(),
    ...(draft ? { draft } : {}),
  });
  // Open an Example… in this folder: the coffee shop's Keep This Example writes here, as an import.
  exampleImportDeps = () => importDbmlDeps(importDraftFor('example'));
  /**
   * The automatic draft of the folder's find (§3.1), quiet: each flow's quick
   * path with nothing asked or shown before the draft.
   */
  const runFindDraft = async (intent: StartIntent, trigger: DraftTrigger = 'sidebar', quiet = true): Promise<unknown> => {
    switch (intent) {
      case 'importSqlDdl': return quickImportSqlDdl(sqlDeps(importDraftFor(trigger, quiet)));
      case 'importSemanticModel': return quickImportSemanticModel(semanticModelDeps(importDraftFor(trigger, quiet)));
      case 'importDbmlFile': return quickImportDbml(importDbmlDeps(importDraftFor(trigger, quiet)));
      case 'drawFromDbt': return hasDbt ? drawFromDbt(dbtDeps(dbtDraftFor(trigger, quiet))) : undefined;
      default: return undefined;
    }
  };

  // The onboarding guide in this folder (src/providers/guideWiring.ts): its text names
  // the semantic dir and the storage; phase B runs on a canvas (taken when a diagram
  // has loaded, before the canvas's own offers).
  guideSemanticDir = () => semanticDir;
  guideDbml = () => projectStorageOf(tableLibraryService) === 'dbml';
  editorProvider.setOnboardingGuide({
    takeCanvas: () => onboardingGuide.takeCanvas(),
    startOnCanvas: () => onboardingGuide.startOnCanvas(),
    onCanvasAction: (action) => onboardingGuide.onCanvasAction(action),
  });
  // Show Me Around here: phase B on the open diagram (or the folder's latest one),
  // else phase A on the folder's draft — the find it suggests, or the example when
  // there is nothing to draw. Explicit: it asks what an explicit start asks.
  // Show Me Around on a diagram of this folder: it opens, and phase B runs on it once it
  // has loaded (the command in a folder with diagrams, and the diagrams notice's button).
  const showMeAroundOnDiagram = async (filePath: string): Promise<void> => {
    onboardingGuide.requestCanvas();
    await vscode.commands.executeCommand('erdStudio.openDomain', filePath);
    // Already open and loaded: no new load takes the request, so start it there.
    if (onboardingGuide.canvasRequested()) editorProvider.startGuideOnActiveCanvas();
  };
  showMeAroundInProject = async () => {
    if (editorProvider.startGuideOnActiveCanvas()) return true;
    if (draftPreview.isOpen()) {
      draftPreview.startGuide?.(onboardingGuide.startOnOpenDraft());
      return true;
    }
    const latest = mostRecentlyModified(subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir));
    if (latest) {
      await showMeAroundOnDiagram(latest.filePath);
      return true;
    }
    const intent = await startIntent.refresh();
    if (intent && draftSourceForIntent(intent) !== undefined && (intent !== 'drawFromDbt' || hasDbt)) {
      onboardingGuide.requestDraft();
      await runFindDraft(intent, 'start', false);
      return true;
    }
    onboardingGuide.requestDraft({ nothingFound: true });
    await runExampleDraft('example');
    return true;
  };

  /** Show a dbt maintenance notice at its level, with its buttons; resolves to the one picked. */
  const showMaintenanceNotice = (notice: MaintenanceNotice): Thenable<string | undefined> => {
    if (notice.level === 'error') return vscode.window.showErrorMessage(notice.message, ...notice.buttons);
    if (notice.level === 'warning') return vscode.window.showWarningMessage(notice.message, ...notice.buttons);
    return vscode.window.showInformationMessage(notice.message, ...notice.buttons);
  };

  /**
   * Refresh Manifest (#263). `retried` is true on the Try Again a first
   * "dbt is still writing it" answer offered, so a manifest that stays
   * unreadable is then said to be the file's problem, with Run dbt parse.
   * A throw while reading is ERD Studio's: Send Feedback and Try Again.
   */
  const refreshManifest = async (retried: boolean): Promise<void> => {
    const tryAgain = () => refreshManifest(true);
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Refreshing dbt manifest...',
          cancellable: false,
        },
        async () => {
          manifestService.invalidate();
          ymlParserService.invalidate();
          // The catalog caches its "there isn't one" answer too, so a catalog
          // generated after activation is only ever picked up by an invalidate.
          catalogService.invalidate();
          await manifestService.loadManifest(workspaceRoot);
          await ymlParserService.loadYmlData(workspaceRoot);
          await editorProvider.refreshAllOpenSubjectAreas();
        },
      );
    } catch (err) {
      log.error(`[ERD Studio] ${REFRESH_MANIFEST_TITLE} failed:`, err);
      const doing = 'while reading the dbt files';
      showCommandFailure({
        title: REFRESH_MANIFEST_TITLE,
        message: oursMessage(REFRESH_MANIFEST_TITLE, doing, "your files haven't changed"),
        buttons: [SEND_FEEDBACK_BUTTON, TRY_AGAIN_BUTTON],
        doing,
      }, err, { retry: tryAgain });
      return;
    }
    const shown = manifestDisplayPath(workspaceRoot, dbtConfig);
    if (manifestService.isMissing) {
      telemetry.featureOnce('manifestMissingRefresh');
      void vscode.window.showWarningMessage(
        `No dbt manifest yet (${shown}) — dbt hasn't been run in this project. ` +
          'Your dbt models and relationships still come from your schema .yml files. ' +
          'Run dbt parse to read columns and tests, or dbt docs generate for warehouse types.',
        RUN_DBT_PARSE_ACTION,
      ).then(pick => { if (pick === RUN_DBT_PARSE_ACTION) { void runDbtParse(workspaceRoot); } });
      return;
    }
    const reason = manifestService.staleReason;
    if (!manifestService.isStale || !reason) {
      void vscode.window.showInformationMessage('Manifest refreshed. Graphs updated with latest dbt model data.');
      return;
    }
    const notice = manifestStaleNotice(reason, { shown, hasLastKnownGood: manifestService.hasLastKnownGood, retried });
    const actions: Record<string, () => unknown> = {
      [TRY_AGAIN_BUTTON]: tryAgain,
      [SEND_FEEDBACK_BUTTON]: () => vscode.commands.executeCommand('erdStudio.reportBug', manifestTimeoutFeedbackPrefill()),
      [RUN_DBT_PARSE_BUTTON]: () => runDbtParse(workspaceRoot),
      [OPEN_FILE_BUTTON]: () => vscode.window.showTextDocument(vscode.Uri.file(resolveManifestPath(workspaceRoot, dbtConfig)), { preview: true }),
    };
    void showMaintenanceNotice(notice).then((pick) => {
      const action = pick ? actions[pick] : undefined;
      if (action) {
        void Promise.resolve().then(action).catch((err: unknown) => {
          log.error(`[ERD Studio] ${REFRESH_MANIFEST_TITLE}: "${pick}" failed:`, err);
          telemetry.error('loggedErrorAtFailureAction');
        });
      }
    });
  };

  context.subscriptions.push(
    activationCheckpoint('Views'),
    { dispose() { clearTimeout(manifestRetryTimeout); } },
    configChangedSubscription,
    treeProvider,
    decorationProvider,
    fileWatcherService,
    manifestChangedSubscription,
    catalogChangedSubscription,
    semanticChangedSubscription,
    relationshipsChangedSubscription,
    foreignFormatSubscription,
    unreadFileSubscription,
    savedDocumentSubscription,
    filesRenamedHereSubscription,
    filesDeletedHereSubscription,
    outsideChanges,
    { dispose: () => setRefreshFailureSink(undefined) },
    editorWroteSubscription,
    semanticDeletedSubscription,
    layerConfigChangedSubscription,
    fieldsConfigChangedSubscription,
    logicalModelChangedSubscription,
    bulkChangeStartedSubscription,
    bulkChangeSettledSubscription,
    dbtYmlChangedSubscription,
    selectorsFileChangedSubscription,
    projectChangedSubscription,
    (() => {
      domainTreeData!.attach(treeProvider);
      // The glass sidebar draws the same provider (it lists only while its view shows).
      // Its rows take the same drops the native view does: Table Library rows on a
      // diagram's row, a layer row on another layer row (reorder).
      glassSidebar.setSource<TreeElement>('diagrams', treeProvider, {
        controller: treeProvider,
        dragKind: (row) => (row.type === 'layer' ? 'layer' : undefined),
        dropKinds: (row) => (row.type === 'domain' ? ['tables'] : row.type === 'layer' ? ['layer'] : []),
      });
      // Whenever there is a choice to make, the first row of the tree names
      // the open project and switches it on click — always visible, unlike
      // the view-title icon, which VS Code only shows on hover (#82).
      const showProjectName = (): void => {
        treeProvider.setProjectRow(hasMultipleProjects
          ? { name: path.basename(workspaceRoot), location: describeProjectLocation(workspaceRoot) }
          : undefined);
      };
      showProjectName();
      // The look and the host's search that activation did not wait for
      // (#295, #347): a dbt project either finds below the open one reveals
      // the button and the row, as it would have had activation waited. The
      // open project stays.
      let lateSearchSettled = false;
      const revealMoreProjects = (paths: readonly string[] | undefined): void => {
        if (lateSearchSettled || !paths || !hasDbt || hasMultipleProjects) return;
        if (withHostCandidates(projectResolution.candidates, paths).length <= 1) return;
        hasMultipleProjects = true;
        void vscode.commands.executeCommand('setContext', 'erdStudio.hasMultipleDbtProjects', true);
        showProjectName();
      };
      void lateHostDbtSearch?.then(revealMoreProjects);
      void lateDbtLook?.then(revealMoreProjects);
      // A longer look the user asked for (#357) reveals them the same way.
      revealLaterDbtProjects = revealMoreProjects;
      /** Each change of folders counts afresh; an older count that lands later is dropped. */
      let folderCount = 0;
      const foldersChanged = vscode.workspace.onDidChangeWorkspaceFolders(() => {
        // The late searches answered for the old folders: these are counted afresh.
        lateSearchSettled = true;
        const count = ++folderCount;
        void dbtProjectsBelowFolders().then((below) => {
          if (count !== folderCount) return;
          hasMultipleProjects = hasDbt && resolveWorkspaceProject(context, { below }).candidates.length > 1;
          void vscode.commands.executeCommand('setContext', 'erdStudio.hasMultipleDbtProjects', hasMultipleProjects);
          showProjectName();
        });
      });
      // The view and its deferred provider are already subscriptions (createDiagramsView).
      return vscode.Disposable.from(foldersChanged, { dispose: () => { lateSearchSettled = true; folderCount++; } });
    })(),
    vscode.window.registerCustomEditorProvider(SUBJECT_AREA_EDITOR_VIEW_TYPE, editorProvider, {
      // Keep the webview (React tree, ELK worker, in-progress discrepancy /
      // sync-merge state) alive when the tab is hidden instead of tearing it
      // down and rebuilding from PersistedState on every tab switch.
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerFileDecorationProvider(decorationProvider),
    tableLibraryProvider,
    (() => {
      // One drag source for the native view and the glass sidebar's Table Library.
      tableLibraryDrag = new TableLibraryDragController((tables, files) => editorProvider.noteLibraryDrag(tables, files), { withFiles: true });
      tableLibraryView = vscode.window.createTreeView('erdStudio.modelLibrary', {
        treeDataProvider: tableLibraryProvider,
        // Rows drag onto a diagram: a drop there adds them (with Shift where they land; see docs/dev/architecture.md).
        // Each dragged table's file goes with its name: a drop adds that file where two schema folders share the name.
        dragAndDropController: tableLibraryDrag,
        // Move Table moves every selected table to one folder.
        canSelectMany: true,
        showCollapseAll: true,
      });
      return tableLibraryView;
    })(),
    relationshipsProvider,
    (relationshipsView = vscode.window.createTreeView('erdStudio.relationships', {
      treeDataProvider: relationshipsProvider,
      showCollapseAll: true,
      canSelectMany: false,
    })),
    trackingService,
    helpProvider,
    vscode.window.createTreeView('erdStudio.help', {
      treeDataProvider: helpProvider,
      canSelectMany: false,
    }),
    // The glass sidebar bridges the same three providers, and the Table Library's drag source.
    (() => {
      glassSidebar.setSource<TableLibraryNode>('tables', tableLibraryProvider, {
        controller: tableLibraryDrag!,
        // A row that carries at least one table: a table (not an ignored duplicate), or a schema or layer with one.
        dragKind: (row) => (tablesOfDraggedRows([row], 1).names.length > 0 ? 'tables' : undefined),
        // The tables a drag of the row carries, as the drop counts them: the drag picture says "4 tables".
        dragCount: (row) => tablesOfDraggedRows([row]).names.length,
        // Let go outside the sidebar: the canvas under that point adds the drag at once (not at the pointer's next move).
        released: (at) => editorProvider.libraryDragReleased(at),
      });
      // Listed only while its card is open: working the relationships out reads every table file.
      glassSidebar.setSource('relationships', relationshipsProvider, undefined, { onlyWhileShown: true });
      glassSidebar.setSource('help', helpProvider);
      return { dispose: () => {} };
    })(),
    activationCheckpoint('Commands'),
    (() => {
      const deps: RelationshipsViewDeps = {
        relationshipLocation: (rel) => tableLibraryService.relationshipLocation(rel),
        findTableFile: (name) => tableLibraryService.findTableFile(name),
        listSubjectAreas: () => subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir),
        memberNames: (filePath) => diagramMembers.of(filePath),
        usage: tableUsage,
        layerLabel: (layer) => layerService.getLabel(layer),
        revealRelationship: (filePath, target) => editorProvider.revealRelationship(vscode.Uri.file(filePath), target),
        revealTable: (filePath, modelName, options) => editorProvider.revealTable(vscode.Uri.file(filePath), modelName, options),
        addToDiagram: (tables) => addToDiagramCommand(addToDiagramDeps, tables),
        // The diagram in front of the user: the active editor's, else the canvas last active while it is still on screen.
        lookingAtDiagram: () => activeSubjectAreaCanvasPath() ?? editorProvider.lastActiveVisibleDiagramPath(),
      };
      // A sidebar row's click and double-click (the native views have no double-click event: a second
      // activation of the same row soon after is one; the glass page's dblclick settles through it too).
      const rowActivations = new RowActivations();
      const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
      const addToDiagramDeps: AddToDiagramDeps = {
        listSubjectAreas: deps.listSubjectAreas,
        memberNames: deps.memberNames,
        usage: tableUsage,
        layerLabel: deps.layerLabel,
        addTables: async (filePath, tables, files) => {
          // A group that shows the diagram already brings it forward: never a second tab of it in the active group.
          const viewColumn = diagramViewColumn(filePath);
          if (viewColumn !== undefined) {
            await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(filePath), SUBJECT_AREA_EDITOR_VIEW_TYPE, { preview: true, viewColumn });
          } else {
            await vscode.commands.executeCommand('erdStudio.openDomain', filePath);
          }
          // A timed drop (a Diagrams row, a missed canvas drop): the diagram is in front.
          editorProvider.noteDropDiagramOpened(filePath);
          return editorProvider.addTablesToDiagram(vscode.Uri.file(filePath), tables, files);
        },
        // The diagram in front of the user (or the only one on screen) takes the tables without a pick.
        activeDiagramPath: activeSubjectAreaCanvasPath,
        openDiagramPaths,
      };
      // Table Library rows dropped on a diagram's row in the Diagrams view: the same write as Add to Diagram….
      // Where two schema folders share a name, the dragged rows' files say which tables.
      // The drag is used up here, so a later canvas drop never adds it again; it is the fallback when the drop names nothing.
      // The tables each drop found, for Try Again after its add failed (#335): the drag is used up by then.
      // Keyed by the drop's own `tables` array, which Try Again hands back, so a retry from an older toast
      // adds that drop's tables, never a later drop's. A retry never takes or times a drag again.
      const treeDropsFound = new WeakMap<string[], { names: string[]; files?: string[] }>();
      treeProvider.setTablesDropHandler(async (filePath, tables, uris, again) => {
        const before = again ? treeDropsFound.get(tables) : undefined;
        if (before) {
          await addToDiagramDeps.addTables(filePath, before.names, before.files);
          return true;
        }
        const remembered = again ? undefined : editorProvider.takeRememberedLibraryDrag();
        const found = tablesOfTreeDrop({ tables, uris }, tableLibraryService.listTableFiles(), {
          byFile: tableLibraryService.hasSharedNames(),
          ...(remembered ? { remembered } : {}),
        });
        if (!found) return false;
        treeDropsFound.set(tables, { names: found.names, ...(found.files ? { files: found.files } : {}) });
        if (!again) editorProvider.noteDropSeen('diagramsRow', filePath);
        await addToDiagramDeps.addTables(filePath, found.names, found.files);
        return true;
      });
      // A table's warehouse name and owner, from the cached reading of a file
      // already read (`read` reads it first, with no copy or relationships
      // attach): undefined while unread.
      const tableDetails = (name: TableId | string, read: boolean): TableDetails | undefined => {
        const error = read ? tableLibraryService.getTableFileError(name) : tableLibraryService.peekTableFileError(name);
        if (error === undefined) return undefined;
        if (error) return {};
        const table = tableLibraryService.peekTableSummary(name);
        const owner = tableOwnerOf(table);
        // What Go to Table's filter keys (`type:`, `col:`, a description's words) search.
        const facts = tableLibraryService.peekTableSearchFacts(name);
        return {
          ...(table?.alias ? { alias: table.alias } : {}),
          ...(owner ? { owner } : {}),
          ...(facts?.description ? { description: facts.description } : {}),
          ...(facts?.role ? { role: facts.role } : {}),
          ...(facts?.schema ? { schema: facts.schema } : {}),
          ...(facts ? { columns: facts.columns } : {}),
        };
      };
      // Filter… / Clear Filter on each sidebar view (session only; never writes).
      // Each command is a subscription of its own, as every other command is.
      const sidebarFilters = registerSidebarFilters({
        diagrams: { view: domainTreeView!, tree: treeProvider },
        tableLibrary: { view: tableLibraryView!, tree: tableLibraryProvider },
        relationships: { view: relationshipsView!, tree: relationshipsProvider },
      });
      context.subscriptions.push(...sidebarFilters.disposables);
      // The glass sidebar's search field drives the same three filters (all at once).
      glassSidebar.setFilters(sidebarFilters.filters);
      // Show / Hide Row Details (each view's … menu): `erdStudio.sidebar.rowDetails`, applied to the three trees now and on change.
      context.subscriptions.push(...registerRowDetails([treeProvider, tableLibraryProvider, relationshipsProvider]));
      // A Go to Table row's table: by its file where one is given (told apart by identity), else by its name.
      const rowTable = (name: string, filePath?: string): TableId | string =>
        (filePath !== undefined ? tableLibraryService.tableEntryAt(filePath)?.id : undefined) ?? name;
      const goToTableDeps: GoToTableDeps = {
        listTableFiles: () => tableLibraryService.listTableFiles(),
        // Keyed as the usage keys a table: where two schema folders share a name, by identity, each table's own home.
        tableHomes: () => (tableLibraryService.hasSharedNames() ? tableHomesById(tableLibraryService.listTableFiles()) : tableHomes()),
        listSubjectAreas: deps.listSubjectAreas,
        memberNames: deps.memberNames,
        usage: tableUsage,
        layerLabel: deps.layerLabel,
        peekDetails: (name, filePath) => tableDetails(rowTable(name, filePath), false),
        readDetails: (name, filePath) => tableDetails(rowTable(name, filePath), true),
        openInDiagram: (name, filePath) => openInDiagram({ type: 'model', name, ...(filePath !== undefined ? { filePath } : {}) }, deps),
        openFile: async (filePath) => { await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(filePath)); },
        showRelationships: async (given, filePath) => {
          // The Relationships view names a table by its library reference (`<schema>.<name>` where two schema folders share its name).
          const id = filePath !== undefined ? tableLibraryService.tableEntryAt(filePath)?.id : undefined;
          const name = (id !== undefined ? tableLibraryService.libraryRef(id) : undefined) ?? given;
          // Table rows exist only when grouped by table.
          if (relationshipsProvider.getGrouping() !== 'table') setRelationshipsGrouping('table');
          let node = await relationshipsProvider.findTableNode(name);
          // Hidden by the view's filter: clear it, then show the table.
          if (!node && sidebarFilters.filters.relationships.isFiltered()) {
            // In the glass sidebar the filter may be the search field's: that clears the field.
            if (glassSidebarEnabled(context.globalState)) glassSidebar.clearFilter('relationships');
            else sidebarFilters.filters.relationships.clear();
            node = await relationshipsProvider.findTableNode(name);
          }
          if (!node) {
            void vscode.window.showInformationMessage(`ERD Studio: "${name}" has no relationships yet.`);
            return;
          }
          // With the glass sidebar on, the native view is hidden (its `when`): reveal the row there instead.
          // Both open the table's row on its relationships (`expand`).
          if (glassSidebarEnabled(context.globalState)) await glassSidebar.reveal('relationships', node, { focus: true, expand: true });
          else await relationshipsView?.reveal(node, { select: true, focus: true, expand: true });
        },
      };
      return vscode.Disposable.from(
        // A Table Library drag let go over a diagram without Shift opens the file instead: add the tables there and close that tab.
        watchMissedCanvasDrops({
          peekDrag: () => editorProvider.peekRememberedLibraryDrag(),
          takeDrag: () => editorProvider.takeRememberedLibraryDrag(),
          listTableFiles: () => tableLibraryService.listTableFiles(),
          diagramName: (filePath) => deps.listSubjectAreas().find((s) => samePath(s.filePath, filePath))?.domain
            ?? path.basename(filePath, path.extname(filePath)),
          addTables: (filePath, tables, files) => addToDiagramDeps.addTables(filePath, tables, files),
          dropSeen: (filePath) => editorProvider.noteDropSeen('missedDrop', filePath),
          workspaceRoot,
        }),
        registerCommand(GO_TO_TABLE_COMMAND, (query?: unknown) =>
          goToTableCommand(goToTableDeps, typeof query === 'string' ? query : undefined)),
        // Add to Diagram… always asks which diagram (the open one first); Add to Open Diagram (the row's
        // inline + and the right-click menu) adds to the diagram that is open, asking only with none or several.
        registerCommand(ADD_TO_DIAGRAM_COMMAND, (arg?: unknown, selection?: unknown) =>
          addToDiagramCommand(addToDiagramDeps, tableRowsFromTreeArgs(arg, selection), { ask: true })),
        registerCommand(ADD_TO_OPEN_DIAGRAM_COMMAND, (arg?: unknown, selection?: unknown) =>
          addToDiagramCommand(addToDiagramDeps, tableRowsFromTreeArgs(arg, selection))),
        // `filePath` (optional): the table's file, whose row is revealed (two schema folders may share the name).
        registerCommand(REVEAL_IN_TABLE_LIBRARY_COMMAND, async (name?: unknown, filePath?: unknown) => {
          const file = typeof filePath === 'string' ? filePath : undefined;
          let node = typeof name === 'string' ? tableLibraryProvider.findTableNode(name, file) : undefined;
          // Hidden by the view's filter: clear it, then reveal the table.
          if (!node && typeof name === 'string' && sidebarFilters.filters.tableLibrary.isFiltered()) {
            // In the glass sidebar the filter may be the search field's: that clears the field.
            if (glassSidebarEnabled(context.globalState)) glassSidebar.clearFilter('tables');
            else sidebarFilters.filters.tableLibrary.clear();
            node = tableLibraryProvider.findTableNode(name, file);
          }
          if (!node) {
            void vscode.window.showErrorMessage(`Reveal in Table Library: ${typeof name === 'string' ? `"${name}" is not in the Table Library.` : 'No table named.'}`);
            return;
          }
          if (glassSidebarEnabled(context.globalState)) await glassSidebar.reveal('tables', node, { focus: true });
          else await tableLibraryView?.reveal(node, { select: true, focus: true });
        }),
        // Open in File, and a relationship row's double-click (`{ doubleClick: true }`): a pick the click left open closes first.
        registerCommand('erdStudio.openRelationshipSource', async (node?: RelationshipsNode, options?: unknown) => {
          if (isPlainObject(options) && options.doubleClick === true) await rowActivations.settle();
          await openRelationshipSource(node, deps);
        }),
        // A table row's Open File, and its double-click (`{ doubleClick: true }`: the tab is kept, as the Explorer's is).
        registerCommand('erdStudio.openTableFile', async (node?: unknown, options?: unknown) => {
          const doubleClick = isPlainObject(options) && options.doubleClick === true;
          if (doubleClick) await rowActivations.settle();
          await openTableFile(node, { pinned: doubleClick });
        }),
        // A table row's Show on Another Diagram…: the diagrams its click does not choose (the canvas's
        // Show on Other Diagrams… path, `excludeDiagram`), selected gently as the click does.
        registerCommand('erdStudio.showOnAnotherDiagram', async (node?: unknown) => {
          if (!isPlainObject(node) || node.type !== 'model' || typeof node.name !== 'string') {
            void vscode.window.showErrorMessage('Show on Another Diagram: Right-click a table in the Table Library.');
            return;
          }
          const row = node as unknown as TableLibraryTableNode;
          const table = { name: row.name, ...(typeof row.filePath === 'string' ? { filePath: row.filePath } : {}) };
          const shownOn = diagramsShowing([table], deps).map((s) => s.filePath);
          const excludeDiagram = diagramTheClickChooses(shownOn, deps.lookingAtDiagram?.());
          await openInDiagram(row, deps, { highlight: true, ...(excludeDiagram !== undefined ? { excludeDiagram } : {}) });
        }),
        registerCommand('erdStudio.groupRelationshipsByFile', () => setRelationshipsGrouping('file')),
        registerCommand('erdStudio.groupRelationshipsByTable', () => setRelationshipsGrouping('table')),
        // A row's click (a Table Library table, a relationship grouped by table) passes
        // `{ fallBackToFile: true, rowClick: true }`: the diagram in front of the user, else
        // the only one, else a pick, else the file; a second click soon after opens the file.
        // From a row's menu (no options, or the Table Library's selection) it is the same
        // rule without the file. The canvas's Show on Other Diagrams… (`excludeDiagram`)
        // keeps centring the table with its panel open.
        registerCommand('erdStudio.openInDiagram', (node?: RelationshipsNode | TableLibraryTableNode, options?: unknown) => {
          if (!node) {
            void vscode.window.showErrorMessage('Open in Diagram: Right-click a relationship or a table in the Relationships view, or an ignored duplicate in the Table Library.');
            return;
          }
          const opts = isPlainObject(options) ? options : {};
          const fallBackToFile = opts.fallBackToFile === true;
          const excludeDiagram = typeof opts.excludeDiagram === 'string' ? opts.excludeDiagram : undefined;
          const highlight = excludeDiagram === undefined;
          const run = (token?: vscode.CancellationToken): Promise<void> => openInDiagram(node, deps, {
            fallBackToFile, highlight, ...(excludeDiagram !== undefined ? { excludeDiagram } : {}), ...(token ? { token } : {}),
          });
          if (opts.rowClick !== true) return run();
          return rowActivations.click(
            rowActivationKey(node),
            run,
            // The double-click: the code.
            () => (node.type === 'model' ? openTableFile(node, { pinned: true }) : openRelationshipSource(node, deps)),
          );
        }),
      );
    })(),
    registerCommand('erdStudio.setFeedbackApiKey', () => setFeedbackApiKey(context)),
    registerCommand('erdStudio.clearFeedbackApiKey', () => clearFeedbackApiKey(context)),
    registerCommand('erdStudio.refreshMyReports', () => trackingService.refresh({ force: true })),
    // Code-only (never contributed): the row's own command, so it stays out of
    // the palette and out of registerFallbackCommands.
    registerCommand('erdStudio.openTrackedReport', (node?: MyReportNode) => {
      if (node?.report?.url) { void vscode.env.openExternal(vscode.Uri.parse(node.report.url)); }
    }),
    registerCommand('erdStudio.deleteLogicalModel', async (node: TableLibraryNode | undefined, selection?: readonly TableLibraryNode[]) => {
      if (!node || node.type !== 'model') {
        void vscode.window.showErrorMessage('Delete Table: No table selected. Right-click a table in the Table Library.');
        return;
      }
      // The Table Library selects several rows (for Move Table): a selection
      // holding the right-clicked row deletes every table in it, after one
      // question naming them. A duplicate row is left out: it acts by name and
      // would remove the file that IS in use.
      const nodes = (selection?.includes(node) ? selection : [node])
        .filter((n): n is TableLibraryTableNode => n.type === 'model' && !n.shadowedBy);
      // Each table to delete: by name, or, where two schema folders share a name,
      // by the row's own file (a DBML table by its identity, never its namesake in
      // another schema folder), named `<schema>.<name>` in the question where
      // another schema folder shares its name.
      const rows: Array<{ label: string; table: TableId | string; dbml: boolean }> = [];
      if (tableLibraryService.hasSharedNames()) {
        const seen = new Set<string>();
        for (const n of nodes) {
          const key = path.resolve(n.filePath);
          if (seen.has(key)) continue;
          seen.add(key);
          const entry = tableLibraryService.tableEntryAt(n.filePath);
          const id = entry?.storage === 'dbml' && !entry.shadowedBy ? entry.id : undefined;
          rows.push(id !== undefined
            ? { label: tableLibraryService.isAmbiguousName(n.name) ? `${entry!.folder}.${n.name}` : n.name, table: id, dbml: true }
            : { label: n.name, table: n.name, dbml: tableLibraryService.tableStorage(n.name) === 'dbml' });
        }
      } else {
        for (const name of new Set(nodes.map((n) => n.name))) rows.push({ label: name, table: name, dbml: tableLibraryService.tableStorage(name) === 'dbml' });
      }
      const names = rows.map((r) => r.label);
      // A DBML table goes with its relationships and every DBML diagram's use
      // line and positions for it (D16), as one WorkspaceEdit: the canvas's
      // Delete Table File cascade, so a diagram never imports a deleted file.
      const dbmlTables = rows.filter((r) => r.dbml).map((r) => r.table);
      const dbmlNames = rows.filter((r) => r.dbml).map((r) => r.label);
      const yamlNames = rows.filter((r) => !r.dbml).map((r) => r.label);
      const subject = names.length === 1 ? `table "${names[0]}"` : `${names.length} tables (${names.join(', ')})`;
      const confirm = await vscode.window.showWarningMessage(
        yamlNames.length === 0
          ? `Delete ${subject}?${editorProvider.describeDbmlDeleteCascade(dbmlTables, false)}`
          : dbmlNames.length === 0
            ? `Delete ${subject}? This removes the ${names.length === 1 ? "table's file" : "tables' files"} — diagrams that show ${names.length === 1 ? 'it' : 'them'} are not updated.`
            : `Delete ${subject}?${editorProvider.describeDbmlDeleteCascade(dbmlTables, false)} The YAML ${yamlNames.length === 1 ? 'table' : 'tables'} (${yamlNames.join(', ')}) ${yamlNames.length === 1 ? 'loses its file' : 'lose their files'}; diagrams that show ${yamlNames.length === 1 ? 'it' : 'them'} are not updated.`,
        { modal: true },
        'Delete',
      );
      if (confirm !== 'Delete') return;
      const fileOf = (table: TableId | string): string | undefined =>
        (typeof table === 'string' ? tableLibraryService.tablePath(table) : tableLibraryService.findTableById(table)?.filePath);
      const failed = (failure: CommandFailure, err: unknown, retry: () => Promise<void>): void => {
        const line = '[ERD Studio] Delete Table failed:';
        if (isTheirsToFix(err)) log.warn(line, err); else log.error(line, err);
        // Unsaved changes: the tab that holds them, not the file in the system's file manager.
        const showTab = err instanceof UnsavedFilesRefused ? { showTab: () => openTableFileAt(err.filePaths[0]) } : {};
        showCommandFailure(failure, err, { retry, ...showTab });
      };
      type DeleteRow = { label: string; table: TableId | string; dbml: boolean; file: string; name: string; shown: string };
      const deleteRows = async (asked: readonly DeleteRow[]): Promise<void> => {
        // Try Again may be pressed late: only a file still there, and still that table's, is deleted (never a namesake's).
        const at = asked.filter((r) => fs.existsSync(r.file) && fileOf(r.table) === r.file);
        const dbml = at.filter((r) => r.dbml);
        const yaml = at.filter((r) => !r.dbml);
        if (dbml.length > 0) {
          const again = (): Promise<void> => deleteAndRefresh(at);
          try {
            const result = await editorProvider.deleteTablesWithCascade(dbml.map((r) => r.table));
            if (!result.ok) {
              // Files the reconcile could not put back are already named in its modal; saying nothing was deleted would contradict it.
              if (result.unrestored.length === 0) showCommandFailure(tableFileDeleteRefused(dbml.map((r) => r.shown)), editNotAppliedError(), { retry: again });
              return;
            }
          } catch (err) {
            // What is gone is read from the disk: a throw may follow the delete.
            const deleted = dbml.filter((r) => !fs.existsSync(r.file)).length;
            failed(tableFileDeleteFailure(err, { tables: dbml, deleted, semanticRoot: fullSemanticDirPath, workspaceRoot }), err, again);
            return;
          }
        }
        // YAML files go one at a time: one that can't be deleted never stops the rest.
        const left: Array<{ row: DeleteRow; shown: string; err: unknown }> = [];
        for (const row of yaml) {
          try {
            tableLibraryService.deleteTable(row.table);
          } catch (err) {
            if (fs.existsSync(row.file)) left.push({ row, shown: row.shown, err });
            else log.error('[ERD Studio] Delete Table: refreshing the library after a delete failed:', err);
          }
        }
        if (left.length === 0) return;
        // Ours, when there is one, is what the report and the count are about.
        const err = (left.find((l) => !isTheirsToFix(l.err)) ?? left[0]).err;
        const again = (): Promise<void> => deleteAndRefresh(left.map((l) => l.row));
        if (left.length < at.length) failed(tableFilesPartlyDeleted(left, at.length), err, again);
        else if (classifyWriteFailure(err) === 'permission') failed(tableFileDeleteRefused(left.map((l) => l.shown)), err, again);
        else failed(tableFileDeleteFailure(err, { tables: yaml, deleted: 0, semanticRoot: fullSemanticDirPath, workspaceRoot }), err, again);
      };
      const deleteAndRefresh = async (asked: readonly DeleteRow[]): Promise<void> => {
        try { await deleteRows(asked); } finally { tableLibraryProvider.refresh(); }
      };
      await deleteAndRefresh(rows.flatMap((r) => {
        const file = fileOf(r.table);
        return file === undefined ? [] : [{ ...r, file, name: r.label, shown: tableLibraryService.libraryRelativePath(file) }];
      }));
    }),
    registerCommand('erdStudio.selectDbtProject', (target?: unknown) =>
      selectDbtProject(context, workspaceRoot, semanticDir, typeof target === 'string' ? target : undefined)),
    // Move top-level logical-models/*.yml files into the folder of the one
    // layer whose domains use them (issue #76). Prompted, one WorkspaceEdit.
    registerCommand('erdStudio.organizeModelLibrary', saysWhenItFails('Organise Table Library', 'while moving the table files', 'some of them may not have been moved', async () => {
      if (!tableLibraryService.dirExists()) {
        void vscode.window.showInformationMessage('Organise Table Library: there is no Table Library folder yet.');
        return;
      }
      const usage: SubjectAreaTableUsage[] = [];
      for (const summary of subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir)) {
        try {
          const names = subjectAreaTableNames(fs.readFileSync(summary.filePath, 'utf-8'), summary.filePath);
          // A DBML diagram counts the table files its use lines read, not names.
          const ids = subjectAreaStorageOf(summary.filePath) === 'dbml'
            ? diagramMembers.idsOf(summary.filePath)?.flatMap((m) => (m.id ? [tableIdKey(m.id)] : []))
            : undefined;
          if (names) usage.push({ layer: summary.layer, modelNames: names, ...(ids ? { modelIds: ids } : {}) });
        } catch {
          // An unreadable domain contributes no usage; its models stay put.
        }
      }
      const modelsDir = tableLibraryService.getTablesDir();
      // A DBML table's folder is its layer (`<layer>/tables/<schema>/`, §1.1): it moves to another layer's
      // tables, keeping its schema as that layer lists it.
      const entries = tableLibraryService.listTableFiles();
      const dbmlEntries = new Map(entries.filter((e) => e.layer !== undefined).map((e) => [e.filePath, e]));
      const plan = planOrganizeByLayer(
        entries.map((e) => (e.layer !== undefined ? { ...e, folder: e.layer } : e)),
        usage,
        // Each file is organised within its own library: `logical-models/` or v6's `tables/` (#182). Extensions are kept.
        (name, layer, from) => {
          if (!TableLibraryService.isTableFolderName(layer)) return null;
          const dbmlEntry = dbmlEntries.get(from);
          if (dbmlEntry) {
            if (!isDbmlLayerName(layer)) return null;
            const schema = tableLibraryService.schemaAsListed(layer, dbmlEntry.folder);
            return path.join(fullSemanticDirPath, ...dbmlTablePath(layer, schema, path.basename(from, path.extname(from))).split('/'));
          }
          return path.join(tableLibraryService.isTableNamingFile(from) ? path.join(path.dirname(modelsDir), TABLES_DIR) : modelsDir, layer, `${name}${from.toLowerCase().endsWith('.dbml') ? '.dbml' : '.yml'}`);
        },
        new Set(layerService.getAllLayers().map((l) => l.id)),
      );
      if (plan.moves.length === 0) {
        void vscode.window.showInformationMessage(
          `Organise Table Library: nothing to move. ${describeOrganizePlan(plan).replace(/\n+/g, ' ')}`,
        );
        return;
      }

      // A `.dbml` table moves alone: its Refs stay where they are, and every
      // `use` line naming it (and every Ref end, when its qualifier changes)
      // follows (§2.8). One WorkspaceEdit through applyFileWrites, YAML moves
      // in it as file renames (every byte kept, whatever the encoding).
      // Planned before the question, so it can name every re-qualified table.
      const dbmlMoves = plan.moves.filter((m) => dbmlEntries.has(m.from));
      let dbmlPlan: ReturnType<typeof planDbmlTableMoves> | undefined;
      if (dbmlMoves.length > 0) {
        try {
          // Every DBML diagram, in a layer folder layers.json lists or not (as the batch settle reads them).
          const diagrams = tableLibraryService.listDbmlDiagrams();
          dbmlPlan = planDbmlTableMoves({
            tableLibraryService,
            moves: dbmlMoves.map((m) => ({ name: m.name, filePath: m.from, toLayer: m.layer })),
            diagrams,
            readText: openOrDiskText,
          });
        } catch (err) {
          if (isRefusedWrite(err)) {
            showRefusedWrite('Organise Table Library', err, { semanticRoot: fullSemanticDirPath, workspaceRoot, outcome: 'Nothing was changed.' });
          } else {
            tableCommandFailed('Organise Table Library', err, 'while working out the moves', 'nothing was changed', () => vscode.commands.executeCommand('erdStudio.organizeModelLibrary'));
          }
          return;
        }
      }
      const requalifiedNote = dbmlPlan && dbmlPlan.requalified.length > 0
        ? `\n${dbmlPlan.requalified.length === 1 ? 'Its schema is spelled' : 'Their schemas are spelled'} as the new layer's folder spells it, so every Ref naming ${dbmlPlan.requalified.length === 1 ? 'it' : 'them'} is re-spelled too: ${dbmlPlan.requalified.join(', ')}.`
        : '';
      const choice = await vscode.window.showInformationMessage(
        'Organise Table Library by Layer?',
        { modal: true, detail: `${describeOrganizePlan(plan)}${requalifiedNote}` },
        'Move Files',
      );
      if (choice !== 'Move Files') return;

      if (dbmlPlan) {
        const writes = dbmlPlan.writes;
        const yamlRenames = plan.moves.filter((m) => !dbmlEntries.has(m.from)).map((m) => ({ from: m.from, to: m.to }));
        const dirty = dirtyFiles([...writes.map((w) => w.path), ...yamlRenames.map((r) => r.from)]);
        if (dirty.length > 0) {
          void vscode.window.showErrorMessage(`Organise Table Library: ${path.relative(workspaceRoot, dirty[0]).split(path.sep).join('/')} has unsaved changes. Save or revert it, then try again. Nothing was changed.`);
          return;
        }
        const result = await applyHeldLifecycleWrites(writes, path.dirname(modelsDir), yamlRenames);
        if (!result.ok) {
          if (result.unrestored.length === 0) showMoveRefused('the file moves', 'Organise Table Library: ');
          return;
        }
        for (const move of plan.moves) {
          if (!move.fromFolder) continue;
          try {
            if (fs.readdirSync(path.dirname(move.from)).length === 0) fs.rmdirSync(path.dirname(move.from));
          } catch { /* already gone */ }
        }
        tableLibraryService.invalidateCache();
        tableLibraryProvider.refresh();
        await editorProvider.refreshAllOpenSubjectAreas();
        if (result.unsaved.length > 0) {
          void vscode.window.showErrorMessage(`Could not save ${result.unsaved.map((p) => path.relative(workspaceRoot, p).split(path.sep).join('/')).join(', ')}. Save the file from its tab, or revert it.`);
        }
        void vscode.window.showInformationMessage(
          `Moved ${plan.moves.length} table file${plan.moves.length === 1 ? '' : 's'} into layer folders.`,
        );
        return;
      }

      const edit = new vscode.WorkspaceEdit();
      const newFolders = new Set<string>();
      for (const move of plan.moves) {
        const folder = path.dirname(move.to);
        if (!fs.existsSync(folder)) newFolders.add(folder);
        tableLibraryService.ensureDir(move.to);
        edit.renameFile(vscode.Uri.file(move.from), vscode.Uri.file(move.to), { overwrite: false });
      }
      const endOwn = ownFileOperations.begin(plan.moves);
      let moved: boolean;
      try {
        moved = await vscode.workspace.applyEdit(edit);
      } finally {
        endOwn();
      }
      if (!moved) {
        // Leave no empty layer folders behind for a move that did not happen.
        for (const folder of newFolders) {
          try { fs.rmdirSync(folder); } catch { /* not empty, or already gone */ }
        }
        showMoveRefused('the file moves', 'Organise Table Library: ');
        return;
      }
      // Our own moves: the watcher must not bounce them back as external
      // edits. Nothing a canvas shows changed (domains resolve models by
      // name), so only the library view needs refreshing.
      for (const move of plan.moves) {
        ownWrites.recordWrite(move.to);
        ownWrites.recordDelete(move.from);
      }
      // A layer folder emptied by moving its files out is removed.
      for (const move of plan.moves) {
        if (!move.fromFolder) continue;
        const folder = path.dirname(move.from);
        try {
          if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
        } catch { /* already gone */ }
      }
      tableLibraryService.invalidateCache();
      tableLibraryProvider.refresh();
      void vscode.window.showInformationMessage(
        `Moved ${plan.moves.length} table file${plan.moves.length === 1 ? '' : 's'} into layer folders.`,
      );
    })),
    // Move a DBML table to another schema folder (any layer), or a DBML diagram
    // to another layer (§2.8): every use line and Ref end follows, one edit.
    registerCommand(MOVE_TABLE_COMMAND, (arg?: unknown, selection?: unknown) =>
      moveTableCommand(moveDbmlDeps, arg, selection)),
    registerCommand(MOVE_DIAGRAM_COMMAND, (arg?: unknown) => moveDiagramCommand(moveDbmlDeps, arg)),
    // A table file on no diagram yet, from the Table Library: in a layer row's
    // layer, a schema row's schema, or one picked. New Schema… names the schema
    // and carries on into its first table (a schema is the folder its tables sit in).
    registerCommand(NEW_TABLE_COMMAND, (arg?: unknown) => newTableCommand(newTableDeps, arg)),
    registerCommand(NEW_SCHEMA_COMMAND, (arg?: unknown) => newSchemaCommand(newTableDeps, arg)),
    // A second file with a name the library already has is ignored (names are
    // identities). Give it its own name — `{layer}_{name}`, or `{schema}_{name}`
    // when both DBML copies sit in one layer — with an alias that
    // keeps the table name, and repoint the domains of its layer at it.
    // Prompted, one WorkspaceEdit, one undo step.
    registerCommand('erdStudio.resolveDuplicateModel', saysWhenItFails('Give Duplicate Its Own Name', 'while renaming the table', 'it may not have been renamed', async (arg?: TableLibraryNode | string) => {
      const entries = tableLibraryService.listTableFiles();
      // A duplicate within one library (#182: `tables/` too; a DBML table shadowed
      // by a DBML table). A copy in another kind of library (a `tables/` file
      // `logical-models/` also has, #181; a DBML table a YAML file also has) is
      // the migration's or Convert's conflict, not fixed here.
      const duplicates = entries.filter((e) => e.shadowedBy && !tableLibraryService.isCrossLibraryDuplicate(e));
      const target = typeof arg === 'string' ? arg : arg?.type === 'model' ? arg.filePath : undefined;
      // Compare real paths: the tree hands over what the library listed, but a
      // warning or a caller may name the same file through a symlinked prefix.
      const realPath = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
      let entry = target === undefined ? undefined : duplicates.find((e) => realPath(e.filePath) === realPath(target));
      const libPath = (p: string): string => tableLibraryService.libraryRelativePath(p);

      /**
       * A `.dbml` copy (§5.7): renamed in place by core's table writer with the
       * alias that keeps its warehouse table, the old copy deleted, and only
       * the DBML diagrams whose `use` line resolves to THIS copy repointed.
       * Refs naming the old spelling stay with the copy the library uses.
       */
      async function resolveDbmlDuplicate(dup: (typeof entries)[number]): Promise<void> {
        const root = workspaceRoot as string;
        const copyReading = (() => {
          try { return parseTableDbml((openOrDiskText(dup.filePath) ?? ''), path.basename(dup.filePath).replace(/\.dbml$/i, '')); } catch { return null; }
        })();
        if (!copyReading?.ok) {
          void vscode.window.showErrorMessage(`${libPath(dup.filePath)} could not be read as a table file. Fix or rename it by hand.`);
          return;
        }
        const copyName = copyReading.table.name;
        const taken = new Set(entries.map((e) => e.name.toLowerCase()));
        const newName = (await vscode.window.showInputBox({
          title: `Give ${libPath(dup.filePath)} its own name`,
          prompt: duplicateNamePrompt(copyReading.table.alias || copyName, hasDbt),
          // Its layer, or (the file diagrams use being in the same layer) its schema: what tells the two apart.
          value: suggestDuplicateName(
            copyName,
            duplicateNamePrefix(dup, entries.find((e) => dup.shadowedBy !== undefined && path.resolve(e.filePath) === path.resolve(dup.shadowedBy))),
            new Set(entries.map((e) => e.name)),
          ),
          ignoreFocusOut: true,
          validateInput: (value) => validateNewDbmlTableName(value) ?? validateTableName(value)
            ?? (taken.has(value.trim().toLowerCase()) ? `"${value.trim()}" already exists in the Table Library.` : null),
        }))?.trim();
        if (!newName) return;
        const alias = copyReading.table.alias || copyName;
        let planned: ReturnType<typeof planDbmlDuplicateRename>;
        try {
          planned = planDbmlDuplicateRename({
            tableLibraryService,
            copy: { filePath: dup.filePath, name: copyName },
            newName,
            alias,
            diagrams: tableLibraryService.listDbmlDiagrams(),
            readText: openOrDiskText,
          });
        } catch (err) {
          if (isRefusedWrite(err)) {
            showRefusedWrite('Give Duplicate Its Own Name', err, { semanticRoot: fullSemanticDirPath, workspaceRoot: root, outcome: 'Nothing was changed.' });
          } else {
            tableCommandFailed('Give Duplicate Its Own Name', err, 'while working out the rename', 'nothing was changed', () => vscode.commands.executeCommand('erdStudio.resolveDuplicateModel', dup.filePath));
          }
          return;
        }
        const repointed = planned.repointed.map((p) => libPath(p).replace(/\.dbml$/i, ''));
        const choice = await vscode.window.showInformationMessage(
          `Rename the duplicate "${copyName}" to "${newName}"?`,
          {
            modal: true,
            detail: `${libPath(dup.filePath)} becomes ${libPath(planned.newPath)}, with alias "${alias}".`
              + (repointed.length > 0 ? `\nRepoints ${repointed.join(', ')}, whose use line names this copy.` : ''),
          },
          'Rename',
        );
        if (choice !== 'Rename') return;
        const dirty = dirtyFiles(planned.writes.map((w) => w.path));
        if (dirty.length > 0) {
          void vscode.window.showErrorMessage(`${path.relative(root, dirty[0]).split(path.sep).join('/')} has unsaved changes. Save or revert it, then try again. Nothing was changed.`);
          return;
        }
        const result = await applyLifecycleWrites(planned.writes, path.dirname(tableLibraryService.getTablesDir()));
        if (!result.ok) {
          if (result.unrestored.length === 0) showMoveRefused('the rename');
          return;
        }
        if (result.unsaved.length > 0) {
          void vscode.window.showErrorMessage(`Could not save ${result.unsaved.map((p) => path.relative(root, p).split(path.sep).join('/')).join(', ')}. Save the file from its tab, or revert it.`);
        }
        for (const p of planned.repointed) treeProvider.invalidateSubjectArea(p);
        tableLibraryService.invalidateCache();
        tableLibraryProvider.refresh();
        treeProvider.refresh();
        selectorsService.scheduleRegenerate();
        await editorProvider.refreshAllOpenSubjectAreas();
        void vscode.window.showInformationMessage(
          `${libPath(planned.newPath)} is now its own table, "${newName}" (warehouse table: ${alias}).` +
          (repointed.length ? ` Updated ${repointed.length} diagram${repointed.length === 1 ? '' : 's'}.` : ''),
        );
      }

      if (!entry) {
        if (duplicates.length === 0) {
          void vscode.window.showInformationMessage('Every table file in the library has its own name.');
          return;
        }
        const pick = await vscode.window.showQuickPick(
          duplicates.map((e) => ({ label: libPath(e.filePath), description: `ignored — ${libPath(e.shadowedBy!)} is used`, entry: e })),
          { placeHolder: 'Which duplicate table file should get its own name?' },
        );
        if (!pick) return;
        entry = pick.entry;
      }
      const dup = entry;

      if (dup.storage === 'dbml') {
        await resolveDbmlDuplicate(dup);
        return;
      }

      const model = (() => {
        try { return parseTableText(fs.readFileSync(dup.filePath, 'utf-8'), dup.name); } catch { return null; }
      })();
      if (!model) {
        void vscode.window.showErrorMessage(`${libPath(dup.filePath)} could not be read as a table file. Fix or rename it by hand.`);
        return;
      }

      const taken = new Set(entries.map((e) => e.name));
      const newName = (await vscode.window.showInputBox({
        title: `Give ${libPath(dup.filePath)} its own name`,
        prompt: duplicateNamePrompt(model.alias || dup.name, hasDbt),
        value: suggestDuplicateName(dup.name, dup.folder, taken),
        ignoreFocusOut: true,
        validateInput: (value) => validateTableName(value)
          ?? (taken.has(value.trim()) ? `"${value.trim()}" already exists in the Table Library.` : null),
      }))?.trim();
      if (!newName) return;

      const references: SubjectAreaReference[] = [];
      for (const summary of subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir)) {
        try {
          if (summary.storage === 'dbml') continue;
          const raw = JSON.parse(fs.readFileSync(summary.filePath, 'utf-8')) as unknown;
          if (getRawSubjectAreaTableNames(raw).includes(dup.name)) {
            references.push({ filePath: summary.filePath, domain: summary.domain, layer: summary.layer });
          }
        } catch {
          // An unreadable domain is not repointed; it keeps the name it has.
        }
      }
      const plan = planDuplicateFix(dup.name, dup.folder, newName, model.alias, references);
      const newPath = path.join(path.dirname(dup.filePath), `${newName}.yml`);
      const choice = await vscode.window.showInformationMessage(
        `Rename the duplicate "${dup.name}" to "${newName}"?`,
        { modal: true, detail: describeDuplicateFix(plan, libPath(dup.filePath), libPath(newPath), hasDbt) },
        'Rename',
      );
      if (choice !== 'Rename') return;

      // One WorkspaceEdit through applyFileWrites (D23): a partial apply is
      // put back before anything is said, and own writes are recorded after
      // the bytes land.
      const yamlText = tableLibraryService.serializeTableAt({ ...model, name: newName, alias: plan.alias }, dup.filePath);
      const writes: FileWrite[] = [
        { kind: 'create', path: newPath, text: yamlText },
        { kind: 'delete', path: dup.filePath },
      ];
      const repointedPaths: string[] = [];
      for (const ref of plan.repoint) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(ref.filePath));
        const text = doc.getText();
        const raw = JSON.parse(text) as Record<string, unknown>;
        // A v6 diagram (#182) is repointed under its v5 keys and written back in v6.
        const v6 = detectSubjectAreaFormat(raw) === 'v6';
        const parsed = v6 ? normaliseSubjectAreaDocument(raw) : raw;
        if (!repointSubjectAreaTable(parsed, dup.name, newName)) continue;
        const fileObject = v6 ? toTableNamingDocument(parsed) : parsed;
        const next = rewriteJsonScalars(text, fileObject) ?? JSON.stringify(fileObject, null, 2) + '\n';
        writes.push({ kind: 'replace', path: doc.uri.fsPath, text: next });
        repointedPaths.push(doc.uri.fsPath);
      }
      const dirtyRepointed = dirtyFiles(writes.map((w) => w.path));
      if (dirtyRepointed.length > 0) {
        void vscode.window.showErrorMessage(`${path.relative(workspaceRoot, dirtyRepointed[0]).split(path.sep).join('/')} has unsaved changes. Save or revert it, then try again. Nothing was changed.`);
        return;
      }
      const saveFailures = new Set<SaveFailure>();
      const result = await applyLifecycleWrites(writes, path.dirname(tableLibraryService.getTablesDir()), [], (reason) => saveFailures.add(reason));
      if (!result.ok) {
        // A file the reconcile could not put back is already named in its modal.
        if (result.unrestored.length === 0) showMoveRefused('the rename');
        return;
      }
      // Domain edits land in memory; a canvas never sits dirty, so they were
      // saved (re-fetched by URI and checked, #126) and recorded as our own
      // writes; the refreshes the watchers would have driven are issued below.
      for (const filePath of repointedPaths) treeProvider.invalidateSubjectArea(filePath);
      if (result.unsaved.length > 0) {
        for (const code of saveFailureCodes(saveFailures, { rename: true })) telemetry.error(code);
        void vscode.window.showErrorMessage(
          `Could not save ${result.unsaved.map((p) => path.relative(workspaceRoot, p).split(path.sep).join('/')).join(', ')} — the rename is open in the editor but not on disk. Save the file from its tab, or revert it.`,
        );
      }
      tableLibraryService.invalidateCache();
      tableLibraryProvider.refresh();
      treeProvider.refresh();
      selectorsService.scheduleRegenerate();
      await editorProvider.refreshAllOpenSubjectAreas();
      void vscode.window.showInformationMessage(
        `${libPath(newPath)} is now its own table, "${newName}" (warehouse table: ${plan.alias}).` +
        (repointedPaths.length ? ` Updated ${repointedPaths.length} diagram${repointedPaths.length === 1 ? '' : 's'}.` : ''),
      );
    })),
    // Store every domain file's relationships once, in their from-models'
    // library files (#126). The opt-in for a project that keeps them per domain.
    registerCommand('erdStudio.moveRelationshipsToLibrary', () =>
      moveRelationshipsToLibrary({
        workspaceRoot,
        semanticDir,
        subjectAreaService,
        tableLibraryService,
        loadDbtKeyIndex: async () => dbtKeyIndexOf(
          await ymlParserService.loadYmlData(workspaceRoot, undefined),
          await manifestService.loadManifest(workspaceRoot).catch(() => undefined),
        ),
        onWritten: async (domainPaths) => {
          for (const domainPath of domainPaths) treeProvider.invalidateSubjectArea(domainPath);
          tableLibraryProvider.refresh();
          treeProvider.refresh();
          selectorsService.scheduleRegenerate();
          await editorProvider.refreshAllOpenSubjectAreas();
        },
      })),
    // A Table Library table, schema, layer or folder row (its file or folder), or a Diagrams diagram row (its file).
    registerCommand('erdStudio.revealLogicalModel', (node: unknown) => {
      const target = revealInExplorerPath(node);
      if (!target) {
        void vscode.window.showErrorMessage('Reveal in Explorer: Nothing selected. Right-click a table or a diagram in the ERD Studio side panel.');
        return;
      }
      void vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(target));
    }),
    registerCommand('erdStudio.openDomain', async (filePath?: string, stage?: Stage) => {
      // From the palette or the status bar there is no file: ask which.
      if (typeof filePath !== 'string' || !filePath) {
        await openCanvas();
        return;
      }
      const fileUri = vscode.Uri.file(filePath);
      // A preview tab, like a single click in the Explorer (#167): browsing
      // diagrams reuses one tab until an edit pins it. Without the option
      // `openWith` pins every tab. VS Code still pins it when the user has
      // `workbench.editor.enablePreview` off.
      // Tracked, so a diagram row's double-click (its file as text) waits for this open and lands on top of it.
      await diagramOpens.track(Promise.resolve(vscode.commands.executeCommand(
        'vscode.openWith',
        fileUri,
        SUBJECT_AREA_EDITOR_VIEW_TYPE,
        { preview: true },
      )));
      if (stage === 'physical') {
        editorProvider.switchStageForUri(fileUri, 'physical');
      }
    }),
    // A diagram row's double-click in the glass sidebar (`{ doubleClick: true }`): its file as text, once the click's own open has landed.
    registerCommand('erdStudio.openDiagramFile', async (node?: unknown, options?: unknown) => {
      if (typeof options === 'object' && options !== null && (options as { doubleClick?: unknown }).doubleClick === true) await diagramOpens.settle();
      await openDiagramFile(node);
    }),
    // Customise Fields…: open <semanticDir>/fields.yml, or an unsaved one
    // holding the starting set. Writes nothing (the user saves it).
    registerCommand(CUSTOMISE_FIELDS_COMMAND, () => customiseFields(fullSemanticDirPath)),
    // Suggest Relationships…: on the active canvas (the editor title menu passes its Uri). Writes only what the user accepts.
    registerCommand(SUGGEST_RELATIONSHIPS_COMMAND, (arg?: unknown) =>
      editorProvider.suggestRelationships(arg instanceof vscode.Uri ? arg : undefined)),
    // Export a domain's logical design as Mermaid or DBML. The argument is
    // the canvas's document Uri, the domain tree's node, or nothing (the
    // focused canvas, else the domain picker). Writes no ERD Studio file.
    registerCommand(EXPORT_DIAGRAM_COMMAND, (arg?: unknown) =>
      exportDiagramCommand({
        exportDomain: async (domainPath, format) => {
          // dbt's key evidence, as the canvas reads the domain, so a link
          // stored twice is exported from the copy the canvas draws.
          const dbtKeyIndex = await Promise.resolve()
            .then(async () => dbtKeyIndexOf(
              await ymlParserService.loadYmlData(workspaceRoot, undefined),
              await manifestService.loadManifest(workspaceRoot).catch(() => undefined),
            ))
            .catch(() => undefined);
          return exportSubjectAreaFile(subjectAreaService, domainPath, format, { layers: layerService, ...(dbtKeyIndex ? { dbtKeyIndex } : {}) });
        },
        activeDomainPath: () => editorProvider.activeSubjectAreaPath(),
        hasDiagrams: () => subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir).length > 0,
        pickDomain: async () => pickDomainFile(subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir), 'Export which diagram?'),
        defaultSaveFolder: workspaceRoot,
        projectRoot: workspaceRoot,
        semanticRoot: fullSemanticDirPath,
      }, arg)),
    // Export every domain's logical design into a folder the user picks, one
    // file each (rich DBML carries its positions in erd_layout).
    registerCommand(EXPORT_ALL_DIAGRAMS_COMMAND, () =>
      exportAllDiagramsCommand({
        listSubjectAreas: () => subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir),
        exportAll: async (domainPaths, format) => {
          // dbt's key evidence once for the whole run, as Export Diagram reads it.
          const dbtKeyIndex = await Promise.resolve()
            .then(async () => dbtKeyIndexOf(
              await ymlParserService.loadYmlData(workspaceRoot, undefined),
              await manifestService.loadManifest(workspaceRoot).catch(() => undefined),
            ))
            .catch(() => undefined);
          return exportSubjectAreaFiles(subjectAreaService, domainPaths, format, { layers: layerService, ...(dbtKeyIndex ? { dbtKeyIndex } : {}) });
        },
        defaultFolder: workspaceRoot,
        projectRoot: workspaceRoot,
        semanticRoot: fullSemanticDirPath,
      })),
    // Import from dbt (§5.2): the top-ranked models folder as a draft, with the
    // Folder switcher and Change options… (the picker). A start passes { draft }.
    registerCommand(DRAW_FROM_DBT_COMMAND, async (arg?: unknown) => {
      if (!hasDbt) {
        void vscode.window.showInformationMessage(DRAW_FROM_DBT_NEEDS_DBT_MESSAGE);
        return;
      }
      await drawFromDbt(dbtDeps(dbtDraftFor(startDraftTriggerOf(arg) ?? 'palette')));
    }),
    // Import a DBML file (ERD Studio's own rich export, dbdiagram.io's, any
    // tool's) as a new subject area. Needs no dbt artifacts.
    // With a file URI (the canvas's "Import these tables…" banner over a
    // single-file DBML in a layer folder, §2.5) that file is imported;
    // without one the user picks a file. Every run ends in a draft (§5.1).
    registerCommand(IMPORT_DBML_COMMAND, async (file?: unknown) => {
      const deps = importDbmlDeps(importDraftFor(startDraftTriggerOf(file) ?? 'palette'));
      // A start (Import your DBML file, the start suggestion's Show Me): the quick path, that file taken.
      if (isQuickImportArg(file)) {
        await quickImportDbml(deps);
        return;
      }
      const uri = file as { scheme?: unknown; fsPath?: unknown } | undefined;
      const filePath = uri && typeof uri === 'object' && uri.scheme === 'file' && typeof uri.fsPath === 'string' ? uri.fsPath : undefined;
      await importDbml(deps, filePath !== undefined ? { filePath } : undefined);
    }),
    // Import… (the start screen's Import): DBML, SQL DDL or a Power BI /
    // Fabric semantic model, the source the folder seems to hold first.
    registerCommand(IMPORT_MODEL_COMMAND, () => runImportModel(vscodeImportModelDeps(workspaceRoot, semanticDir, looks))),
    // CREATE TABLE scripts and semantic models are converted to DBML, then go
    // through Import DBML's own flow (layer, name, the draft, Keep).
    // A start (the start screen's primary import, the start suggestion) passes
    // { quick: true, draft }: the quick path, defaults chosen and the draft the one question.
    // The import guide's SQL cards pass { dialect }: the scripts are read as that dialect, not asked.
    registerCommand(IMPORT_SQL_DDL_COMMAND, async (arg?: unknown) => {
      const deps = sqlDeps(importDraftFor(startDraftTriggerOf(arg) ?? 'palette'));
      if (isQuickImportArg(arg)) {
        await quickImportSqlDdl(deps);
        return;
      }
      const dialect = sqlDialectOfImportArg(arg);
      // The guide's Fabric card also passes { source: 'fabric' }: counted with the import's outcome, nothing else.
      const guideSource = importGuideSourceOfImportArg(arg);
      await importSqlDdl(deps, undefined, { ...(dialect ? { dialect, dialectChosen: true } : {}), ...(guideSource ? { guideSource } : {}) });
    }),
    registerCommand(IMPORT_SEMANTIC_MODEL_COMMAND, async (arg?: unknown) => {
      const deps = semanticModelDeps(importDraftFor(startDraftTriggerOf(arg) ?? 'palette'));
      await (isQuickImportArg(arg) ? quickImportSemanticModel : importSemanticModel)(deps);
    }),
    // Show Import Report: the last import's ledger, grouped and counted, read-only
    // (src/services/importReport.ts). Linked from the draft's banner, the toast
    // after a Keep that left tables out and the imports' failure messages.
    registerCommand(SHOW_IMPORT_REPORT_COMMAND, (arg?: unknown) => showImportReport(arg)),
    registerCommand(
      'erdStudio.createDomain',
      async (layerArg?: Layer | { type: 'layer'; layer: Layer }) => {
        // Step 1: Determine layer. A layer row's inline + and right-click
        // pass the row itself; the "New Diagram…" row and callers pass its id.
        let layer: Layer | undefined = typeof layerArg === 'object' && layerArg?.type === 'layer' ? layerArg.layer
          : typeof layerArg === 'string' ? layerArg : undefined;
        // Picked for the user (the project's first diagram): the name prompt says where it goes.
        let layerDefaulted = false;
        if (!layer) {
          const creatableLayers = layerService.getCreatableLayers();
          if (creatableLayers.length === 0) {
            showCommandFailure({ title: NEW_DIAGRAM_TITLE, message: NO_LAYERS_MESSAGE, buttons: [ADD_LAYER_BUTTON], code: 'newDiagramNoLayers' }, undefined);
            return;
          }
          // No diagrams yet, so nothing to tell the layers apart by: the first
          // diagram goes in the last layer in layers.json order (gold,
          // of silver and gold; defaultDiagramLayer, the import's quick path
          // shares it). The question comes once there are diagrams to count.
          const defaulted = defaultDiagramLayer(
            creatableLayers.map((l) => l.id),
            subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir).length,
          );
          if (defaulted !== undefined) {
            layer = defaulted;
            layerDefaulted = creatableLayers.length > 1;
          } else {
            // Each layer with how many diagrams it holds, then a way to make another.
            const counts = new Map<string, number>();
            for (const s of subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir)) counts.set(s.layer, (counts.get(s.layer) ?? 0) + 1);
            type LayerPick = vscode.QuickPickItem & { value?: Layer; newLayer?: true };
            const layerItems: LayerPick[] = [
              ...creatableLayers.map((l): LayerPick => {
                const n = counts.get(l.id) ?? 0;
                return { label: l.label, description: n === 0 ? 'no diagrams yet' : `${n} diagram${n === 1 ? '' : 's'}`, value: l.id };
              }),
              { label: '', kind: vscode.QuickPickItemKind.Separator },
              { label: '$(new-folder) New Layer…', description: 'a new stage of your warehouse, such as Staging or Gold', newLayer: true },
            ];
            const layerChoice = await vscode.window.showQuickPick(layerItems, {
              title: NEW_DIAGRAM_TITLE,
              placeHolder: WHICH_LAYER_FOR_DIAGRAM,
              ignoreFocusOut: true,
            });
            if (!layerChoice) { telemetry.feature('blankDiagramCancelled'); return; }
            layer = layerChoice.newLayer
              ? await vscode.commands.executeCommand<string | undefined>('erdStudio.addLayer', { thenNewDiagram: true })
              : layerChoice.value;
            if (!layer) { telemetry.feature('blankDiagramCancelled'); return; }
          }
        }
        const chosenLayer = layer;

        // Step 2: The name, as people would write it: "Customer 360" is saved as customer-360.
        const existingDomains = subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir);
        const layerLabel = layerService.getLabel(chosenLayer);
        const typed = await vscode.window.showInputBox({
          title: NEW_DIAGRAM_TITLE,
          // Move Diagram to Layer… is a DBML project's command (a JSON diagram has no move).
          prompt: layerDefaulted
            ? `Name the diagram. Saved in the ${layerLabel} layer${tableLibraryService.writesDbml() ? ' — Move Diagram to Layer… changes it later' : ''}.`
            : `Name the diagram. It is saved in the ${layerLabel} layer.`,
          placeHolder: 'e.g. Customer 360, Sales, Orders',
          ignoreFocusOut: true,
          validateInput: (value: string) => validateTypedDiagramName(value, (slug) => validateSubjectAreaSlug(slug, chosenLayer, existingDomains)),
        });
        if (!typed?.trim()) { telemetry.feature('blankDiagramCancelled'); return; }
        const slug = slugFromName(typed);

        // Create the diagram file, and open it. Its description and dbt folder
        // filter are no longer asked for: nothing on the canvas shows them, and
        // your AI assistant (or the file) can add a description later.
        await createDiagramFile(chosenLayer, slug, '', undefined);
      },
    ),
    registerCommand(
      'erdStudio.deleteDomain',
      async (element?: TreeElement) => {
        const target = await diagramToChange(element, 'Delete which diagram?');
        if (!target) { return; }

        const domainName = target.domain;
        const filePath = target.filePath;
        const fileUri = vscode.Uri.file(filePath);

        const shouldProceed = await handleUnsavedChanges(fileUri, domainName, 'deleting');
        if (!shouldProceed) { return; }

        const confirm = await vscode.window.showWarningMessage(
          `Delete the diagram "${domainName}"? Its tables stay in the Table Library.`,
          { modal: true },
          'Delete',
        );
        if (confirm !== 'Delete') { return; }

        // Close any open editors, then delete the unified domain file.
        // Record it as an own delete so the watcher skips it: the selectors.yml
        // update (an existing file only) is scheduled here. A file already
        // gone is deleted; Try Again retries the delete, not the confirmation.
        const deleteFile = async (): Promise<void> => {
          const matchingTabs = findMatchingTabs(fileUri);
          if (matchingTabs.length > 0) {
            await vscode.window.tabGroups.close(matchingTabs, true);
          }
          try {
            await vscode.workspace.fs.delete(fileUri);
          } catch (err) {
            if (fs.existsSync(filePath)) {
              // Nothing was deleted: the diagram comes back where it was.
              if (matchingTabs.length > 0) {
                void vscode.commands.executeCommand('vscode.openWith', fileUri, SUBJECT_AREA_EDITOR_VIEW_TYPE);
              }
              showCommandFailure(deleteFailure(domainName, filePath, err), err, {
                retry: async () => {
                  // Its reopened tab may have been edited since.
                  if (await handleUnsavedChanges(fileUri, domainName, 'deleting')) { await deleteFile(); }
                },
              });
              return;
            }
          }
          ownWrites.recordDelete(filePath);
          telemetry.feature('diagramDeleted');
          treeProvider.invalidateSubjectArea(filePath);
          treeProvider.refresh();
          refreshDiagramsStatus();
          selectorsService.scheduleRegenerate();
        };
        await deleteFile();
      },
    ),
    registerCommand(
      'erdStudio.renameDomain',
      async (element?: TreeElement) => {
        const target = await diagramToChange(element, 'Rename which diagram?');
        if (!target) { return; }

        const oldDomainName = target.domain;
        const oldFilePath = target.filePath;
        const oldFileUri = vscode.Uri.file(oldFilePath);
        const layer = target.layer;
        const shouldProceed = await handleUnsavedChanges(oldFileUri, oldDomainName, 'renaming');
        if (!shouldProceed) { return; }

        const existingDomains = subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir);
        const newDomainSlug = await vscode.window.showInputBox({
          prompt: 'New name for the diagram',
          value: oldDomainName,
          ignoreFocusOut: true,
          validateInput: (value: string) =>
            validateSubjectAreaSlug(value, layer, existingDomains, oldDomainName),
        });
        if (!newDomainSlug) { return; }
        const newSlug = newDomainSlug.trim();
        if (newSlug === oldDomainName) { return; }

        // A diagram is one file, its positions included: `<layer>/diagrams/<new>.dbml`
        // (§2.8) or `<layer>/<new>.json`. Either way it is one WorkspaceEdit
        // through applyFileWrites (D23): a partial apply is put back, and own
        // writes are recorded after the bytes land.
        const isDbml = oldFilePath.endsWith('.dbml');
        const jsonPath = path.join(workspaceRoot, semanticDir, layer, `${newSlug}.json`);
        const dbmlPath = path.join(fullSemanticDirPath, ...diagramFilePath(layer, newSlug).split('/'));
        const newFilePath = isDbml ? path.join(path.dirname(oldFilePath), `${newSlug}.dbml`) : jsonPath;
        const newFileUri = vscode.Uri.file(newFilePath);
        // One name per diagram, whatever its format: `<new>.json` beside `diagrams/<new>.dbml` would be two.
        const otherFormatPath = isDbml ? jsonPath : dbmlPath;
        const openRenamed = async (): Promise<void> => {
          selectorsService.scheduleRegenerate();
          await vscode.commands.executeCommand('vscode.openWith', newFileUri, SUBJECT_AREA_EDITOR_VIEW_TYPE);
        };

        // The writes the rename makes, from the file as it is on disk now
        // (handleUnsavedChanges saved it, or the user chose to discard the open
        // edits). Throws the file's problem (#186) or a refused write.
        const planRename = (): FileWrite[] => {
          if (isDbml) {
            let text: string;
            try {
              text = fs.readFileSync(oldFilePath, 'utf-8').replace(/^\uFEFF/, '');
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              throw new SubjectAreaFileError(fs.existsSync(oldFilePath) ? 'unreadable' : 'missing', oldFilePath, message);
            }
            return planDbmlSubjectAreaRename({
              semanticRoot: fullSemanticDirPath,
              oldPath: oldFilePath,
              newPath: newFilePath,
              newSlug,
              text,
            });
          }
          // Validate via SubjectAreaService, but rewrite the RAW document so v5 model
          // name references and unknown keys are preserved — re-serialising the
          // resolved UnifiedSubjectArea would inline model bodies into a v5 file.
          subjectAreaService.getSubjectArea(oldFilePath);
          const renamedContent = renameSubjectAreaInRaw(fs.readFileSync(oldFilePath, 'utf-8'), newSlug);
          return [
            { kind: 'create', path: newFilePath, text: renamedContent },
            { kind: 'delete', path: oldFilePath },
          ];
        };

        // Read, check and rename. Try Again runs this again, never the
        // questions: it re-reads the file, so edits saved since are kept.
        const rename = async (): Promise<boolean> => {
          let writes: FileWrite[];
          try {
            writes = planRename();
          } catch (err) {
            if (isRefusedWrite(err)) {
              showRefusedWrite(RENAME_DIAGRAM_TITLE, err, { semanticRoot: fullSemanticDirPath, workspaceRoot, outcome: 'Nothing was changed.' });
              return false;
            }
            showCommandFailure(renameReadFailure(oldFilePath, err, workspaceRoot), err);
            return false;
          }

          // The name box checked the diagrams the sidebar lists; a file it
          // cannot list (unreadable, or named otherwise inside) would make the
          // edit fail every time, so say so before closing anything. (A
          // case-only rename finds itself on macOS and Windows: not taken.)
          const taken = [newFilePath, otherFormatPath].find((p) => fs.existsSync(p) && p.toLowerCase() !== oldFilePath.toLowerCase());
          if (taken !== undefined) {
            const layerLabel = layerService.getLayer(layer)?.label ?? layer;
            showCommandFailure(
              { title: RENAME_DIAGRAM_TITLE, message: diagramNameTakenMessage(newSlug, layerLabel), buttons: [OPEN_IT_BUTTON] },
              undefined,
              { openIt: () => vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(taken), SUBJECT_AREA_EDITOR_VIEW_TYPE) },
            );
            return false;
          }
          // Close old editor tabs before applying the edit (file will be deleted)
          const oldTabs = findMatchingTabs(oldFileUri);
          if (oldTabs.length > 0) { await vscode.window.tabGroups.close(oldTabs, true); }

          const created = writes.filter((w) => w.kind === 'create').map((w) => w.path);
          for (const p of created) subjectAreasCreatedHere.add(p);
          const applied = await applyFileWrites(writes, isDbml ? { semanticRoot: fullSemanticDirPath } : {});
          if (applied.ok) {
            afterSubjectAreaRename(oldFilePath, created, applied);
            return true;
          }
          for (const p of created) subjectAreasCreatedHere.delete(p);
          // A file the reconcile could not put back is already named in its
          // modal ("left part-changed … Restore them from source control"): nothing to retry.
          if (applied.unrestored.length > 0) { return false; }
          // Nothing was changed: the diagram comes back where it was.
          if (oldTabs.length > 0) { void vscode.commands.executeCommand('vscode.openWith', oldFileUri, SUBJECT_AREA_EDITOR_VIEW_TYPE); }
          showCommandFailure(renameRefused(oldDomainName, newSlug), new Error('workspace.applyEdit returned false'), {
            retry: async () => {
              // Its reopened tab may have been edited since.
              if (!(await handleUnsavedChanges(oldFileUri, oldDomainName, 'renaming'))) { return; }
              if (await rename()) { await openRenamed(); }
            },
          });
          return false;
        };
        if (!(await rename())) { return; }

        // Auto-open renamed domain
        await openRenamed();
      },
    ),
    // The escape hatch for a setup where file events do not arrive, and the
    // "not shown" strip's Reload from disk: read every file again, redraw the
    // open canvases and refresh the sidebar. Read-only: it writes nothing.
    registerCommand('erdStudio.reloadFromDisk', async () => {
      draftGeneration.bump();
      treeProvider.invalidateSubjectArea();
      await editorProvider.reloadFromDisk();
      treeProvider.refresh();
      tableLibraryProvider.refresh();
      decorationProvider.refresh();
      refreshContextKeys();
    }),
    registerCommand('erdStudio.refreshManifest', async () => {
      if (!hasDbt) {
        void vscode.window.showInformationMessage(NEEDS_DBT_PROJECT_MESSAGE);
        return;
      }
      await refreshManifest(false);
    }),
    // Regenerate the root selectors.yml from current domain files.
    // Run a domain refresh in dbt with: dbt build --selector domain_{layer}_{domain}
    registerCommand('erdStudio.syncDomainTags', async () => {
      // Hidden from the palette without dbt; a keybinding or another caller
      // gets the one sentence, with no "Regenerating dbt selectors.yml" progress first.
      if (!hasDbt) {
        void vscode.window.showInformationMessage(NOT_DBT_SELECTORS_MESSAGE);
        return;
      }
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Regenerating dbt selectors.yml...',
          cancellable: false,
        },
        async () => {
          try {
            // The command is the one write that creates selectors.yml: how a project opts in.
            // It loads the dbt data the next check reads first, so that check finds its own write current.
            const result = await selectorsService.regenerateWhenReady();
            if (result.status === 'written') {
              const relPath = path.relative(workspaceRoot, result.filePath);
              const wrote = `Wrote ${result.selectorsWritten} selector(s) covering ${result.modelsReferenced} dbt model reference(s) to ${relPath}.` +
                (result.created ? ` ${SELECTORS_CREATED_SENTENCE}` : '');
              // The file lists each table by its name on the diagram. Where dbt
              // names the model otherwise, say so: its selector does not select it.
              const note = selectorNameGapsNote(await selectorNameGapsOf(result.selectors));
              if (note) {
                void vscode.window.showWarningMessage(`${wrote} ${note}`, SHOW_LOGS_BUTTON).then((choice) => {
                  if (choice === SHOW_LOGS_BUTTON) void vscode.commands.executeCommand(SHOW_LOGS_COMMAND);
                });
              } else {
                void vscode.window.showInformationMessage(wrote);
              }
            } else if (result.status === 'noop') {
              void vscode.window.showInformationMessage(
                'No diagrams with tables found — selectors.yml was not created.',
              );
            } else if (result.status === 'not-dbt-project') {
              void vscode.window.showInformationMessage(NOT_DBT_SELECTORS_MESSAGE);
            }
            // For 'skipped': the onSkipped hook has already shown the
            // out-of-sync notification + status bar. No success toast.
          } catch (err) {
            showCommandFailure(writeFailure(SELECTORS_TITLE, err, {
              workspaceRoot, target: path.join(workspaceRoot, 'selectors.yml'), doing: 'while writing selectors.yml',
              outcome: 'selectors.yml was not changed.', retry: true,
            }), err, { retry: () => vscode.commands.executeCommand('erdStudio.syncDomainTags') });
          }
        },
      );
    }),
    // One-shot cleanup: strip legacy `domain:*` tags from every model YAML
    // left behind by the old SchemaTagService. Safe to run repeatedly.
    registerCommand('erdStudio.stripLegacyDomainTags', async () => {
      // It rewrites dbt schema files under models/: never in a plain folder.
      if (!hasDbt) {
        void vscode.window.showInformationMessage(NEEDS_DBT_PROJECT_MESSAGE);
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        'This will scan every .yml file under your dbt model-paths (default `models/`) and remove any `domain:*` tag from `config.tags` or top-level `tags` on each dbt model. ' +
          'Review and commit the changes as a single PR. Continue?',
        { modal: true },
        'Strip Tags',
      );
      if (confirm !== 'Strip Tags') { return; }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Stripping legacy domain tags...',
          cancellable: false,
        },
        async () => {
          let result: ReturnType<typeof legacyTagCleanupService.stripAll>;
          try {
            result = legacyTagCleanupService.stripAll();
          } catch (err) {
            log.error(`[ERD Studio] ${STRIP_LEGACY_TAGS_TITLE} failed:`, err);
            const doing = 'while scanning your dbt model files';
            showCommandFailure({
              title: STRIP_LEGACY_TAGS_TITLE,
              message: oursMessage(STRIP_LEGACY_TAGS_TITLE, doing, 'it may have stopped part-way. Review the diff before committing'),
              buttons: [SEND_FEEDBACK_BUTTON],
              doing,
            }, err);
            return;
          }
          for (const err of result.errors) {
            log.warn(`[LegacyTagCleanup] ${err}`);
          }

          // #263: the skipped files are listed with why, not left in the log.
          const summary = stripTagsSummary(result);
          const choice = await showMaintenanceNotice(summary);
          if (choice === SHOW_MODIFIED_FILES_BUTTON) {
            const items = result.modifiedPaths.map((p) => ({
              label: path.relative(workspaceRoot, p),
              description: '',
              fullPath: p,
            }));
            const picked = await vscode.window.showQuickPick(items, {
              placeHolder: 'Open a modified file to review',
            });
            if (picked) {
              await vscode.window.showTextDocument(vscode.Uri.file(picked.fullPath), { preview: true });
            }
          } else if (choice === SHOW_SKIPPED_FILES_BUTTON) {
            const picked = await vscode.window.showQuickPick(skippedFileItems(result.skipped, workspaceRoot), {
              placeHolder: 'These files were left as they were. Open one to see why.',
              matchOnDescription: true,
            });
            if (picked) {
              await vscode.window.showTextDocument(vscode.Uri.file(picked.fullPath), { preview: true });
            }
          }
        },
      );
    }),
    // Migrate v4 domains to v5 central model store
    registerCommand('erdStudio.migrateToV5', async () => {
      if (!migrationService.needsMigration()) {
        void vscode.window.showInformationMessage('Nothing to migrate: every diagram already keeps its tables in the Table Library.');
        return;
      }
      // v4 → v5, then on to the new file naming (#182), so nobody goes through two prompts.
      if (await runMigrateToV5Command()) await migrateNaming();
    }),
    registerCommand('erdStudio.migrateToTableNaming', async () => { await migrateNaming(); }),
    registerCommand('erdStudio.convertProjectToDbml', async () => {
      await convertToDbml();
      // Converted, refused or cancelled: each canvas's Convert information button follows.
      editorProvider.refreshConvertOffer();
    }),

    // F408: Set up semantic directory for new projects
    registerCommand(
      'erdStudio.setupSemanticDirectory',
      async () => {
        const fullSemanticDir = path.join(workspaceRoot, semanticDir);
        const defaultLayers = layerService.getAllLayers();

        try {
          const createdSemanticDir = !fs.existsSync(fullSemanticDir);
          if (createdSemanticDir) {
            fs.mkdirSync(fullSemanticDir, { recursive: true });
          }
          // A DBML project (a new, empty one is, §3.2) starts with the README that says what the folder is (§1.7).
          if (createdSemanticDir && tableLibraryService.writesDbml()) {
            const readme = semanticReadmeCreate(fullSemanticDir, (p) => fs.existsSync(p), defaultLayers);
            if (readme && readme.kind === 'create') fs.writeFileSync(readme.path, readme.text, { encoding: 'utf-8', flag: 'wx' });
          }

          // Create layer directories
          for (const layer of defaultLayers) {
            const layerDir = path.join(fullSemanticDir, layer.id);
            if (!fs.existsSync(layerDir)) {
              fs.mkdirSync(layerDir, { recursive: true });
            }
          }

          // A new project writes the v6 naming (#182): its tables/ library is
          // made with the first table (an empty one would read as a layer
          // folder). Only a project already on the v5 naming gets logical-models/.
          // A DBML project (a new one, §3.2) never gets logical-models/ either.
          const logicalModelsDir = path.join(fullSemanticDir, 'logical-models');
          if (!tableLibraryService.writesDbml() && !tableLibraryService.writesTableNaming() && !fs.existsSync(logicalModelsDir)) {
            fs.mkdirSync(logicalModelsDir, { recursive: true });
          }

          await layerService.saveConfig(defaultLayers);
        } catch (err) {
          // A layers.json with a mistake in it is the user's to fix: Try Again would refuse again.
          if (err instanceof LayersFileUnreadableError) {
            showCommandFailure(layersFailure(SET_UP_TITLE, err, {
              workspaceRoot, layersPath: layerService.getConfigPath(), doing: 'while saving layers.json',
              outcome: 'The layers weren\'t saved.',
            }), err);
            return;
          }
          // Each step skips what is already there, so Try Again finishes the job.
          showCommandFailure(writeFailure(SET_UP_TITLE, err, {
            workspaceRoot, target: path.join(fullSemanticDir, 'layers.json'), doing: `while creating the ${semanticDir}/ folder`,
            outcome: `Some of ${semanticDir}/ may already have been created.`, retry: true,
          }), err, { retry: () => vscode.commands.executeCommand('erdStudio.setupSemanticDirectory') });
          return;
        }

        // Update context keys so view/title menus appear
        refreshContextKeys();
        treeProvider.refresh();
        await new Promise(resolve => setTimeout(resolve, 100));
        void vscode.window.showInformationMessage('ERD Studio directory created! Now create your first diagram.');
        await vscode.commands.executeCommand('erdStudio.createDomain');
      },
    ),
    // -------------------------------------------------------------------------
    // Layer Management Commands (unchanged)
    // -------------------------------------------------------------------------
    registerCommand(
      'erdStudio.addLayer',
      // New Diagram's layer picker passes `{ thenNewDiagram: true }` and goes on
      // with the id this returns; anywhere else, the toast offers that step. The
      // canvas's "not one of the project's layers" screen (#439) passes `{ name }`,
      // its diagram's folder, so the box starts with the layer that diagram needs.
      async (options?: unknown): Promise<string | undefined> => {
        const thenNewDiagram = typeof options === 'object' && options !== null
          && (options as { thenNewDiagram?: unknown }).thenNewDiagram === true;
        const suggested = typeof options === 'object' && options !== null
          && typeof (options as { name?: unknown }).name === 'string' ? (options as { name: string }).name : undefined;
        // One question: the name people read. Its folder (the id) follows from it.
        const typed = await vscode.window.showInputBox({
          ...(suggested ? { value: suggested } : {}),
          title: 'New Layer',
          prompt: `Name the layer. ${LAYER_DEFINITION}`,
          placeHolder: 'e.g. Staging, Marts, Platinum',
          ignoreFocusOut: true,
          validateInput: (value: string) => {
            if (!value.trim()) { return 'Give the layer a name'; }
            const id = layerIdFromName(value);
            if (!/^[a-z]/.test(id)) { return 'Start the name with a letter'; }
            if (layerService.hasLayer(id)) { return `There is already a layer "${layerService.getLabel(id)}"`; }
            // ERD Studio's own folders (#162, §1.1: `tables`, `templates`, `logical-models`, any case); a project that already has the layer keeps it.
            if (isReservedLayerName(id)) { return reservedLayerNameMessage(id); }
            return { message: `Its folder: ${semanticDir}/${id}/`, severity: vscode.InputBoxValidationSeverity.Info };
          },
        });
        if (!typed?.trim()) return undefined;
        const layerId = layerIdFromName(typed);
        const label = typed.trim().charAt(0).toUpperCase() + typed.trim().slice(1);
        const abbreviation = layerId.replace(/[^a-z0-9]/g, '').slice(0, 3).toUpperCase();
        // A colour no layer uses yet; Edit Layer → Change Color picks another.
        const used = new Set(layerService.getAllLayers().map((l) => l.color.toLowerCase()));
        const palette = [...LAYER_COLOR_OPTIONS.filter((o) => o.value !== 'custom').map((o) => o.value), ...AUTO_DETECT_COLORS];
        const color = palette.find((c) => !used.has(c.toLowerCase())) ?? palette[layerService.getAllLayers().length % palette.length];

        let added = false;
        try {
          await layerService.addLayer({
            id: layerId,
            label,
            abbreviation,
            color,
            creatable: true,
          });
          added = true;

          // Create layer directory
          const layerDir = path.join(workspaceRoot, semanticDir, layerId);
          if (!fs.existsSync(layerDir)) {
            fs.mkdirSync(layerDir, { recursive: true });
          }

          refreshContextKeys();
          treeProvider.refresh();
          decorationProvider.refresh();
          // A canvas refused because its folder was not a layer (#439) opens now. The
          // layers.json watcher skips this write (our own), so nothing else reloads them.
          void editorProvider.refreshAllOpenSubjectAreas();
          if (thenNewDiagram) return layerId;
          // The next step is a diagram in it; renaming and recolouring are on the layer's right-click menu.
          const NEW_DIAGRAM = 'New Diagram in It…';
          void Promise.resolve(vscode.window.showInformationMessage(
            `Layer "${label}" added. Right-click it to rename or recolour it.`, NEW_DIAGRAM,
          )).then((choice) => {
            if (choice === NEW_DIAGRAM) void vscode.commands.executeCommand('erdStudio.createDomain', layerId);
          });
          return layerId;
        } catch (err) {
          if (added) { refreshContextKeys(); treeProvider.refresh(); decorationProvider.refresh(); }
          // Added since the name box checked (another window, git): the sidebar was stale.
          layerService.invalidateCache();
          if (!added && !layerService.getLoadError() && layerService.hasLayer(layerId)) {
            treeProvider.refresh();
            decorationProvider.refresh();
            showCommandFailure({
              title: 'Add Layer', message: `The layer "${layerId}" is already in layers.json. The sidebar has been refreshed.`, buttons: [],
            }, undefined);
            return undefined;
          }
          showCommandFailure(layersFailure('Add Layer', err, {
            workspaceRoot, layersPath: layerService.getConfigPath(),
            doing: added ? 'while creating the layer\'s folder' : 'while saving layers.json',
            outcome: added ? `The layer was added, but its folder in ${semanticDir}/ wasn't created.` : 'The layer wasn\'t added.',
          }), err);
          return undefined;
        }
      },
    ),
    registerCommand(
      'erdStudio.editLayer',
      async (element?: TreeElement) => {
        let layerId: string | undefined;
        if (element && element.type === 'layer') {
          layerId = element.layer;
        } else {
          const layers = layerService.getAllLayers();
          const layerPick = await vscode.window.showQuickPick(
            layers.map(l => ({ label: l.label, value: l.id })),
            { placeHolder: 'Select layer to edit' },
          );
          if (!layerPick) return;
          layerId = layerPick.value;
        }

        const layer = layerService.getLayer(layerId);
        if (!layer) {
          showLayerGone('Edit Layer', layerId);
          return;
        }

        const editOptions = [
          { label: '$(edit) Rename Layer', value: 'rename' },
          { label: '$(symbol-color) Change Color', value: 'color' },
          { label: '$(tag) Change Abbreviation', value: 'abbreviation' },
        ];
        const editChoice = await vscode.window.showQuickPick(editOptions, {
          placeHolder: `Edit layer: ${layer.label}`,
        });
        if (!editChoice) return;

        try {
          switch (editChoice.value) {
            case 'rename': {
              const newLabel = await vscode.window.showInputBox({
                prompt: 'New layer display name', value: layer.label, ignoreFocusOut: true,
                validateInput: (value: string) => (value.trim() ? undefined : 'Layer name is required'),
              });
              if (newLabel === undefined || newLabel.trim() === layer.label) return;
              await layerService.updateLayer(layerId, { label: newLabel.trim() });
              break;
            }
            case 'color': {
              const colorPick = await vscode.window.showQuickPick(LAYER_COLOR_OPTIONS, { placeHolder: 'Select new color' });
              if (!colorPick) return;
              let color = colorPick.value;
              if (color === 'custom') {
                const customColor = await vscode.window.showInputBox({
                  prompt: 'Enter hex color (e.g., #ff5733)', value: layer.color, ignoreFocusOut: true,
                  validateInput: (value: string) => { if (!/^#[0-9a-fA-F]{6}$/.test(value)) { return 'Invalid hex color format'; } return undefined; },
                });
                if (!customColor) return;
                color = customColor;
              }
              await layerService.updateLayerColor(layerId, color);
              break;
            }
            case 'abbreviation': {
              const newAbbrev = await vscode.window.showInputBox({
                prompt: 'New abbreviation (3-4 characters)', value: layer.abbreviation, ignoreFocusOut: true,
                validateInput: (value: string) => {
                  if (!value || value.trim().length === 0) { return 'Abbreviation is required'; }
                  if (value.trim().length > 4) { return 'Abbreviation should be 3-4 characters'; }
                  return undefined;
                },
              });
              if (newAbbrev === undefined) return;
              await layerService.updateLayer(layerId, { abbreviation: newAbbrev.trim().toUpperCase() });
              break;
            }
          }

          treeProvider.refresh();
          decorationProvider.refresh();
          void vscode.window.showInformationMessage(`Layer "${layer.label}" updated.`);
        } catch (err) {
          // Removed since it was picked (another window, git): the sidebar was stale.
          layerService.invalidateCache();
          if (!layerService.getLoadError() && !layerService.getLayer(layerId)) { showLayerGone('Edit Layer', layerId); return; }
          showCommandFailure(layersFailure('Edit Layer', err, {
            workspaceRoot, layersPath: layerService.getConfigPath(), doing: 'while saving layers.json', outcome: 'The layer wasn\'t changed.',
          }), err);
        }
      },
    ),
    registerCommand(
      'erdStudio.removeLayer',
      async (element?: TreeElement) => {
        let layerId: string | undefined;
        if (element && element.type === 'layer') {
          layerId = element.layer;
        } else {
          const layers = layerService.getAllLayers();
          const layerPick = await vscode.window.showQuickPick(
            layers.map(l => ({ label: l.label, value: l.id })),
            { placeHolder: 'Select layer to remove' },
          );
          if (!layerPick) return;
          layerId = layerPick.value;
        }

        const layer = layerService.getLayer(layerId);
        if (!layer) {
          showLayerGone('Remove Layer', layerId);
          return;
        }

        const domains = subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir);
        const layerDomains = domains.filter(d => d.layer === layerId);
        if (layerDomains.length > 0) {
          void vscode.window.showErrorMessage(
            `Can't remove the layer "${layer.label}": it holds ${layerDomains.length === 1 ? '1 diagram' : `${layerDomains.length} diagrams`}. Delete or move ${layerDomains.length === 1 ? 'it' : 'them'} first.`,
          );
          return;
        }

        // Never while it holds tables or relationships files (§2.8).
        const layerDir = path.join(workspaceRoot, semanticDir, layerId);
        const held = layerLibraryFiles(layerDir);
        if (held.tables > 0 || held.relationships > 0) {
          const what = [
            ...(held.tables > 0 ? [`${held.tables} table${held.tables === 1 ? '' : 's'}`] : []),
            ...(held.relationships > 0 ? [`${held.relationships} relationships file${held.relationships === 1 ? '' : 's'}`] : []),
          ].join(' and ');
          void vscode.window.showErrorMessage(
            `Can't remove the layer "${layer.label}": it holds ${what}. Move or delete ${held.tables + held.relationships === 1 ? 'it' : 'them'} first.`,
          );
          return;
        }

        const folder = `${semanticDir}/${layerId}/`;
        const confirm = await vscode.window.showWarningMessage(
          removeLayerQuestion(layer.label, folder, fs.existsSync(layerDir), filesLeftInLayer(layerDir)),
          { modal: true },
          'Remove',
        );
        if (confirm !== 'Remove') return;

        let removed = false;
        try {
          await layerService.removeLayer(layerId);
          removed = true;

          // Its folder only when nothing is left in it, looked at again now: a file may have
          // arrived while the question was open (#488).
          const kept = filesLeftInLayer(layerDir).length > 0;
          if (!kept && fs.existsSync(layerDir)) {
            await vscode.workspace.fs.delete(vscode.Uri.file(layerDir), { recursive: true });
          }

          treeProvider.refresh();
          decorationProvider.refresh();
          void vscode.window.showInformationMessage(`Layer "${layer.label}" removed.${kept ? ` Its folder, ${folder}, was kept.` : ''}`);
        } catch (err) {
          if (removed) { treeProvider.refresh(); decorationProvider.refresh(); }
          layerService.invalidateCache();
          if (!removed && !layerService.getLoadError() && !layerService.getLayer(layerId)) { showLayerGone('Remove Layer', layerId); return; }
          showCommandFailure(layersFailure('Remove Layer', err, {
            workspaceRoot, layersPath: layerService.getConfigPath(),
            doing: removed ? 'while deleting the layer\'s folder' : 'while saving layers.json',
            outcome: removed ? `The layer was removed, but its folder in ${semanticDir}/ is still there.` : 'The layer wasn\'t removed.',
          }), err);
        }
      },
    ),
    registerCommand(
      'erdStudio.initializeLayerConfig',
      async () => {
        // saveConfig refuses to overwrite an unreadable layers.json (H18) —
        // surface that as a message rather than an unhandled command failure.
        try {
          const detected = layerService.detectLayersFromFilesystem();
          if (detected.length === 0) {
            const defaultLayers = layerService.getAllLayers();
            await layerService.saveConfig(defaultLayers);
            refreshContextKeys();
            void vscode.window.showInformationMessage(`Layer configuration saved: ${defaultLayers.map((l) => l.label).join(', ')}.`);
            return;
          }

          const layerNames = detected.map(l => l.label).join(', ');
          const choice = await vscode.window.showInformationMessage(
            `Detected layers: ${layerNames}. Save this configuration?`,
            'Save', 'Customize', 'Cancel',
          );

          if (choice === 'Save') {
            await layerService.saveConfig(detected);
            layerService.invalidateCache();
            refreshContextKeys();
            treeProvider.refresh();
            decorationProvider.refresh();
            void vscode.window.showInformationMessage(`Layer configuration saved to ${semanticDir}/layers.json`);
          } else if (choice === 'Customize') {
            await layerService.saveConfig(detected);
            refreshContextKeys();
            const uri = vscode.Uri.file(layerService.getConfigPath());
            await vscode.commands.executeCommand('vscode.open', uri);
          }
        } catch (err) {
          showCommandFailure(layersFailure('Initialize Layer Configuration', err, {
            workspaceRoot, layersPath: layerService.getConfigPath(), doing: 'while saving layers.json', outcome: 'layers.json was not changed.',
          }), err);
        }
      },
    ),
    // -------------------------------------------------------------------------
    // AI Coding Harness Installation
    // -------------------------------------------------------------------------
    registerCommand(
      'erdStudio.installCodingHarness',
      async () => {
        const harnessService = new HarnessService(semanticDir);
        const existing = harnessService.detectExisting(workspaceRoot);
        const staleTargets = harnessService.detectStale(workspaceRoot);
        const staleIds = new Set(staleTargets.map(t => t.id));

        // Build QuickPick items with existing/outdated status
        const items = HARNESS_TARGETS.map(target => {
          const exists = existing.get(target.id);
          const isStale = staleIds.has(target.id);
          let description = target.description;
          if (exists && isStale) {
            description = '$(warning) outdated — update available';
          } else if (exists) {
            // A file without our version marker was not written by ERD Studio.
            let managed = false;
            try {
              managed = extractHarnessVersion(
                fs.readFileSync(path.join(workspaceRoot, target.relativePath), 'utf-8'),
              ) !== null;
            } catch {
              // unreadable — treat as unmanaged
            }
            description = managed
              ? '$(check) installed (v' + HARNESS_VERSION + ')'
              : target.id === 'codex'
                ? '$(info) existing AGENTS.md — ERD Studio section will be appended'
                : '$(warning) existing file not managed by ERD Studio — will be replaced';
          }
          return {
            label: target.label,
            description,
            picked: isStale, // Pre-select outdated targets
            target,
            exists,
          };
        });

        const selected = await vscode.window.showQuickPick(items, {
          placeHolder: 'Choose the AI assistants to install ERD Studio\'s helper files for',
          canPickMany: true,
          ignoreFocusOut: true,
        });

        if (!selected || selected.length === 0) { return; }

        // Always overwrite — harness files are managed by the extension.
        // A skill folder also gets the pre-edit hook of each detected
        // assistant that reads it (Copilot and Codex when none is detected).
        const hookAssistants = recommendedHookAssistants(detectAiAssistants());
        runHarnessInstalls(
          selected.map(s => s.target),
          (target) => harnessService.install(workspaceRoot, target, true, { hookAssistants }),
          { workspaceRoot, verb: 'install', title: INSTALL_HELPERS_TITLE },
          (results) => void vscode.window.showInformationMessage(
            `AI helper files: ${results.length} installed.`,
          ),
        );
      },
    ),
  );

  // One poll for the issues this user filed. No-ops without a silent GitHub
  // session, with `feedback.trackReports` off, or when the cache is still
  // fresh, so it costs nothing on a normal activation.
  void trackingService.refresh();

  // -------------------------------------------------------------------------
  // Welcome panel + Set Up My AI Helper
  // -------------------------------------------------------------------------
  const cliLauncher = new CliLauncherService();
  const launcherOptions: CliLauncherOptions = {
    homeDir: os.homedir(),
    extensionVersion: currentVersion,
    execPath: process.execPath,
    cliSourcePath: path.join(context.extensionUri.fsPath, 'dist', 'cli.js'),
  };
  const firstWorkspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  // The workspace folder that holds the dbt project — in a multi-root
  // workspace not necessarily the first one (#82). Used to describe where the
  // project sits and to tell Copilot's "nested project" hint apart from a
  // project that is itself a root folder. The Claude command keeps the first
  // folder: that is where a new terminal starts, so it decides whether the
  // copied command needs a `cd`.
  const projectWorkspaceFolder =
    vscode.workspace.getWorkspaceFolder(vscode.Uri.file(workspaceRoot))?.uri.fsPath ?? firstWorkspaceFolder;
  const setupHarness = new HarnessService(semanticDir);

  const getGettingStartedStatus = async (): Promise<GettingStartedStatus> => {
    const status = setupHarness.harnessStatus(workspaceRoot);
    const harness = {
      claude: { schemaSkill: status.claude.schemaSkill, setupSkill: status.claude.setupSkill },
      agents: status.agents,
    };
    const cli = cliLauncher.status(launcherOptions);
    const assistants = detectAiAssistants();
    const relative = projectWorkspaceFolder ? path.relative(projectWorkspaceFolder, workspaceRoot) : '';
    return {
      hasProject: true,
      logicalOnly: !hasDbt,
      // Convert to DBML is offered only for a project from before 2.0.
      storage: projectStorageOf(tableLibraryService),
      harness,
      cli,
      helper: deriveAiHelperState(harness, cli, assistants),
      claude: detectClaude().availability,
      assistants,
      domainCount: subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir).length,
      project: {
        name: path.basename(workspaceRoot),
        relativePath: relative && !relative.startsWith('..') && !path.isAbsolute(relative)
          ? relative.split(path.sep).join('/')
          : null,
      },
    };
  };
  const setupClipboardText = (assistant: Parameters<typeof promptFor>[0] = 'claude'): string =>
    promptFor(assistant, workspaceRoot, firstWorkspaceFolder, process.platform);

  const runSetup = async (opts: { launcherOnly?: boolean } = {}) => {
    const outcome = await runSetupAiHelper({
      root: workspaceRoot,
      ...(opts.launcherOnly ? { launcherOnly: true } : {}),
      harness: setupHarness,
      launcher: cliLauncher,
      launcherOptions,
      assistants: detectAiAssistants(),
      logicalOnly: !hasDbt,
      confirmReplace: async (unmanaged, targets) => {
        const REPLACE = 'Replace';
        const KEEP = 'Keep mine';
        const choice = await vscode.window.showWarningMessage(
          `${unmanaged.join(' and ')} ${unmanaged.length === 1 ? "exists and wasn't" : "exist and weren't"} ` +
            "written by ERD Studio. Replace with ERD Studio's version?",
          {
            modal: true,
            detail: `Keep mine leaves ${unmanaged.length === 1 ? 'that file' : 'those files'} exactly as ` +
              `${unmanaged.length === 1 ? 'it is' : 'they are'} and installs everything else ` +
              `(${keepMineInstalls(unmanaged, targets)}) plus the checking tool.`,
          },
          REPLACE,
          KEEP,
        );
        return choice === REPLACE ? 'replace' : choice === KEEP ? 'keep' : undefined;
      },
    });
    if (outcome.filesWritten.length > 0) { refreshContextKeys(); }
    // The AI helper files or the checking tool could not be written, or Set
    // Up failed (#388, #415): said with its buttons whether the panel or the
    // palette ran it (the panel's own text names Try Again, which only this
    // toast has). Try Again runs the command again; after the checking tool
    // alone failed, only that part (so a Keep mine is not asked again).
    if (outcome.failure) {
      const retryArg = outcome.failure.retry === 'launcher' ? [SETUP_LAUNCHER_ONLY_ARG] : [];
      showHarnessFailure(
        { message: outcome.message, ...outcome.failure },
        () => vscode.commands.executeCommand('erdStudio.setupAiHelper', ...retryArg),
      );
    }
    return outcome;
  };

  gettingStartedDeps = {
    workspaceRoot,
    semanticDir,
    // The panel's logical-only page: New diagram / Import DBML, no dbt steps.
    logicalOnly: !hasDbt,
    runSetup,
    getStatus: getGettingStartedStatus,
    clipboardText: setupClipboardText,
    workspaceFolder: projectWorkspaceFolder,
    // The folder's suggestion (the How-to clips follow it).
    startIntent,
    // One text line above the Welcome panel's cards ("12 dbt models · medallion
    // layout · manifest 2 days old"). Reads what the canvas already caches;
    // a missing manifest is fine and is reported as such, never an error.
    // None in a folder without dbt: there are no dbt models to summarise.
    getProjectSummary: !hasDbt ? undefined : async () => {
      const ymlData = await ymlParserService.loadYmlData(workspaceRoot);
      const loaded = await manifestService.loadManifest(workspaceRoot);
      const manifest = manifestService.isMissing ? undefined : loaded;
      if (manifestService.isMissing) { telemetry.featureOnce('manifestMissingWelcome'); }
      return computeProjectSummary({
        models: listDraftModels({ ymlData, manifest, projectRoot: workspaceRoot, modelPaths: dbtConfig.modelPaths }),
        manifest,
        manifestMtime: readManifestMtime(workspaceRoot, dbtConfig),
        now: Date.now(),
      });
    },
  };

  context.subscriptions.push(
    registerCommand('erdStudio.setupAiHelper', async (arg?: unknown) => {
      const outcome = await runSetup({ launcherOnly: isSetupLauncherOnlyArg(arg) });
      await GettingStartedPanel.currentPanel?.postSetupResult(outcome);
      if (!outcome.ok) {
        // A failure to write the AI helper files has had its toast already (runSetup, #388).
        if (!outcome.failure && outcome.message !== SETUP_CANCELLED_MESSAGE) {
          void vscode.window.showErrorMessage(`ERD Studio: ${outcome.message}`);
        }
        return;
      }
      // Offer an Open button for each assistant the editor can open, and one
      // Copy for the first detected assistant (Claude Code when none is).
      const assistants = detectAiAssistants();
      const OPEN_CLAUDE = 'Open Claude Code';
      const OPEN_COPILOT = 'Open Copilot Chat';
      const COPY = 'Copy prompt';
      const buttons = [
        ...(assistants.includes('claude') ? [OPEN_CLAUDE] : []),
        ...(assistants.includes('copilot') ? [OPEN_COPILOT] : []),
        COPY,
      ];
      const choice = await vscode.window.showInformationMessage(
        `${outcome.message} Guide not showing? Start your assistant from ${path.basename(workspaceRoot)}.`,
        ...buttons,
      );
      if (choice === OPEN_CLAUDE) {
        await openClaudeCode({ dbtRoot: workspaceRoot, clipboardText: setupClipboardText('claude'), logicalOnly: !hasDbt });
      } else if (choice === OPEN_COPILOT) {
        await openCopilotChat({ dbtRoot: workspaceRoot, workspaceFolder: projectWorkspaceFolder, logicalOnly: !hasDbt });
      } else if (choice === COPY) {
        await vscode.env.clipboard.writeText(setupClipboardText(assistants[0] ?? 'claude'));
      }
    }),
  );

  // The start suggestion (src/services/startSuggestion.ts): a folder with no
  // diagram whose start is obvious gets one notification offering it. Its
  // state is workspace state (machine-local: nothing goes into the repo), plus
  // one global-state record for the machine (new install or upgrader, and the
  // showings in every folder: an upgrader is asked once per machine);
  // erdStudio.startSuggestions can be committed to turn it off for a team.
  const startSuggestionState = (): StartSuggestionState =>
    readStartSuggestionState(context.workspaceState.get(START_SUGGESTION_STATE_KEY));
  const saveStartSuggestionState = (state: StartSuggestionState): Thenable<void> =>
    context.workspaceState.update(START_SUGGESTION_STATE_KEY, state);
  const startSuggestionMachine = (): StartSuggestionMachine =>
    readStartSuggestionMachine(context.globalState.get(START_SUGGESTION_MACHINE_KEY));
  const saveStartSuggestionMachine = (machine: StartSuggestionMachine): Thenable<void> =>
    context.globalState.update(START_SUGGESTION_MACHINE_KEY, machine);
  const startSuggestionsSettingOn = (): boolean => getErdStudioSetting<boolean>(START_SUGGESTIONS_SETTING, true) !== false;
  // The palette shows Turn Off… or Turn On… (package.json gates them on this key).
  const publishStartSuggestionsOff = (): void => {
    void vscode.commands.executeCommand('setContext', START_SUGGESTIONS_OFF_CONTEXT_KEY,
      startSuggestionsOff(startSuggestionState(), startSuggestionsSettingOn()));
  };
  publishStartSuggestionsOff();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`erdStudio.${START_SUGGESTIONS_SETTING}`)) publishStartSuggestionsOff();
    }),
    registerCommand(TURN_OFF_START_SUGGESTIONS_COMMAND, async () => {
      await saveStartSuggestionState({ ...startSuggestionState(), off: true });
      telemetry.feature('startSuggestionsOff');
      publishStartSuggestionsOff();
      void vscode.window.showInformationMessage(START_SUGGESTIONS_OFF_MESSAGE, UNDO_BUTTON).then((choice) => {
        if (choice === UNDO_BUTTON) void vscode.commands.executeCommand(TURN_ON_START_SUGGESTIONS_COMMAND, START_SUGGESTIONS_UNDO_ARG);
      });
    }),
    registerCommand(TURN_ON_START_SUGGESTIONS_COMMAND, async (arg?: unknown) => {
      // A fresh start: the count and an earlier answer are forgotten too. From the
      // palette it is asked for here, so an upgrader's once-per-machine limit does not
      // hold this folder back. An Undo (#305) only takes the off back: it keeps an
      // earlier Turn On's `on` but never sets it, so Off then Undo cannot lift the
      // machine limit in a folder it held back.
      const undo = isStartSuggestionsUndo(arg);
      const next: StartSuggestionState = undo
        ? { shown: 0, ...(startSuggestionState().on === true ? { on: true } : {}) }
        : { shown: 0, on: true };
      await saveStartSuggestionState(next);
      publishStartSuggestionsOff();
      if (!startSuggestionsSettingOn()) {
        const choice = await vscode.window.showInformationMessage(START_SUGGESTIONS_SETTING_OFF_MESSAGE, OPEN_SETTINGS_BUTTON);
        if (choice === OPEN_SETTINGS_BUTTON) {
          void vscode.commands.executeCommand('workbench.action.openSettings', `erdStudio.${START_SUGGESTIONS_SETTING}`);
        }
        return;
      }
      // The message promises a suggestion next time: an Undo the machine limit still
      // holds back (an upgrader already asked elsewhere) says nothing rather than promise it.
      if (startSuggestionDue({ settingOn: true, state: next, machine: startSuggestionMachine(), hasDiagrams: false })) {
        void vscode.window.showInformationMessage(START_SUGGESTIONS_ON_MESSAGE);
      }
    }),
  );
  activationPhase = 'Prompts';
  /** Set by the end of activate(): show the next offered prompt when `from` held the window but showed nothing. */
  let handOverActivationPrompt: (from: SessionPromptKind) => Promise<void> = async () => {};
  // Activation's own prompt is decided: shown, or handed on by the start suggestion
  // after its look. Until then the nothing-found notification does not ask for the
  // window, so a first run's walkthrough (or any prompt activation offers) keeps it.
  let settleActivationPrompts: () => void = () => {};
  const activationPromptsSettled = new Promise<void>((resolve) => { settleActivationPrompts = resolve; });
  // Keep marks the folder as started (§3.4): no "This project has 1 ERD Studio
  // diagram" about the diagram just made, and the start suggestion is answered.
  onDraftKept = async () => {
    await context.workspaceState.update(DIAGRAMS_NUDGE_SHOWN_KEY, true);
    await saveStartSuggestionState({ ...startSuggestionState(), answered: true });
  };
  // The automatic draft (Draft-first §3.1, src/services/draftTriggers.ts →
  // autoDraftDue): only once the user opened the empty Diagrams view in this
  // folder — never because activation ran — and only once activation's own
  // prompt is decided (it claims the window's one prompt, kind `draft`). The
  // folder's find (once per folder) or, with nothing found, the example (once
  // per machine); never with a diagram, a table or an open canvas. Its flag is
  // written before it shows, so a crash cannot make it repeat. It is quiet: a
  // draft that cannot be built ends silently (`draftUnavailable`), leaving the
  // sidebar's starts.
  let autoDraftAsked = false;
  onEmptyDiagramsViewShown = () => {
    if (!emptyDiagramsViewShown || autoDraftAsked) return;
    void activationPromptsSettled.then(async () => {
      if (autoDraftAsked) return;
      const intent = await startIntent.refresh();
      const kind: AutoDraft | undefined = autoDraftDue({
        settingOn: startSuggestionsSettingOn(),
        state: startSuggestionState(),
        hasDiagrams: subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir).length > 0,
        hasTables: tableLibraryService.listTableFiles().length > 0,
        canvasOpen: hasOpenSubjectAreaCanvas(),
        intent,
        exampleShownOnMachine: context.globalState.get<boolean>(EXAMPLE_DRAFT_SHOWN_KEY) === true,
      });
      if (!kind || autoDraftAsked || draftPreview.isOpen()) return;
      // Another prompt had this window: the draft waits for a later one.
      if (!sessionPrompts.claim('draft')) {
        telemetry.featureOnce('draftWaitedForPrompt');
        return;
      }
      autoDraftAsked = true;
      if (kind === 'find') await saveStartSuggestionState({ ...startSuggestionState(), draftShown: true });
      else await context.globalState.update(EXAMPLE_DRAFT_SHOWN_KEY, true);
      log.info(`Session prompt: draft (${kind}, the empty Diagrams view was opened)`);
      let shown = false;
      let markShown: () => void = () => {};
      const firstShown = new Promise<void>((resolve) => { markShown = resolve; });
      onDraftAsk = () => { shown = true; markShown(); };
      // A progress bar on the Diagrams view while the draft builds (it opens with the focus left there).
      const run = Promise.resolve()
        .then(() => (kind === 'find' && intent ? runFindDraft(intent) : runExampleDraft('sidebar', true)))
        .catch((err: unknown) => {
          telemetry.error('draftBuildFailed');
          log.warn('[ERD Studio] The automatic draft failed:', err);
        })
        .finally(() => markShown());
      // Both sidebars show it: the native view's bar, and the glass Diagrams section's header.
      void glassSidebar.withSectionProgress('diagrams', () => firstShown);
      await firstShown;
      onDraftAsk = () => {};
      if (!shown) {
        telemetry.feature('draftUnavailable');
        // Which draft it was going to be (the reason, when there is one, came from its quietDrop).
        const unavailable = draftUnavailableFeature(kind, kind === 'find' ? intent : undefined);
        if (unavailable) telemetry.feature(unavailable);
        log.info("[ERD Studio] The automatic draft could not be built; the sidebar's starts remain.");
      }
      await run;
    }).catch((err: unknown) => {
      telemetry.error('activationPromptFailed');
      log.warn('[ERD Studio] The automatic draft failed:', err);
    });
  };

  // First run (spec C.5, addendum P4). A fresh install opens the Get Started
  // walkthrough once per machine (the Welcome panel where the host has no
  // walkthrough command), but not in a project that already has diagrams (a
  // teammate's clone): the existing-diagrams notice below opens one of them
  // instead, and the walkthrough stays owed for a folder with none. An
  // upgrader gets one non-modal notice. The "shown" flag is written BEFORE the
  // walkthrough opens so a crash cannot loop.
  // Every prompt from here on is only offered (activationPrompts); the end of
  // activate() shows one of them.
  // A plain folder (no dbt_project.yml, no ERD folder yet) is where someone
  // merely clicked the ERD Studio icon: no notice, no QuickPick, no prompt —
  // the sidebar's welcome view is the whole offer there. Deferred flags stay
  // unset, so they come in a folder that has something to work on.
  const quietActivation = !hasDbt && !fs.existsSync(fullSemanticDirPath);
  const existingDiagrams = subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir);
  // #332: the arrival. The first activation in this workspace, in a project
  // that already has a model (diagrams or tables): it came with the folder,
  // a teammate's clone most of the time. Decided once per workspace whether
  // telemetry is on or not, so turning it on later never counts an old
  // workspace; a workspace an earlier version ran in is never counted.
  {
    const alreadyDecided = context.workspaceState.get<boolean>(SHARED_MODEL_DECIDED_KEY) === true;
    if (!alreadyDecided) {
      try {
        const hasModel = existingDiagrams.length > 0 || tableLibraryService.listTableFiles().length > 0;
        // The example's own window (its hand-off is read again, and cleared, below).
        const openedAsExample = takePendingExample(context.globalState.get(PENDING_EXAMPLE_OPEN_KEY), workspaceRoot, Date.now()) !== undefined;
        if (isSharedModelArrival({ ranHereBefore, hasModel, alreadyDecided, openedAsExample })) telemetry.featureOnce('sharedModelFirstOpened');
      } catch { /* telemetry must never break activation */ }
      await context.workspaceState.update(SHARED_MODEL_DECIDED_KEY, true);
    }
  }
  /** A first run in a folder with no diagram: the window is left for the draft (Draft-first §3.4). */
  let firstRunLeftForDraft = false;
  {
    const pending = context.globalState.get<boolean>(GETTING_STARTED_PENDING_KEY) === true;
    const shown = context.globalState.get<boolean>(GETTING_STARTED_SHOWN_KEY) === true;
    if (pending && !shown && !gettingStartedAutoOpened) {
      // A first run in a project that already has diagrams (a teammate's
      // clone) gets their notice instead; the walkthrough waits for a folder
      // with none. Counted, so the funnel does not read it as "saw no start".
      if (existingDiagrams.length > 0) telemetry.featureOnce('firstRunHasDiagrams');
      // Draft-first (§3.4): in a folder the draft takes the walkthrough's place
      // (walkthroughAutoOpens), and the walkthrough stays reachable (Help &
      // Feedback, VS Code's Welcome page, the palette). The first run is spent
      // here: this window is the draft's (the ERD Studio icon, or the start
      // suggestion's Show Me), so no other activation prompt (the AI helper
      // offer, the upgrade notice…) takes it; they ask in a later window.
      if (existingDiagrams.length === 0 && !walkthroughAutoOpens({ hasFolder: true, owed: true })) {
        if (sessionPrompts.claimed !== undefined) {
          // Another prompt already had this window (an earlier folder of the
          // same extension host): the first run waits for a window of its own.
          telemetry.featureOnce('walkthroughWaited');
        } else {
          firstRunLeftForDraft = true;
          await context.globalState.update(GETTING_STARTED_SHOWN_KEY, true);
          await context.globalState.update(GETTING_STARTED_PENDING_KEY, undefined);
        }
      }
      if (existingDiagrams.length === 0 && walkthroughAutoOpens({ hasFolder: true, owed: true })) activationPrompts.set('walkthrough', async () => {
        gettingStartedAutoOpened = true;
        await context.globalState.update(GETTING_STARTED_SHOWN_KEY, true);
        await context.globalState.update(GETTING_STARTED_PENDING_KEY, undefined);
        const deps = gettingStartedDeps;
        // The walkthrough's start step follows the suggestion (erdStudio.startIntent).
        startIntent.scheduleRefresh();
        await openWalkthrough(() => GettingStartedPanel.createOrShow(context, deps));
      });
    } else if (pending && shown) {
      // Another window got there first.
      await context.globalState.update(GETTING_STARTED_PENDING_KEY, undefined);
    } else if (!pending && !shown && !quietActivation) activationPrompts.set('upgradeNotice', async () => {
      await context.globalState.update(GETTING_STARTED_SHOWN_KEY, true);
      // Without dbt the guided setup and the dbt video don't apply: the notice
      // offers the Welcome page's logical-only start instead.
      void vscode.window.showInformationMessage(UPGRADE_NOTICE_MESSAGE, TOUR_LABEL, 'Not now').then((choice) => {
        if (choice === TOUR_LABEL) { void vscode.commands.executeCommand('erdStudio.showGettingStarted'); }
      });
    });
  }

  // The major update notice (src/services/majorUpdateNotice.ts): the first
  // window after a major update that it wins says the new version has a
  // guide. Owed since the top of activate(); never in a quiet activation (it
  // stays owed for a folder that has something to work on). Its shown flag is
  // written only when it shows, and before it does, so a crash cannot repeat it.
  if (!quietActivation && majorNoticeDue(context.globalState, currentVersion) !== undefined) {
    activationPrompts.set('majorUpdateNotice', async () => {
      // Looked at again: the guide may have run (or another window shown it) since it was offered.
      const major = await markMajorNoticeShown(context.globalState, currentVersion);
      if (major === undefined) {
        log.info('The major update notice is no longer due: nothing shown');
        return;
      }
      telemetry.feature('majorUpdateNoticeShown');
      void Promise.resolve(vscode.window.showInformationMessage(
        majorUpdateNoticeMessage(major),
        SHOW_ME_AROUND_LABEL,
        WHATS_NEW_LABEL,
        MAJOR_NOTICE_NOT_NOW,
      )).then((choice) => {
        if (choice === SHOW_ME_AROUND_LABEL) {
          // The command itself, as the Help & Feedback row runs it: the newest diagram with the
          // guide's canvas part, else the folder's draft (or the example) with its draft part.
          telemetry.feature('majorUpdateNoticeShowMeAround');
          return vscode.commands.executeCommand(SHOW_ME_AROUND_COMMAND);
        }
        if (choice === WHATS_NEW_LABEL) {
          telemetry.feature('majorUpdateNoticeWhatsNew');
          return openWhatsNew(context.extensionUri);
        }
        return undefined;
      }).then(undefined, (err: unknown) => log.warn('[ERD Studio] The major update notice\'s button failed:', err));
    });
  }

  // An example project from Open an Example Project… opens in a window of
  // its own; its first diagram opens here, so one click lands on a canvas.
  // (No "This project has N diagrams" toast on top of it.)
  {
    const examplePath = takePendingExample(context.globalState.get(PENDING_EXAMPLE_OPEN_KEY), workspaceRoot, Date.now());
    if (examplePath) {
      // Its first canvas is this window's one prompt: no AI helper offer over it.
      sessionPrompts.claim('exampleOpen');
      await context.globalState.update(PENDING_EXAMPLE_OPEN_KEY, undefined);
      await context.workspaceState.update(DIAGRAMS_NUDGE_SHOWN_KEY, true);
      void vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(examplePath), SUBJECT_AREA_EDITOR_VIEW_TYPE).then(
        () => telemetry.feature('exampleDiagramShown'),
        (err) => log.warn('[ERD Studio] Could not open the example\'s first diagram:', err),
      );
    }
  }

  // Existing diagrams, once per workspace: a teammate's clone already holds
  // .erd-studio/ diagrams the user may never have seen. The most useful
  // prompt there, so it goes before the walkthrough and the AI helper
  // prompts. Not when a canvas is already open.
  // Writes nothing to the workspace.
  if (!context.workspaceState.get<boolean>(DIAGRAMS_NUDGE_SHOWN_KEY) && !hasOpenSubjectAreaCanvas()) {
    const domains = existingDiagrams;
    const latest = mostRecentlyModified(domains);
    if (latest) activationPrompts.set('diagramsNudge', async () => {
      await context.workspaceState.update(DIAGRAMS_NUDGE_SHOWN_KEY, true);
      const open = `Open ${latest.domain}`;
      const openLatest = (): void => {
        telemetry.feature('diagramsNudgeOpened');
        void vscode.commands.executeCommand('erdStudio.openDomain', latest.filePath);
      };
      // Show Me Around (the onboarding guide's canvas part): a project with diagrams shows
      // no draft, so the guide would not start by itself here. It opens the same diagram.
      const showMeAround = (): void => {
        telemetry.feature('diagramsNudgeShowMeAround');
        // The major update notice would offer this same button: it has done its job.
        spendMajorUpdateNotice();
        showMeAroundOnDiagram(latest.filePath).then(undefined, (err: unknown) => log.warn('[ERD Studio] Could not show the guide on the diagram:', err));
      };
      // A project from before 2.0: the one next step is Convert (the start screen's
      // own suggestion), with its diagram second. This prompt holds the window's one
      // prompt, so the canvas's Convert offer would not come until the next window.
      const offerConvert = convertOfferApplies({
        ...convertOfferState(),
        candidates: () => countDbmlConversionCandidates(workspaceRoot, semanticDir),
        goesNowhere: () => dbmlConversionGoesNowhere(context.workspaceState, workspaceRoot, semanticDir),
      });
      if (offerConvert) {
        telemetry.feature('diagramsNudgeShown');
        telemetry.feature('convertToDbmlOffered');
        // Three buttons and no Not now (closing it is not now): Convert first, then the
        // diagram, then the same diagram with the guide.
        void vscode.window.showInformationMessage(convertNoticeMessage(domains.length), CONVERT_NOTICE_BUTTON, open, SHOW_ME_AROUND_LABEL).then((choice) => {
          if (choice === CONVERT_NOTICE_BUTTON) void vscode.commands.executeCommand('erdStudio.convertProjectToDbml');
          else if (choice === open) openLatest();
          else if (choice === SHOW_ME_AROUND_LABEL) showMeAround();
          else telemetry.feature('convertToDbmlNotNow');
        });
        return;
      }
      // A diagram was opened while activation ran: there is nothing left to point out.
      if (hasOpenSubjectAreaCanvas()) return;
      telemetry.feature('diagramsNudgeShown');
      // A diagram opened another way (the sidebar, the Explorer) answers the notice, which
      // would otherwise sit over that diagram. An extension cannot close its own notification,
      // so VS Code is asked to put its pop-ups away: they stay in the notification bell.
      const answered = vscode.window.tabGroups.onDidChangeTabs(() => {
        if (!hasOpenSubjectAreaCanvas()) return;
        answered.dispose();
        void vscode.commands.executeCommand('notifications.hideToasts').then(undefined, () => undefined);
      });
      context.subscriptions.push(answered);
      void vscode.window.showInformationMessage(
        `This project has ${domains.length} ERD Studio diagram${domains.length === 1 ? '' : 's'}.`,
        open,
        SHOW_ME_AROUND_LABEL,
        'Not now',
      ).then((choice) => {
        answered.dispose();
        if (choice === open) openLatest();
        else if (choice === SHOW_ME_AROUND_LABEL) showMeAround();
      });
    });
  }


  // A draft's Open Folder… (the no-folder example's primary, the guide's "Open your
  // folder") reloaded this window into this folder: the folder's draft shows now, in
  // place of the start suggestion (the user already asked to see what is here), with
  // the guide carrying on when it was running. With diagrams here, the guide (if any)
  // carries on on the newest one. The mark is taken once, and only while fresh.
  const afterOpenFolder = draftAfterOpenFolderDue(context.globalState.get<unknown>(DRAFT_AFTER_OPEN_FOLDER_KEY), Date.now());
  if (context.globalState.get<unknown>(DRAFT_AFTER_OPEN_FOLDER_KEY) !== undefined) void context.globalState.update(DRAFT_AFTER_OPEN_FOLDER_KEY, undefined);
  const afterOpenFolderShows = afterOpenFolder && existingDiagrams.length > 0
    ? draftAfterOpenFolderShows({ hasDiagrams: true, guide: afterOpenFolder.guide, intent: undefined })
    : undefined;
  if (afterOpenFolder && existingDiagrams.length === 0) {
    // It holds the window: the start suggestion and the other activation prompts wait.
    if (!sessionPrompts.claim('draft')) sessionPrompts.reserve('draft');
    if (afterOpenFolder.guide) onboardingGuide.resumeDraft();
    log.info(`Session prompt: draft (the folder opened from a draft's Open Folder…${afterOpenFolder.guide ? ', the guide carries on' : ''})`);
    void (async () => {
      const intent = await startIntent.refresh();
      const shows = draftAfterOpenFolderShows({ hasDiagrams: false, guide: afterOpenFolder.guide, intent });
      await saveStartSuggestionState({ ...startSuggestionState(), draftShown: true });
      telemetry.feature('draftAfterOpenFolder');
      if (shows === 'find' && intent) await runFindDraft(intent, 'sidebar');
      else await runExampleDraft('sidebar', true);
    })().catch((err: unknown) => {
      telemetry.error('draftBuildFailed');
      log.warn('[ERD Studio] The draft after Open Folder failed:', err);
    });
  } else if (afterOpenFolderShows === 'diagram') {
    const newest = mostRecentlyModified(existingDiagrams);
    if (newest) {
      log.info('The folder opened from the guide\'s Open your folder has diagrams: the guide carries on on the newest');
      void vscode.commands.executeCommand('erdStudio.openDomain', newest.filePath);
    }
  }

  // The start suggestion: a folder with no diagram, where it is still due.
  // (Not after a draft's Open Folder…: that folder's draft shows instead, above.)
  // It decides only after the start screen's bounded look (deferred, never on
  // activation's path): a concrete start shows the notification; nothing
  // concrete hands the window to the next prompt (the walkthrough on a first
  // run). On a first run with a concrete start it takes the walkthrough's
  // place, and the walkthrough stays owed.
  if (!afterOpenFolder && existingDiagrams.length === 0 && !hasOpenSubjectAreaCanvas()) {
    const settingOn = startSuggestionsSettingOn();
    if (startSuggestionDue({ settingOn, state: startSuggestionState(), machine: startSuggestionMachine(), hasDiagrams: false })) {
      const walkthroughOwed = (): boolean => activationPrompts.has('walkthrough');
      activationPrompts.set('startSuggestion', () => {
        setTimeout(() => {
          void runStartSuggestion({
            intent: () => startIntent.refresh(),
            sqlTables: () => startIntent.sqlTableCount(),
            dbtAbove: () => dbtProjectAboveOpenFolders(workspaceRoot, (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)),
            hasDiagrams: () => subjectAreaService.listSubjectAreas(workspaceRoot, semanticDir).length > 0,
            settingOn: startSuggestionsSettingOn,
            // No second Convert prompt: the Convert offer's own checks decide.
            convertApplies: () => convertOfferApplies({
              ...convertOfferState(),
              candidates: () => countDbmlConversionCandidates(workspaceRoot, semanticDir),
              goesNowhere: () => dbmlConversionGoesNowhere(context.workspaceState, workspaceRoot, semanticDir),
            }),
            state: startSuggestionState,
            saveState: saveStartSuggestionState,
            machine: startSuggestionMachine,
            saveMachine: saveStartSuggestionMachine,
            show: (message, ...buttons) => vscode.window.showInformationMessage(message, ...buttons),
            info: (message, ...buttons) => vscode.window.showInformationMessage(message, ...buttons),
            executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
            // The glass sidebar's Diagrams section while it is on, else the native view.
            showDiagramsView: () => glassSidebar.focusView('diagrams'),
            recordSuggested: recordStartSuggested,
            feature: (key) => telemetry.feature(key),
            setOffContext: (off) => { void vscode.commands.executeCommand('setContext', START_SUGGESTIONS_OFF_CONTEXT_KEY, off); },
          }).then(async (run) => {
            if (run.shown) {
              log.info('Activation prompt: startSuggestion shown');
              if (walkthroughOwed()) telemetry.featureOnce('walkthroughWaited');
              return;
            }
            sessionPrompts.release('startSuggestion');
            await handOverActivationPrompt('startSuggestion');
          }).catch((err: unknown) => {
            telemetry.error('activationPromptFailed');
            log.warn('[ERD Studio] The start suggestion failed:', err);
          })
            .finally(() => settleActivationPrompts());
        }, 0);
      });
    } else if (!settingOn) {
      telemetry.featureOnce('startSuggestionsOff');
    }
  }

  // AI coding harness — prompt to update stale files; offer install once per
  // workspace when none are present. Never overwrite anything silently:
  // harness files (AGENTS.md in particular) can hold user content.
  {
    const harnessService = new HarnessService(semanticDir);
    const existing = harnessService.detectExisting(workspaceRoot);
    const installedCount = [...existing.values()].filter(Boolean).length;
    const staleTargets = harnessService.detectStale(workspaceRoot);
    // Usage telemetry: a managed (version-marked) harness file is present.
    // Only the primary files detectExisting already found are read; a
    // hand-written file with no marker does not count.
    try {
      const managed = HARNESS_TARGETS.filter(target => existing.get(target.id) &&
        extractHarnessVersion(fs.readFileSync(path.join(workspaceRoot, target.relativePath), 'utf-8')) !== null);
      if (managed.length > 0) { telemetry.featureOnce('harnessPresent'); }
      telemetry.harnesses(managed.map(target => target.id));
    } catch { /* telemetry must never break activation */ }

    if (staleTargets.length > 0) {
      activationPrompts.set('harnessUpdate', () => {
        const pickerName = (t: HarnessTarget) => t.label.replace(/\$\([^)]+\)\s*/g, '');
        const names = staleTargets.map(pickerName).join(', ');
        void vscode.window.showWarningMessage(
          `ERD Studio: ${staleTargets.length} AI helper file(s) come from an older ERD Studio (${names}). Update to v${HARNESS_VERSION}?`,
          'Update All',
          'Choose…',
          'Dismiss',
        ).then(choice => {
          if (choice === 'Update All') {
            runHarnessInstalls(
              staleTargets,
              target => harnessService.install(workspaceRoot, target, true),
              { workspaceRoot, verb: 'update', title: UPDATE_HELPERS_TITLE },
              // Named from what was installed: after a Try Again, only the targets that failed the first time.
              results => void vscode.window.showInformationMessage(
                `ERD Studio: Updated ${results.length} AI helper file(s) to v${HARNESS_VERSION} (${results.map(r => pickerName(r.target)).join(', ')}).`,
              ),
            );
          } else if (choice === 'Choose…') {
            // QuickPick pre-selects the outdated targets
            void vscode.commands.executeCommand('erdStudio.installCodingHarness');
          }
        });
      });
    } else if (
      // Offered where there are diagrams to describe ("read and write these
      // diagrams"), never in a folder that has none yet: there the start
      // (the draft, the sidebar) is the one thing on offer.
      !quietActivation &&
      existingDiagrams.length > 0 &&
      installedCount === 0 &&
      !context.workspaceState.get<boolean>(HARNESS_INSTALL_PROMPTED_KEY)
    ) {
      activationPrompts.set('harnessInstall', () => {
        // No AI helper files: offer Set Up My AI Helper once per workspace, as
        // a notification rather than a picker that takes over the window. Install
        // AI Helper Files… stays in the palette for choosing them one by one.
        void context.workspaceState.update(HARNESS_INSTALL_PROMPTED_KEY, true);
        const SET_UP = 'Set Up My AI Helper';
        void Promise.resolve(vscode.window.showInformationMessage(
          'Let your AI assistant read and write these diagrams? ERD Studio can add a guide for it to this project.',
          SET_UP,
          'Not now',
        )).then((choice) => {
          if (choice === SET_UP) { void vscode.commands.executeCommand('erdStudio.setupAiHelper'); }
        });
      });
    }
  }

  // First-run check
  const fullSemanticDir = path.join(workspaceRoot, semanticDir);
  if (fs.existsSync(fullSemanticDir) && !layerService.configFileExists()) {
    const detected = layerService.detectLayersFromFilesystem();
    if (detected.length > 0) activationPrompts.set('saveLayers', () => {
      const layerNames = detected.map(l => l.label).join(', ');
      void vscode.window.showInformationMessage(
        `Detected layers: ${layerNames}. Would you like to save layer configuration for customization?`,
        'Save Config', 'Later',
      ).then(async (choice) => {
        if (choice === 'Save Config') {
          try {
            await layerService.saveConfig(detected);
          } catch (err) {
            showCommandFailure(layersFailure('Save Config', err, {
              workspaceRoot, layersPath: layerService.getConfigPath(), doing: 'while saving layers.json', outcome: 'layers.json was not changed.',
            }), err);
            return;
          }
          layerService.invalidateCache();
          refreshContextKeys();
          treeProvider.refresh();
          decorationProvider.refresh();
          void vscode.window.showInformationMessage(`Layer configuration saved to ${semanticDir}/layers.json`);
        }
      });
    });
  }

  // One prompt per window session: the most useful one offered above (the
  // existing diagrams, else the walkthrough, …), unless a canvas already
  // made its own offer. The others keep their flags and ask in a later window.
  // The start suggestion holds the window while it looks, and hands it to the
  // next prompt offered here when it has nothing concrete to offer.
  {
    // A first run left for the draft: only a start (the start suggestion, or a
    // clone's diagrams) may have the window; the rest wait for a later one.
    const leftForDraft = [...activationPrompts.keys()].filter((kind) =>
      !firstRunLeftForDraft || kind === 'startSuggestion' || kind === 'diagramsNudge');
    if (firstRunLeftForDraft && leftForDraft.length < activationPrompts.size) {
      log.info(`Activation prompts wait for the next window (a first run: the draft has this one): ${[...activationPrompts.keys()].filter((k) => !leftForDraft.includes(k)).join(', ')}`);
    }
    // The onboarding guide's canvas part is owed (its draft part ran): nothing that
    // would pop over that canvas shows in this window; each keeps its own flag.
    const guideStatus = context.globalState.get<unknown>(GUIDE_STATE_KEY);
    const offered = leftForDraft.filter((kind) => !guideDefersPrompt(kind, isGuideStatus(guideStatus) ? guideStatus : undefined));
    if (offered.length < leftForDraft.length) {
      log.info(`Activation prompts wait for the next window (the onboarding guide's canvas part is owed): ${leftForDraft.filter((k) => !offered.includes(k)).join(', ')}`);
    }
    const showFrom = async (candidates: readonly SessionPromptKind[]): Promise<void> => {
      const picked = pickActivationPrompt(candidates);
      const claimed = picked !== undefined && sessionPrompts.claim(picked);
      // The walkthrough was owed and offered, but another prompt has this window
      // (the start suggestion counts it once it has really shown).
      if (candidates.includes('walkthrough') && !(claimed && (picked === 'walkthrough' || picked === 'startSuggestion'))) {
        telemetry.featureOnce('walkthroughWaited');
      }
      if (picked && claimed) {
        const waiting = candidates.filter((kind) => kind !== picked);
        log.info(`Activation prompt: ${picked}${waiting.length > 0 ? ` (next window: ${waiting.join(', ')})` : ''}`);
        await activationPrompts.get(picked)?.();
      } else if (candidates.length > 0) {
        log.info(`Activation prompts wait for the next window (${sessionPrompts.claimed ?? 'one'} already shown): ${candidates.join(', ')}`);
      }
    };
    handOverActivationPrompt = (from) => showFrom(offered.filter((kind) => kind !== from));
    await showFrom(offered);
    // The start suggestion, when it holds the window, settles once its look has decided.
    if (sessionPrompts.claimed !== 'startSuggestion') settleActivationPrompts();
  }

  // Keep ~/.erd-studio-cli in step with this extension — only if the user
  // installed it (Set Up My AI Helper). The second documented exception to
  // "no unprompted writes": it writes outside the workspace, only after that
  // opt-in, and never throws or toasts.
  void cliLauncher.refreshIfInstalled(launcherOptions).then((refresh) => {
    if (refresh.outcome === 'failed') telemetry.error('launcherRefreshFailed');
  }, () => { telemetry.error('launcherRefreshFailed'); });

  // ---------------------------------------------------------------------------
  // Legacy command aliases
  // ---------------------------------------------------------------------------
  // The extension was originally published with dbtSemantic.* command IDs.
  // Keep them callable (registered in code only, so they stay out of the
  // command palette) so existing user keybindings keep working after the
  // erdStudio.* rename.
  const LEGACY_ALIASED_COMMANDS = [
    'createDomain',
    'setupSemanticDirectory',
    'openDomain',
    'deleteDomain',
    'refreshManifest',
    'renameDomain',
    'addLayer',
    'editLayer',
    'removeLayer',
    'initializeLayerConfig',
    'installCodingHarness',
    'syncDomainTags',
    'stripLegacyDomainTags',
    'migrateToV5',
    'deleteLogicalModel',
    'revealLogicalModel',
  ];
  for (const name of LEGACY_ALIASED_COMMANDS) {
    context.subscriptions.push(
      registerCommand(`dbtSemantic.${name}`, (...args: unknown[]) =>
        vscode.commands.executeCommand(`erdStudio.${name}`, ...args),
      ),
    );
  }
  // The whole of activation, to its last statement (the summary above is part way).
  // Before the last line (tests and readers take `Activated in` as activation's end): how quick the disk answered.
  log.info(`Disk: ${diskSpeedLine()}`);
  log.info(`Activated in ${elapsedMs(activationStart)} ms`);
}

export function deactivate(): void {
  // The onboarding trail's last entry: best effort, as VS Code may not wait for the write.
  telemetry.marker('windowClosed');
}
