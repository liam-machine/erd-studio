/**
 * The 2.0 runtime failure keys (telemetry plan items B4, B10, B12, B16, B18
 * and B19): fixed tables from what failed to the key that counts it, so a
 * call site records with one line and a name, path or message can never be
 * one of the keys. Pure and vscode-free; the call sites hand the keys to the
 * `telemetry` facade.
 *
 * Every key here is written out as a literal, so `tsc` rejects a key that is
 * not in the allowlists (`telemetryPayload.ts`) and a search finds its use.
 */

import { writeFailureKey } from './importTelemetry';
import { ERROR_CODES, type TelemetryErrorCode, type TelemetryFeature } from './telemetryPayload';
import type { WebviewMessageType } from '../types/messages';
import type { AssistantHookSkipReason, SkippedAssistantHook } from '../types/harness';
import type { GettingStartedToHostType } from '../types/gettingStarted';
import type { EditStage, EditStorage } from './editFailureStage';

const ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(ERROR_CODES);

/** Whether `key` is an error code (else it is a feature). */
export function isTelemetryErrorCode(key: TelemetryErrorCode | TelemetryFeature): key is TelemetryErrorCode {
  return ERROR_CODE_SET.has(key);
}

// ---------------------------------------------------------------------------
// B4: activation
// ---------------------------------------------------------------------------

/** The stretch of `activate()` that was running (checkpoints in `extension.ts`). */
export type ActivationPhase = 'Discovery' | 'Services' | 'Views' | 'Watchers' | 'Commands' | 'Prompts';

export const ACTIVATION_FAILED: Record<ActivationPhase, TelemetryErrorCode> = {
  Discovery: 'activationFailedDiscovery',
  Services: 'activationFailedServices',
  Views: 'activationFailedViews',
  Watchers: 'activationFailedWatchers',
  Commands: 'activationFailedCommands',
  Prompts: 'activationFailedPrompts',
};

/** `activationFailed` and its phase, for an `activate()` that threw. */
export function activationFailureCodes(phase: ActivationPhase): TelemetryErrorCode[] {
  return ['activationFailed', ACTIVATION_FAILED[phase]];
}

/** Project read later than this into activation counts `activationOver10s`. */
export const SLOW_ACTIVATION_MS = 10_000;

/**
 * The stretches of activation before the project is read (the
 * `activationOver10s` measurement), in milliseconds: `dbtSearch`, the wait
 * on the host's dbt_project.yml search once the look had answered (bounded
 * by `ACTIVATION_DBT_SEARCH_MS`, so a long one means the shared extension
 * host thread was busy, not that the search was slow; none where git's index
 * answered); `walk`, the wait on the shared look that finds the dbt projects
 * below the open folders (`folderLook.ts`: git's index and one asynchronous
 * walk; up to 2.0.9 a synchronous walk); `discovery`, the rest of the Discovery phase (the globalState
 * writes before the search and, after an update, the save-and-reload
 * prompt, which waits for the user); `services`, from the Services phase to
 * the project read. The later phases (Watchers, Views, Commands, Prompts)
 * start after the measurement, so they have no key.
 */
export interface ActivationSpans {
  dbtSearch: number;
  walk: number;
  discovery: number;
  services: number;
}

/** Each stretch's key, in tie order (the first listed wins a tie). */
export const ACTIVATION_SLOW: Record<keyof ActivationSpans, TelemetryFeature> = {
  dbtSearch: 'activationSlowDbtSearch',
  walk: 'activationSlowWalk',
  discovery: 'activationSlowDiscovery',
  services: 'activationSlowServices',
};

/**
 * Which stretch held the longest share of an activation that read its project
 * after more than {@link SLOW_ACTIVATION_MS} (`totalMs`); undefined for a
 * quicker one.
 */
export function slowActivationFeature(spans: ActivationSpans, totalMs: number): TelemetryFeature | undefined {
  if (!(totalMs > SLOW_ACTIVATION_MS)) return undefined;
  let longest: keyof ActivationSpans = 'dbtSearch';
  for (const span of Object.keys(ACTIVATION_SLOW) as (keyof ActivationSpans)[]) {
    if (spans[span] > spans[longest]) longest = span;
  }
  return ACTIVATION_SLOW[longest];
}

/**
 * How far the start screen's walk had got when its first look ran late
 * (#347), as a fixed range. The count includes what activation's dbt
 * project search had already listed: `Over2000` says the folder is large;
 * `Under200` says a small folder's listings were slow (a slow disk, or a
 * busy extension host). Never a count.
 */
export function startLookFoldersFeature(folders: number): TelemetryFeature {
  if (folders < 200) return 'startLookFoldersUnder200';
  return folders <= 2000 ? 'startLookFolders200to2000' : 'startLookFoldersOver2000';
}

/**
 * Why a search that ended in `error` failed (#304): `findFiles` rejected,
 * the code that sorts what it returned threw, or `findFiles` threw before
 * returning a promise.
 */
export type DbtSearchFailure = 'rejected' | 'sort' | 'threw';

/**
 * What `findHostDbtProjects` returns, by how the host's own search for
 * dbt_project.yml ended: paths only when it answered (`ok`), a reason only
 * when it failed (`error`).
 */
export type DbtSearchResult =
  | { paths: string[]; outcome: 'ok' }
  | { paths?: undefined; outcome: 'timeout' }
  | { paths?: undefined; outcome: 'error'; reason: DbtSearchFailure };

export const DBT_SEARCH_FAILED: Record<DbtSearchFailure, TelemetryErrorCode> = {
  rejected: 'dbtSearchFailedRejected',
  sort: 'dbtSearchFailedSort',
  threw: 'dbtSearchFailedThrew',
};

/** `dbtSearchFailed` (the total) and why, for a search that ended in `error`. */
export function dbtSearchFailureCodes(reason: DbtSearchFailure): TelemetryErrorCode[] {
  return ['dbtSearchFailed', DBT_SEARCH_FAILED[reason]];
}

/**
 * What an `erdStudio.projectPath` that is not a folder was like (#370),
 * counted beside `projectPathInvalid` (the total, which the caller records
 * first): the scope that held it (a folder's own settings count as the
 * workspace's; none when that could not be told) and the path's form. Only
 * the two facts, never the path. A Windows path read on macOS or Linux is
 * not absolute there, so it counts as relative.
 */
export function projectPathInvalidDetailCodes(
  scope: 'user' | 'workspace' | 'folder' | undefined,
  absolute: boolean,
): TelemetryErrorCode[] {
  const codes: TelemetryErrorCode[] = [];
  if (scope === 'user') codes.push('projectPathInvalidUser');
  else if (scope !== undefined) codes.push('projectPathInvalidWorkspace');
  codes.push(absolute ? 'projectPathInvalidAbsolute' : 'projectPathInvalidRelative');
  return codes;
}

// ---------------------------------------------------------------------------
// B10 and B16: a write the environment refused
// ---------------------------------------------------------------------------

/**
 * The write class of a failure the user can fix (permissions, a full disk),
 * as a feature; undefined for anything else. Reads only the error's code (or
 * an errno in its message), never a path.
 */
export function writeFailureFeature(err: unknown): TelemetryFeature | undefined {
  // One mapping for every write class: importTelemetry's writeFailureKey.
  const key = writeFailureKey(err);
  return 'feature' in key ? key.feature : undefined;
}

// ---------------------------------------------------------------------------
// B12: canvas handlers, watchers
// ---------------------------------------------------------------------------

/** What a canvas message does, for its handler-failure code. */
export type HandlerGroup =
  | 'model' | 'column' | 'key' | 'details' | 'layout' | 'annotation' | 'undo'
  | 'stage' | 'compare' | 'refresh' | 'relationship' | 'other';

/**
 * Every webview → host message type and its group. A full `Record`: a new
 * message type does not compile until it is placed (use `other` when no
 * group fits). Relationship handlers keep their own `relHandlerFailed`.
 */
export const HANDLER_GROUP: Record<WebviewMessageType, HandlerGroup> = {
  ready: 'refresh',
  guide: 'other',
  requestExistingTables: 'other',
  requestNewRelationshipFiles: 'other',
  dismissManifestHint: 'compare',
  addModel: 'model',
  addColumn: 'column',
  removeColumn: 'column',
  updateColumn: 'column',
  addRelationship: 'relationship',
  renameModel: 'model',
  removeModel: 'model',
  removeModels: 'model',
  removeItems: 'model',
  undoRemoval: 'undo',
  deleteRemovedFiles: 'model',
  removeRelationship: 'relationship',
  removeRelationships: 'relationship',
  updateRelationship: 'relationship',
  editRelationship: 'relationship',
  addExistingModel: 'model',
  addExistingModels: 'model',
  addModelsFromDbt: 'model',
  dropTables: 'model',
  updatePositions: 'layout',
  refreshManifest: 'refresh',
  undo: 'undo',
  redo: 'undo',
  toggleColumnKey: 'key',
  removeColumns: 'column',
  updateColumns: 'column',
  updateModelRationale: 'details',
  updateModelDescription: 'details',
  updateModelGrain: 'details',
  updateModelAlias: 'details',
  updateMeta: 'details',
  updateModelRole: 'details',
  switchStage: 'stage',
  toggleDiscrepancy: 'compare',
  reorderColumns: 'column',
  viewFile: 'other',
  requestFeedbackContext: 'other',
  analyzeFeedback: 'other',
  setFeedbackProvider: 'other',
  setLineStyle: 'other',
  setTableSubtitle: 'other',
  convertProjectToDbml: 'other',
  submitFeedback: 'other',
  copyFeedbackReport: 'other',
  openFeedbackLink: 'other',
  requestReload: 'other',
  closeEditor: 'other',
  importEmbeddedTables: 'model',
  openAnotherDomain: 'other',
  newDiagram: 'other',
  addDiagramLayer: 'other',
  openGettingStarted: 'other',
  showLogs: 'other',
  dropShown: 'other',
  canvasPainted: 'other',
  exportDiagram: 'other',
  applyCompareChanges: 'compare',
  requestDbtChanges: 'compare',
  runDbtCompile: 'other',
  runDbtParse: 'other',
  addAnnotation: 'annotation',
  updateAnnotation: 'annotation',
  removeAnnotation: 'annotation',
  removeAnnotations: 'annotation',
  openModelFile: 'other',
  openFieldsFile: 'other',
  goToTable: 'other',
  showTableOnOtherDiagrams: 'other',
  moveTable: 'model',
  copyTablePath: 'other',
  revealTableInLibrary: 'other',
  copyDbtCommand: 'other',
  layoutFinished: 'layout',
  webviewError: 'other',
  crashFallback: 'other',
  openNotedFile: 'other',
  addRelationshipsImports: 'relationship',
  reloadFromDisk: 'refresh',
  canvasFrame: 'other',
};

/** The stage key counted beside `handlerFailed` (#319): which step of the edit pipeline threw. */
const HANDLER_FAILED_AT: Record<EditStage, TelemetryErrorCode> = {
  read: 'handlerFailedAtRead',
  mutate: 'handlerFailedAtMutate',
  layoutWrite: 'handlerFailedAtLayoutWrite',
  storageWrite: 'handlerFailedAtStorageWrite',
  jsonWrite: 'handlerFailedAtJsonWrite',
  save: 'handlerFailedAtSave',
  other: 'handlerFailedAtOther',
};

const HANDLER_FAILED: Record<Exclude<HandlerGroup, 'relationship'>, TelemetryErrorCode> = {
  model: 'handlerFailedModel',
  column: 'handlerFailedColumn',
  key: 'handlerFailedKey',
  details: 'handlerFailedDetails',
  layout: 'handlerFailedLayout',
  annotation: 'handlerFailedAnnotation',
  undo: 'handlerFailedUndo',
  stage: 'handlerFailedStage',
  compare: 'handlerFailedCompare',
  refresh: 'handlerFailedRefresh',
  other: 'handlerFailedOther',
};

/**
 * #417: the model group's handler, named beside `handlerFailedModel` (never
 * summed with it). Several message types share one code: a single and a
 * multiple Remove, Add Existing Tables one or several, and the two that move
 * tables between files (Move Table, importing a diagram's own tables).
 */
export const HANDLER_FAILED_MODEL: Partial<Record<WebviewMessageType, TelemetryErrorCode>> = {
  addModel: 'handlerFailedModelAdd',
  renameModel: 'handlerFailedModelRename',
  removeModel: 'handlerFailedModelRemove',
  removeItems: 'handlerFailedModelRemove',
  deleteRemovedFiles: 'handlerFailedModelRemove',
  removeModels: 'handlerFailedModelRemove',
  dropTables: 'handlerFailedModelDrop',
  addExistingModel: 'handlerFailedModelAddExisting',
  addExistingModels: 'handlerFailedModelAddExisting',
  addModelsFromDbt: 'handlerFailedModelFromDbt',
  moveTable: 'handlerFailedModelMove',
  importEmbeddedTables: 'handlerFailedModelMove',
};

/** A message type's group; `other` for a type this host does not know. */
export function handlerGroupOf(type: string): HandlerGroup {
  return Object.prototype.hasOwnProperty.call(HANDLER_GROUP, type) ? HANDLER_GROUP[type as WebviewMessageType] : 'other';
}

/**
 * What one canvas handler failure counts:
 * - a DBML writer overlap (`DbmlEditRefused` with reason `overlap`) is ours,
 *   whatever the user was told: `dbmlWriteOverlap`, then counted as a failure;
 * - the sample-rows safety net (`DbmlEditRefused` with reason `sampleRows`,
 *   #409) is ours too: the host passes it as not explained, so it is counted
 *   as a failure under the usual codes (no code of its own);
 * - another refusal the user was told about in plain words: `editRefused`
 *   (nothing for a relationship handler, which counts only its failures);
 * - the diagram file itself is broken, missing or locked (`userFile`, a file
 *   the user or an assistant wrote, met on a stage switch or a comparison):
 *   `handlerFileProblem`, never a failure of ours;
 * - a write the environment refused before the edit was applied
 *   (`write`: a folder ERD Studio may not write, a read-only file or mount,
 *   a full disk; #417): its `writeFailed*` feature only, never a failure of
 *   ours, for every group (the toast already says so in plain words);
 * - anything else: `handlerFailed` and the group's code, or for a
 *   relationship handler only the existing `relHandlerFailed`. A model
 *   handler's failure also names the handler when `type` is one
 *   ({@link HANDLER_FAILED_MODEL}, #417).
 *
 * `stage` and `storage` are the edit's tag (`editFailureTag`), absent for a
 * throw outside the edit pipeline. Each `handlerFailed` has exactly one
 * `handlerFailedAt*` beside it (`…AtOther` when untagged, or for a throw
 * after the save), and `handlerFailedDbml` / `handlerFailedJson` when the
 * pipeline had read the diagram. A relationship failure (`relHandlerFailed`)
 * and a failure that is not ours get neither.
 */
export function handlerFailureKeys(
  group: HandlerGroup,
  failure: {
    explained: boolean;
    overlap: boolean;
    userFile?: boolean;
    stage?: EditStage;
    storage?: EditStorage;
    /** #417: the write class, when the environment refused a write before the edit was applied. */
    write?: 'writeFailedPermission' | 'writeFailedDiskFull';
    /** #417: the message type, to name a model handler. */
    type?: string;
  },
): { errors: TelemetryErrorCode[]; features: TelemetryFeature[] } {
  const errors: TelemetryErrorCode[] = failure.overlap ? ['dbmlWriteOverlap'] : [];
  if (failure.userFile === true && !failure.overlap) return { errors, features: ['handlerFileProblem'] };
  if (failure.explained && !failure.overlap) {
    return { errors, features: group === 'relationship' ? [] : ['editRefused'] };
  }
  if (failure.write !== undefined && !failure.overlap) return { errors, features: [failure.write] };
  if (group === 'relationship') errors.push('relHandlerFailed');
  else {
    errors.push('handlerFailed', HANDLER_FAILED[group]);
    const named = group === 'model' && failure.type !== undefined && Object.prototype.hasOwnProperty.call(HANDLER_FAILED_MODEL, failure.type)
      ? HANDLER_FAILED_MODEL[failure.type as WebviewMessageType]
      : undefined;
    if (named) errors.push(named);
    errors.push(HANDLER_FAILED_AT[failure.stage ?? 'other']);
    if (failure.storage !== undefined) errors.push(failure.storage === 'dbml' ? 'handlerFailedDbml' : 'handlerFailedJson');
  }
  return { errors, features: [] };
}

/** Which watcher refresh failed. */
export type RefreshKind = 'Manifest' | 'Catalog' | 'Table' | 'Diagram' | 'Layers' | 'DbtYml';

export const REFRESH_FAILED: Record<RefreshKind, TelemetryErrorCode> = {
  Manifest: 'refreshFailedManifest',
  Catalog: 'refreshFailedCatalog',
  Table: 'refreshFailedTable',
  Diagram: 'refreshFailedDiagram',
  Layers: 'refreshFailedLayers',
  DbtYml: 'refreshFailedDbtYml',
};

// ---------------------------------------------------------------------------
// B16: AI helper files
// ---------------------------------------------------------------------------

export type HarnessTargetId = 'claude' | 'agents' | 'copilot' | 'gemini' | 'codex';

export const HARNESS_INSTALL_FAILED: Record<HarnessTargetId, TelemetryErrorCode> = {
  claude: 'harnessInstallFailedClaude',
  agents: 'harnessInstallFailedAgents',
  copilot: 'harnessInstallFailedCopilot',
  gemini: 'harnessInstallFailedGemini',
  codex: 'harnessInstallFailedCodex',
};

/**
 * One failed helper install: `harnessInstallFailed`, its target and, when
 * the failure carried an errno the user can fix, the write class.
 */
export function harnessFailureKeys(
  target: HarnessTargetId | undefined,
  errno: string | undefined,
): { errors: TelemetryErrorCode[]; features: TelemetryFeature[] } {
  const errors: TelemetryErrorCode[] = ['harnessInstallFailed'];
  if (target) errors.push(HARNESS_INSTALL_FAILED[target]);
  const writeClass = errno ? writeFailureFeature({ code: errno }) : undefined;
  return { errors, features: writeClass ? [writeClass] : [] };
}

export const HOOK_SKIPPED_REASON: Record<AssistantHookSkipReason, TelemetryFeature> = {
  jsonc: 'hookSkippedJsonc',
  'not-json': 'hookSkippedNotJson',
  shape: 'hookSkippedShape',
  'own-script': 'hookSkippedOwnScript',
  'newer-script': 'hookSkippedNewerScript',
};

export const HOOK_SKIPPED_TARGET: Record<SkippedAssistantHook['id'], TelemetryFeature> = {
  copilot: 'hookSkippedCopilot',
  codex: 'hookSkippedCodex',
  gemini: 'hookSkippedGemini',
};

/** The presence flags for the assistant hooks left out on purpose (each once, in order). */
export function hookSkippedFeatures(skipped: readonly SkippedAssistantHook[] | undefined): TelemetryFeature[] {
  const out: TelemetryFeature[] = [];
  for (const s of skipped ?? []) {
    for (const f of [HOOK_SKIPPED_REASON[s.reason], HOOK_SKIPPED_TARGET[s.id]]) {
      if (f && !out.includes(f)) out.push(f);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// B18: the Welcome panel
// ---------------------------------------------------------------------------

/** The Welcome panel's failure code for the message whose handler threw. */
export function welcomeFailureCode(type: GettingStartedToHostType | string | undefined): TelemetryErrorCode {
  switch (type) {
    case 'start': return 'welcomeFailedStart';
    case 'setupAiHelper': return 'welcomeFailedSetup';
    case 'openClaude':
    case 'openCopilotChat': return 'welcomeFailedOpenAssistant';
    case 'trySample': return 'welcomeFailedSample';
    case 'ready':
    case 'refreshStatus': return 'welcomeFailedStatus';
    default: return 'welcomeFailedOther';
  }
}

// ---------------------------------------------------------------------------
// B19: every logged error, by area
// ---------------------------------------------------------------------------

export type LoggedErrorArea = 'Canvas' | 'Import' | 'Draft' | 'Sidebar' | 'Harness' | 'Dbt' | 'Other';

const LOGGED_ERROR_CODES: Record<LoggedErrorArea, TelemetryErrorCode> = {
  Canvas: 'loggedErrorCanvas',
  Import: 'loggedErrorImport',
  Draft: 'loggedErrorDraft',
  Sidebar: 'loggedErrorSidebar',
  Harness: 'loggedErrorHarness',
  Dbt: 'loggedErrorDbt',
  Other: 'loggedErrorOther',
};

/**
 * The area of each source an error line can start with: a `createLogger`
 * scope, or the `[Tag]` an unscoped `log.error` line (or the feedback error
 * buffer, `hostErrorLog.record`) starts with. Every such literal in `src/`
 * is listed (`test/unit/runtimeTelemetry.test.ts`); one not listed is `Other`.
 * Only the area's fixed code is ever recorded.
 */
export const LOGGED_ERROR_AREAS: Readonly<Record<string, LoggedErrorArea>> = {
  // createLogger scopes
  Canvas: 'Canvas',
  'Drop timing': 'Canvas',
  'Convert to DBML': 'Other',
  dbml: 'Other',
  Draft: 'Draft',
  DraftPreviewPanel: 'Draft',
  Relationships: 'Sidebar',
  'Subject Areas': 'Sidebar',
  'Table Library': 'Sidebar',
  Explorer: 'Other',
  Host: 'Other',
  'Parse Pool': 'Other',
  Selectors: 'Other',
  Watcher: 'Other',
  // The dbt project's files and the Physical tab built from them; the glass side panel's state (timing lines only).
  dbt: 'Other',
  'Side Panel': 'Other',
  // Tags of unscoped log lines
  'ERD Studio': 'Other',
  SemanticEditorProvider: 'Canvas',
  saveDocument: 'Canvas',
  saveDocumentByUri: 'Canvas',
  RefreshGate: 'Canvas',
  ConvertToDbmlPanel: 'Other',
  DomainTreeProvider: 'Sidebar',
  // A Table Library drop the canvas missed (#355): the Diagrams view drop's twin.
  MissedCanvasDrop: 'Sidebar',
  // A half-applied edit that could not be put back (#355): the edit pipeline.
  ApplyFileWrites: 'Canvas',
  FileWatcherService: 'Other',
  GettingStarted: 'Other',
  LayerService: 'Other',
  LogicalModelService: 'Other',
  ManifestService: 'Dbt',
  MigrationService: 'Other',
  migrateNaming: 'Other',
  moveRelationshipsToLibrary: 'Other',
  SelectorsService: 'Dbt',
  CliLauncher: 'Harness',
  // #354: the feedback error buffer's sources (`hostErrorLog.record`), all
  // `Other` as they always counted. A template source (`submitFeedback.${choice}`,
  // `feedbackApiKey.${choice}`) is found by its part before the first '.'.
  analyzeFeedback: 'Other',
  clearFeedbackApiKey: 'Other',
  copyFeedbackReport: 'Other',
  'feedbackAnalysis.endpoint': 'Other',
  'feedbackAnalysis.endpointUrl': 'Other',
  'feedbackAnalysis.issues': 'Other',
  'feedbackAnalysis.languageModel': 'Other',
  'feedbackAnalysis.parse': 'Other',
  'feedbackAnalysis.primed': 'Other',
  'feedbackAnalysis.readApiKey': 'Other',
  'feedbackAnalysis.request': 'Other',
  'feedbackAnalysis.selectChatModels': 'Other',
  feedbackApiKey: 'Other',
  openFeedbackLink: 'Other',
  openFixedLink: 'Other',
  'ReportTrackingService.getHandle': 'Other',
  'ReportTrackingService.refresh': 'Other',
  requestFeedbackContext: 'Other',
  sendDomainData: 'Other',
  'sendFeedbackContext.getSession': 'Other',
  setFeedbackApiKey: 'Other',
  setFeedbackProvider: 'Other',
  setLineStyle: 'Other',
  setTableSubtitle: 'Other',
  submitFeedback: 'Other',
  'submitFeedback.recordPending': 'Other',
};

function isListedSource(source: string): boolean {
  return Object.prototype.hasOwnProperty.call(LOGGED_ERROR_AREAS, source);
}

/**
 * `loggedError` and the area of `source`: listed exactly, else by its part
 * before the first '.'. An empty source is plain `Other`; any other source
 * not listed is `Other` plus `loggedErrorUnlistedTag` (#354), which reads 0
 * while every literal source is listed.
 */
export function loggedErrorCodes(source: string): TelemetryErrorCode[] {
  if (isListedSource(source)) return ['loggedError', LOGGED_ERROR_CODES[LOGGED_ERROR_AREAS[source]]];
  const dot = source.indexOf('.');
  const prefix = dot > 0 ? source.slice(0, dot) : '';
  if (prefix && isListedSource(prefix)) return ['loggedError', LOGGED_ERROR_CODES[LOGGED_ERROR_AREAS[prefix]]];
  if (source === '') return ['loggedError', LOGGED_ERROR_CODES.Other];
  return ['loggedError', LOGGED_ERROR_CODES.Other, 'loggedErrorUnlistedTag'];
}
