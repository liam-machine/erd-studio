/**
 * Runtime validation for webview → extension message payloads.
 *
 * The message types in src/types/messages.ts are compile-time only. The
 * webview bundle and the extension host can drift across updates, and the
 * host writes payload values straight into domain JSON / model YAML files,
 * so every value that ends up on disk is checked here first.
 *
 * All functions are pure and return either `null` (valid) or an error string,
 * or act as type guards — no vscode imports so they are trivially testable.
 */

import type { Cardinality, ColumnDef, TableRole, Stage } from '../types/semantic';
import { isAiAssistantId } from '../types/aiAssistants';
import { COLUMN_NAME_PATTERN, TABLE_NAME_PATTERN, TABLE_NAME_RULE, findDuplicateNames } from '../types/naming';
import type { DuplicateMode, FeedbackKind } from '../types/feedback';
import { ADD_EXISTING_TABLES_LIMIT, DROP_TABLES_URI_LIMIT, DROP_TABLES_URI_MAX_LENGTH, GO_TO_TABLE_QUERY_MAX, type LayoutFinishedPayload } from '../types/messages';
import { SCHEMA_FOLDER_RULE, isSchemaFolderName } from '../types/schemaFolder';
import { parseGuideAction } from '../types/onboardingGuide';
import { isCanvasLineStyle } from '../types/lineStyle';
import { DBT_COMMAND_TABLES_LIMIT, isDbtCommandVerb } from '../types/dbtCommand';
import { isTableSubtitle } from '@erd-studio/core';
import {
  CRASH_DETAIL_MAX,
  isCrashFallbackAction,
  isLayoutFallbackRung,
  readLayoutFailureDetail,
  isWebviewErrorArea,
  isWebviewErrorKind,
  type CrashFallbackPayload,
  type WebviewErrorPayload,
} from '../types/webviewError';
import { MAX_COMPOSITE_PAIRS, TABLE_ALIAS_MAX_LENGTH, TABLE_ALIAS_RULE, TABLE_ROLE_VALUES, RELATIONSHIP_ROLE_MAX_LENGTH, classifySemanticFile, isRationaleFieldKey, isValidTableAlias, normalisePosix, rationaleKeyToFieldKey } from '@erd-studio/core';
import { DUPLICATE_MODES, FEEDBACK_KINDS, isFeedbackAiProviderChoice } from '../types/feedback';

// ---------------------------------------------------------------------------
// Model names
// ---------------------------------------------------------------------------

/**
 * Path-safety check for a model name, independent of authoring style.
 *
 * A model name becomes a file name under `logical-models/`, so anything that
 * could resolve outside that directory — path separators, `..`, an absolute
 * path, a Windows drive prefix, a NUL byte — is rejected. Nothing else is:
 * names that come from the user's own dbt project (Add Existing Model) are
 * whatever dbt allows, including uppercase and digit-leading names.
 */
export function validateTableNameSafety(name: unknown): string | null {
  if (typeof name !== 'string') {
    return 'Table name is required.';
  }
  const trimmed = name.trim();
  if (!trimmed) {
    return 'Table name cannot be empty.';
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return 'Table name cannot contain path separators.';
  }
  if (trimmed.includes('\0') || /^[A-Za-z]:/.test(trimmed) || trimmed === '.') {
    return 'Table name cannot be a file system path.';
  }
  return null;
}

/**
 * Validate a model name the user authored (New Model dialog, rename). On top
 * of {@link validateTableNameSafety} this enforces the project's naming
 * convention (`[A-Za-z0-9][A-Za-z0-9_]*`) so newly created models stay consistent.
 *
 * Do NOT use this for names discovered in the dbt project — see
 * {@link validateTableNameSafety}.
 */
/**
 * Validate the name of a table about to be CREATED as a `.dbml` file in
 * `<layer>/tables/<schema>/`: the path-safety rule. The layer-first tree
 * reserves no table name (`_relationships` is an ordinary name). Called only
 * by create paths (Add, Add Existing, Add from dbt, Rename's new name).
 */
export function validateNewDbmlTableName(name: unknown): string | null {
  return validateTableNameSafety(name);
}

export function validateTableName(name: unknown): string | null {
  const safetyError = validateTableNameSafety(name);
  if (safetyError) {
    return safetyError;
  }
  if (!TABLE_NAME_PATTERN.test((name as string).trim())) {
    return TABLE_NAME_RULE;
  }
  return null;
}

/**
 * Validate an `updateModelAlias` payload. An empty alias is valid — it clears
 * the key — so only a non-empty one is held to the table-name rule.
 */
export function validateModelAliasPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') {
    return 'Missing payload.';
  }
  const { modelName, alias } = payload as { modelName?: unknown; alias?: unknown };
  const nameError = validateTableNameSafety(modelName);
  if (nameError) {
    return nameError;
  }
  if (typeof alias !== 'string') {
    return 'Warehouse name must be a string.';
  }
  const trimmed = alias.trim();
  if (trimmed.length > TABLE_ALIAS_MAX_LENGTH) {
    return `Warehouse name is longer than ${TABLE_ALIAS_MAX_LENGTH} characters.`;
  }
  if (trimmed && !isValidTableAlias(trimmed)) {
    return TABLE_ALIAS_RULE;
  }
  return null;
}

/** Longest `meta` key accepted from the canvas. */
export const META_KEY_MAX_LENGTH = 100;
/** Longest `meta` value accepted from the canvas. */
export const META_VALUE_MAX_LENGTH = 2000;

/**
 * Validate an `updateMeta` payload: a patch of top-level text values
 * (`set`) and key removals (`remove`) on a model's or a column's `meta`.
 * A key is a single line of text; it may not be set and removed at once.
 */
export function validateMetaPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') {
    return 'Missing payload.';
  }
  const { modelName, columnName, set, remove } = payload as {
    modelName?: unknown; columnName?: unknown; set?: unknown; remove?: unknown;
  };
  const nameError = validateTableNameSafety(modelName);
  if (nameError) {
    return nameError;
  }
  if (columnName !== undefined && (typeof columnName !== 'string' || !columnName.trim())) {
    return 'Column name must be a non-empty string.';
  }
  if (set !== undefined && (!set || typeof set !== 'object' || Array.isArray(set))) {
    return 'Metadata values must be an object.';
  }
  if (remove !== undefined && (!Array.isArray(remove) || remove.some((k) => typeof k !== 'string'))) {
    return 'Metadata keys to remove must be a list of strings.';
  }
  const entries = Object.entries((set ?? {}) as Record<string, unknown>);
  const removed = new Set((remove ?? []) as string[]);
  if (entries.length === 0 && removed.size === 0) {
    return 'Nothing to change.';
  }
  for (const [key, value] of entries) {
    const keyError = validateMetaKey(key);
    if (keyError) return keyError;
    if (typeof value !== 'string') {
      return `Value of "${key}" must be text.`;
    }
    if (value.length > META_VALUE_MAX_LENGTH) {
      return `Value of "${key}" is longer than ${META_VALUE_MAX_LENGTH} characters.`;
    }
    if (removed.has(key)) {
      return `"${key}" cannot be set and removed at once.`;
    }
  }
  return null;
}

/**
 * Validate an `updateModelRationale` payload: a patch of the table's built-in
 * text fields kept in `rationale` (core's `RATIONALE_FIELD_KEYS`, camelCase).
 * Each value is text, or `null` to clear it; `''` clears too (the handler
 * trims). A key outside the catalogue is refused rather than dropped on the
 * way to disk, and an empty patch is a harmless no-op.
 */
export function validateRationalePayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return 'Missing payload.';
  }
  const { modelName, rationale } = payload as { modelName?: unknown; rationale?: unknown };
  const nameError = validateTableNameSafety(modelName);
  if (nameError) {
    return nameError;
  }
  if (!rationale || typeof rationale !== 'object' || Array.isArray(rationale)) {
    return 'The fields to change must be an object.';
  }
  for (const [key, value] of Object.entries(rationale as Record<string, unknown>)) {
    if (!isRationaleFieldKey(key)) {
      return `"${key}" is not a built-in text field.`;
    }
    // `undefined` never survives the webview's JSON; an in-process sender's is a clear.
    if (value !== null && value !== undefined && typeof value !== 'string') {
      return `Value of "${rationaleKeyToFieldKey(key)}" must be text.`;
    }
  }
  return null;
}

/** `openFieldsFile` (the Detail panel's "Customise fields" link) carries nothing. */
export function validateOpenFieldsFilePayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0) {
    return 'Customise fields takes no payload.';
  }
  return null;
}

function validateMetaKey(key: string): string | null {
  if (!key.trim()) {
    return 'Metadata key is required.';
  }
  if (key !== key.trim()) {
    return 'Metadata key cannot start or end with a space.';
  }
  if (key.length > META_KEY_MAX_LENGTH) {
    return `Metadata key is longer than ${META_KEY_MAX_LENGTH} characters.`;
  }
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    return 'Metadata key must be a single line of text.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

/** Validate a single column definition (name + data type). */
export function validateColumnDef(column: unknown): string | null {
  if (typeof column !== 'object' || column === null) {
    return 'Column definition is required';
  }
  const col = column as Partial<ColumnDef>;
  const trimmedName = typeof col.name === 'string' ? col.name.trim() : '';
  if (!trimmedName) {
    return 'Column name is required';
  }
  if (!COLUMN_NAME_PATTERN.test(trimmedName)) {
    return 'Column name must use only letters, numbers, and underscores';
  }
  if (typeof col.dataType !== 'string' || !col.dataType.trim()) {
    return 'Data type is required';
  }
  return null;
}

/**
 * Validate an `addModel` payload's optional `schemaFolder` (the New Table
 * dialog's Schema field, DBML only): absent, or a string that is a schema
 * folder name (`isSchemaFolderName`, the rule every DBML writer shares).
 */
export function validateSchemaFolderPayload(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') return 'The schema must be text.';
  if (!isSchemaFolderName(value)) return `"${value}" cannot be a schema folder. ${SCHEMA_FOLDER_RULE}`;
  return null;
}

/**
 * Validate a list of column definitions: each must pass `validateColumnDef`
 * and names must be unique within the list.
 */
export function validateColumnDefs(columns: unknown): string | null {
  if (!Array.isArray(columns)) {
    return 'Columns must be a list.';
  }
  const seen = new Set<string>();
  for (const column of columns) {
    const error = validateColumnDef(column);
    if (error) {
      return error;
    }
    const name = (column as ColumnDef).name.trim();
    if (seen.has(name.toLowerCase())) {
      return `Duplicate column name "${name}".`;
    }
    seen.add(name.toLowerCase());
  }
  return null;
}

export { findDuplicateNames };

// ---------------------------------------------------------------------------
// Enumerated values
// ---------------------------------------------------------------------------

export const CARDINALITIES: readonly Cardinality[] = [
  'many-to-one',
  'one-to-one',
  'one-to-many',
  'many-to-many',
];

export function isValidCardinality(value: unknown): value is Cardinality {
  return typeof value === 'string' && (CARDINALITIES as readonly string[]).includes(value);
}

/**
 * A relationship's optional `role` label from the New / Edit Relationship
 * dialog: absent, or text of at most `RELATIONSHIP_ROLE_MAX_LENGTH` characters
 * ('' clears it). The host trims it with `normaliseRelationshipRole`.
 */
export function isValidRelationshipRole(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.trim().length <= RELATIONSHIP_ROLE_MAX_LENGTH);
}

/** The columns of each end of a relationship payload; `extraPairs` once validated by `validateExtraPairs`. */
interface LinkPayloadEnds {
  fromModel: string;
  fromColumn: string;
  toModel: string;
  toColumn: string;
  extraPairs?: unknown;
}

/** Every column pair of a payload: the first, then any `extraPairs` (assumed valid). */
const pairsOfPayload = (link: LinkPayloadEnds): Array<{ fromColumn: string; toColumn: string }> => [
  { fromColumn: link.fromColumn, toColumn: link.toColumn },
  ...(Array.isArray(link.extraPairs) ? link.extraPairs as Array<{ fromColumn: string; toColumn: string }> : []),
];

/**
 * A composite foreign key's other column pairs (#133 L2): absent, or at most
 * `MAX_COMPOSITE_PAIRS - 1` pairs of valid column names; across every pair,
 * the first included, no from column and no to column used twice (without
 * case); and, with more than one pair, not many-to-many. Returns an error, or
 * null.
 */
export function validateExtraPairs(extraPairs: unknown, link: LinkPayloadEnds & { cardinality?: unknown }): string | null {
  if (extraPairs === undefined) return null;
  if (!Array.isArray(extraPairs) || extraPairs.length > MAX_COMPOSITE_PAIRS - 1) {
    return `a composite key has at most ${MAX_COMPOSITE_PAIRS} column pairs.`;
  }
  const valid = (p: unknown): p is { fromColumn: string; toColumn: string } => !!p && typeof p === 'object' && !Array.isArray(p)
    && typeof (p as { fromColumn?: unknown }).fromColumn === 'string' && COLUMN_NAME_PATTERN.test((p as { fromColumn: string }).fromColumn)
    && typeof (p as { toColumn?: unknown }).toColumn === 'string' && COLUMN_NAME_PATTERN.test((p as { toColumn: string }).toColumn);
  if (!extraPairs.every(valid)) return 'each column pair needs two valid column names.';
  const pairs = pairsOfPayload({ ...link, extraPairs });
  const distinct = (cols: string[]): boolean => new Set(cols.map((c) => c.toLowerCase())).size === cols.length;
  if (!distinct(pairs.map((p) => p.fromColumn)) || !distinct(pairs.map((p) => p.toColumn))) {
    return 'a column is used twice in the composite key.';
  }
  if (pairs.length > 1 && link.cardinality === 'many-to-many') return 'a composite key can\'t be many-to-many.';
  return null;
}

const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const sameColumnSet = (a: readonly string[], b: readonly string[]): boolean => {
  const x = [...new Set(a.map((c) => c.toLowerCase()))];
  const y = [...new Set(b.map((c) => c.toLowerCase()))];
  return x.length === a.length && x.length === y.length && x.every((c) => y.includes(c));
};

/**
 * A relationship's ends (#133 L3): a self-reference joins two columns of one
 * model, but a column can't point at itself. Returns an error, or null.
 */
export function validateRelationshipEnds(link: LinkPayloadEnds): string | null {
  if (typeof link.fromModel !== 'string' || typeof link.toModel !== 'string' || !sameText(link.fromModel, link.toModel)) return null;
  return pairsOfPayload(link).some((p) => typeof p.fromColumn === 'string' && typeof p.toColumn === 'string' && sameText(p.fromColumn, p.toColumn))
    ? "a column can't point at itself."
    : null;
}

/**
 * The New / Edit Relationship dialog's `markKey` (#133 L1): absent, or one
 * end of the link — its model and, as a set without case, exactly that end's
 * columns (1–8, each a valid column name). For a self-reference either end
 * may be named; the columns decide which. Returns an error, or null.
 */
export function validateMarkKey(markKey: unknown, link: LinkPayloadEnds): string | null {
  if (markKey === undefined) return null;
  const invalid = 'the key to mark must be one end of the relationship.';
  if (!markKey || typeof markKey !== 'object' || Array.isArray(markKey)) return invalid;
  const { model, columns } = markKey as { model?: unknown; columns?: unknown };
  if (typeof model !== 'string' || !Array.isArray(columns) || columns.length < 1 || columns.length > 8) return invalid;
  if (!columns.every((c): c is string => typeof c === 'string' && COLUMN_NAME_PATTERN.test(c))) return invalid;
  const pairs = pairsOfPayload(link);
  const ends: Array<[string, string[]]> = [[link.fromModel, pairs.map((p) => p.fromColumn)], [link.toModel, pairs.map((p) => p.toColumn)]];
  return ends.some(([m, cols]) => sameText(m, model) && sameColumnSet(columns, cols)) ? null : invalid;
}

/** The longest `relationshipsFile` an `addRelationship` may name. */
export const RELATIONSHIPS_FILE_MAX_LENGTH = 1024;

/**
 * The New Relationship dialog's `relationshipsFile` (DBML, 2.0): absent, or
 * a relationships file's path relative to the semantic dir, by its shape
 * alone — posix, normalised (no `.` or `..` segment, no empty one), not
 * absolute, and one `classifySemanticFile` calls a relationships file
 * (`<layer>/relationships/<name>.dbml`). Whether it exists, reads and stays
 * inside the semantic dir is the host's check, made when the edit runs.
 * Returns an error, or null.
 */
export function validateRelationshipsFileChoice(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value === '' || value.length > RELATIONSHIPS_FILE_MAX_LENGTH) {
    return 'the relationships file must be a path inside the project\'s ERD Studio folder.';
  }
  const shape = /^[A-Za-z]:/.test(value) || value.includes('\0') || value.includes('\\') || value.startsWith('/')
    || normalisePosix(value) !== value || value.split('/').some((segment) => segment === '..' || segment === '.' || segment === '');
  if (shape) return `"${value}" is not a path inside the project's ERD Studio folder.`;
  if (classifySemanticFile(value, { tablesDirIsLayer: true }).kind !== 'relationships') {
    return `"${value}" is not a relationships file (<layer>/relationships/<name>.dbml).`;
  }
  return null;
}

/**
 * An `editRelationship` names no relationships file: an existing
 * relationship stays in the file that holds it (decision 5). Returns an
 * error when the payload carries a `relationshipsFile`, else null.
 */
export function validateNoRelationshipsFile(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || !('relationshipsFile' in payload)) return null;
  if ((payload as { relationshipsFile?: unknown }).relationshipsFile === undefined) return null;
  return 'an existing relationship stays in the file that holds it; a relationships file can be chosen only for a new one.';
}

/** Every table role, in the canvas's order: core's one list (`TABLE_ROLE_VALUES`, also the Table role field's choices). */
export const TABLE_ROLES: readonly TableRole[] = TABLE_ROLE_VALUES;

export function isValidTableRole(value: unknown): value is TableRole {
  return typeof value === 'string' && (TABLE_ROLES as readonly string[]).includes(value);
}

export type KeyType = 'PK' | 'FK' | 'NK';

export const KEY_TYPES: readonly KeyType[] = ['PK', 'FK', 'NK'];

export function isValidKeyType(value: unknown): value is KeyType {
  return typeof value === 'string' && (KEY_TYPES as readonly string[]).includes(value);
}

export function isValidStage(value: unknown): value is Stage {
  return value === 'logical' || value === 'physical';
}

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------

/** Type guard for `FeedbackKind`. */
export function isValidFeedbackKind(value: unknown): value is FeedbackKind {
  return typeof value === 'string' && (FEEDBACK_KINDS as readonly string[]).includes(value);
}

/** Type guard for `DuplicateMode`. */
export function isValidDuplicateMode(value: unknown): value is DuplicateMode {
  return typeof value === 'string' && (DUPLICATE_MODES as readonly string[]).includes(value);
}

/** True for a positive, whole issue number. */
function isIssueNumber(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value > 0;
}

/** Validate an optional `string[]` field, e.g. `webviewErrors`. */
function validateStringList(value: unknown, label: string): string | null {
  if (value === undefined) {
    return null;
  }
  if (!Array.isArray(value)) {
    return `${label} must be a list of strings.`;
  }
  for (const entry of value) {
    if (typeof entry !== 'string') {
      return `${label} must be a list of strings.`;
    }
  }
  return null;
}

/**
 * Validate the optional domain summary carried on the feedback messages. It
 * only ever reaches the diagnostics text, so the checks are shape checks.
 *
 * The domain's name and layer are not among them, and not by omission: they
 * name the user's own project, so they are no longer carried at all (see
 * `FeedbackSubjectAreaSummary`). Nothing here reads a key the diagnostics do not
 * render, so a payload that carried one anyway could not surface it.
 */
function validateFeedbackSubjectAreaSummary(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Domain summary must be an object.';
  }
  const domain = value as {
    stage?: unknown;
    modelCount?: unknown;
    relationshipCount?: unknown;
    schemaVersion?: unknown;
  };
  if (typeof domain.stage !== 'string') {
    return 'Domain summary stage must be a string.';
  }
  for (const key of ['modelCount', 'relationshipCount'] as const) {
    if (!isFiniteNumber(domain[key])) {
      return `Domain summary ${key} must be a finite number.`;
    }
  }
  if (domain.schemaVersion !== undefined && !isFiniteNumber(domain.schemaVersion)) {
    return 'Domain summary schemaVersion must be a finite number.';
  }
  return null;
}

/** Validate a `requestFeedbackContext` payload (all fields optional). Returns null when valid. */
export function validateRequestFeedbackContextPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Feedback context request must be an object.';
  }
  const payload = value as { webviewErrors?: unknown; domain?: unknown };
  return (
    validateStringList(payload.webviewErrors, 'Webview errors') ??
    validateFeedbackSubjectAreaSummary(payload.domain)
  );
}

/**
 * Validate an `analyzeFeedback` payload: finite integer `requestId`, valid
 * `kind`, optional boolean `kindChosenByUser`, non-empty string `description`,
 * optional string `context`, optional `trigger` of `"debounce"` or `"user"`.
 */
export function validateAnalyzeFeedbackPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Feedback analysis request must be an object.';
  }
  const payload = value as {
    requestId?: unknown;
    kind?: unknown;
    kindChosenByUser?: unknown;
    description?: unknown;
    context?: unknown;
    trigger?: unknown;
  };
  if (!isFiniteNumber(payload.requestId) || !Number.isInteger(payload.requestId)) {
    return 'Analysis request id must be a finite integer.';
  }
  if (!isValidFeedbackKind(payload.kind)) {
    return 'Feedback kind must be "bug" or "feature".';
  }
  if (typeof payload.description !== 'string') {
    return 'Description must be a string.';
  }
  if (!payload.description.trim()) {
    return 'Description cannot be empty.';
  }
  if (payload.context !== undefined && typeof payload.context !== 'string') {
    return 'Context must be a string.';
  }
  // Decides whether the kind is stated to the model as the user's decision, so
  // a non-boolean is refused rather than read as "yes".
  if (
    payload.kindChosenByUser !== undefined &&
    typeof payload.kindChosenByUser !== 'boolean'
  ) {
    return 'Kind-chosen flag must be a boolean.';
  }
  // `trigger` decides whether an unprimed language-model request is allowed to
  // run, so an unrecognised value is refused rather than read as "user".
  if (
    payload.trigger !== undefined &&
    payload.trigger !== 'debounce' &&
    payload.trigger !== 'user'
  ) {
    return 'Analysis trigger must be "debounce" or "user".';
  }
  return null;
}

/**
 * Validate a `submitFeedback` payload: valid `kind`, string `title` and
 * `description`, optional string `steps`, boolean `includeDiagnostics`,
 * optional boolean `includeLog`,
 * optional positive integer `regressionOf` / `commentOnIssue`, optional
 * string[] `webviewErrors`, optional domain summary.
 */
export function validateSubmitFeedbackPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Feedback submission must be an object.';
  }
  const payload = value as {
    kind?: unknown;
    title?: unknown;
    description?: unknown;
    steps?: unknown;
    includeDiagnostics?: unknown;
    includeLog?: unknown;
    webviewErrors?: unknown;
    regressionOf?: unknown;
    commentOnIssue?: unknown;
    domain?: unknown;
  };
  if (!isValidFeedbackKind(payload.kind)) {
    return 'Feedback kind must be "bug" or "feature".';
  }
  if (typeof payload.title !== 'string') {
    return 'Title must be a string.';
  }
  if (typeof payload.description !== 'string') {
    return 'Description must be a string.';
  }
  if (payload.steps !== undefined && typeof payload.steps !== 'string') {
    return 'Steps must be a string.';
  }
  if (typeof payload.includeDiagnostics !== 'boolean') {
    return 'Diagnostics flag must be a boolean.';
  }
  if (payload.includeLog !== undefined && typeof payload.includeLog !== 'boolean') {
    return 'Log flag must be a boolean.';
  }
  for (const key of ['regressionOf', 'commentOnIssue'] as const) {
    if (payload[key] !== undefined && !isIssueNumber(payload[key])) {
      return `Issue number for ${key} must be a positive integer.`;
    }
  }
  return (
    validateStringList(payload.webviewErrors, 'Webview errors') ??
    validateFeedbackSubjectAreaSummary(payload.domain)
  );
}

/** Validate a `copyFeedbackReport` payload (same rules minus the issue numbers). */
export function validateCopyFeedbackReportPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Feedback report must be an object.';
  }
  const payload = value as {
    kind?: unknown;
    title?: unknown;
    description?: unknown;
    steps?: unknown;
    includeDiagnostics?: unknown;
    includeLog?: unknown;
    webviewErrors?: unknown;
    domain?: unknown;
  };
  if (!isValidFeedbackKind(payload.kind)) {
    return 'Feedback kind must be "bug" or "feature".';
  }
  if (typeof payload.title !== 'string') {
    return 'Title must be a string.';
  }
  if (typeof payload.description !== 'string') {
    return 'Description must be a string.';
  }
  if (payload.steps !== undefined && typeof payload.steps !== 'string') {
    return 'Steps must be a string.';
  }
  if (typeof payload.includeDiagnostics !== 'boolean') {
    return 'Diagnostics flag must be a boolean.';
  }
  if (payload.includeLog !== undefined && typeof payload.includeLog !== 'boolean') {
    return 'Log flag must be a boolean.';
  }
  return (
    validateStringList(payload.webviewErrors, 'Webview errors') ??
    validateFeedbackSubjectAreaSummary(payload.domain)
  );
}

/**
 * Validate a `setLineStyle` payload: `{ lineStyle }`, one of
 * `CANVAS_LINE_STYLES` (`curved` or `hops`).
 */
export function validateSetLineStylePayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Line style must be an object.';
  }
  const payload = value as { lineStyle?: unknown };
  if (!isCanvasLineStyle(payload.lineStyle)) {
    return 'Line style must be "curved" or "hops".';
  }
  return null;
}

/**
 * Validate a `setTableSubtitle` payload: `{ tableSubtitle }`, a choice as
 * core's `isTableSubtitle` reads one (`field:<key>`, `description`, `none`).
 */
export function validateSetTableSubtitlePayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'The line under the name must be an object.';
  }
  const payload = value as { tableSubtitle?: unknown };
  if (!isTableSubtitle(payload.tableSubtitle)) {
    return 'The line under the name must be "field:<key>", "description" or "none".';
  }
  return null;
}

/**
 * Validate a `setFeedbackProvider` payload: one of the four known choices,
 * plus the same optional diagnostics context `requestFeedbackContext` carries
 * (the reply is a full `feedbackContext`).
 *
 * An unrecognised choice is refused rather than coerced to `auto`: writing a
 * value the resolver does not know would silently restore the old precedence
 * and send the text somewhere the user did not pick.
 */
export function validateSetFeedbackProviderPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Provider choice must be an object.';
  }
  const payload = value as { provider?: unknown; webviewErrors?: unknown; domain?: unknown };
  if (!isFeedbackAiProviderChoice(payload.provider)) {
    return 'Analysis provider must be "auto", "vscode", "endpoint" or "hosted".';
  }
  return (
    validateStringList(payload.webviewErrors, 'Webview errors') ??
    validateFeedbackSubjectAreaSummary(payload.domain)
  );
}

/**
 * Validate an `openFeedbackLink` payload. `issue` opens a GitHub thread (with
 * `comment` for the new-comment anchor); `extension` opens the Extensions view.
 */
export function validateOpenFeedbackLinkPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Feedback link must be an object.';
  }
  const payload = value as { target?: unknown; issue?: unknown; comment?: unknown };
  if (payload.target === 'extension') {
    return null;
  }
  if (payload.target !== 'issue') {
    return 'Feedback link target must be "issue" or "extension".';
  }
  if (!isIssueNumber(payload.issue)) {
    return 'Issue number must be a positive integer.';
  }
  if (payload.comment !== undefined && typeof payload.comment !== 'boolean') {
    return 'Comment flag must be a boolean.';
  }
  return null;
}

/**
 * Validate an `addModelsFromDbt` payload. It carries nothing — the host asks
 * which models itself — so only an absent payload or an empty object passes;
 * anything else is refused rather than ignored, so a sender that starts
 * passing model names is caught instead of silently dropped.
 */
export function validateAddModelsFromDbtPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Add Tables from dbt takes no payload.';
  }
  if (Object.keys(value).length > 0) {
    return 'Add Tables from dbt takes no payload.';
  }
  return null;
}

/** The longest file path a canvas message may name (an Add Existing row's `sourcePath`). */
export const SOURCE_PATH_MAX_LENGTH = 1024;

/**
 * A table file a canvas message names (`sourcePath` on `addExistingModel(s)`):
 * a project-relative path as the host listed it, never absolute, never
 * leaving the project (`..`), on one line. Only ever compared with the
 * library's listed files, never opened as given.
 */
export function validateSourcePath(value: unknown): string | null {
  if (typeof value !== 'string') return 'A table file must be named by text.';
  if (value.length > SOURCE_PATH_MAX_LENGTH) return `A table file's path can be at most ${SOURCE_PATH_MAX_LENGTH} characters.`;
  if (/[\0\r\n]/.test(value)) return 'A table file\'s path must be one line.';
  if (/^([\\/]|[A-Za-z]:)/.test(value)) return 'A table file must be named relative to the project.';
  if (value.split(/[\\/]/).includes('..')) return 'A table file must be inside the project.';
  return null;
}

/**
 * Validate an `addExistingModel` payload: `{ modelName }` held to the
 * path-safety rule (dbt names may be uppercase or start with a digit), and
 * `sourcePath`, when present, a project-relative path ({@link validateSourcePath}).
 */
export function validateAddExistingModelPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'Add table needs a table name.';
  const { modelName, sourcePath } = value as { modelName?: unknown; sourcePath?: unknown };
  const nameError = validateTableNameSafety(modelName);
  if (nameError) return nameError;
  return sourcePath === undefined ? null : validateSourcePath(sourcePath);
}

/**
 * Validate an `addExistingModels` payload (#160): `{ modelNames }`, a
 * non-empty list of at most {@link ADD_EXISTING_TABLES_LIMIT} names. Each is
 * held to the path-safety rule only — dbt allows uppercase and digit-leading
 * names, as `addExistingModel` does — because each may become a library file.
 * `sourcePaths`, when present, has one entry per name: a project-relative
 * path ({@link validateSourcePath}), or `''` for a row with no file.
 */
export function validateAddExistingModelsPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Add tables needs a list of table names.';
  }
  const { modelNames } = value as { modelNames?: unknown };
  if (!Array.isArray(modelNames) || modelNames.length === 0) {
    return 'Add tables needs a list of table names.';
  }
  if (modelNames.length > ADD_EXISTING_TABLES_LIMIT) {
    return `At most ${ADD_EXISTING_TABLES_LIMIT} tables can be added at once.`;
  }
  for (const name of modelNames) {
    const nameError = validateTableNameSafety(name);
    if (nameError) return nameError;
  }
  const { sourcePaths } = value as { sourcePaths?: unknown };
  if (sourcePaths === undefined) return null;
  if (!Array.isArray(sourcePaths) || sourcePaths.length !== modelNames.length) return 'Each table needs its file, or none.';
  for (const sourcePath of sourcePaths) {
    if (sourcePath === '') continue;
    const pathError = validateSourcePath(sourcePath);
    if (pathError) return pathError;
  }
  return null;
}

/**
 * Validate a `dropTables` payload (a drop on the canvas): `{ position: { x, y },
 * uris }`, the point finite, `uris` a list of at most
 * {@link DROP_TABLES_URI_LIMIT} strings of at most
 * {@link DROP_TABLES_URI_MAX_LENGTH} characters (possibly empty: a drag from
 * the Table Library may bring none), and `fromLibrary` / `afterDrag`, when
 * present, booleans. The URIs are only compared with the library's file paths, never
 * opened.
 */
export function validateDropTablesPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'A drop needs a position and a list of URIs.';
  }
  const { position, uris, fromLibrary, afterDrag } = value as { position?: unknown; uris?: unknown; fromLibrary?: unknown; afterDrag?: unknown };
  const pointError = validatePoint(position);
  if (pointError) return pointError;
  if (fromLibrary !== undefined && typeof fromLibrary !== 'boolean') return 'fromLibrary must be true or false.';
  if (afterDrag !== undefined && typeof afterDrag !== 'boolean') return 'afterDrag must be true or false.';
  if (!Array.isArray(uris)) return 'A drop needs a list of URIs.';
  if (uris.length > DROP_TABLES_URI_LIMIT) return `At most ${DROP_TABLES_URI_LIMIT} files can be dropped at once.`;
  for (const uri of uris) {
    if (typeof uri !== 'string') return 'Each dropped URI must be text.';
    if (uri.length > DROP_TABLES_URI_MAX_LENGTH) return `A dropped URI can be at most ${DROP_TABLES_URI_MAX_LENGTH} characters.`;
  }
  return null;
}

/** The largest screen coordinate or page size a {@link CanvasFrame} or a release point may carry (far past any display). */
export const CANVAS_FRAME_MAX = 1_000_000;

/** Exactly these keys, each a finite number within ±{@link CANVAS_FRAME_MAX}; else why not. */
function finiteNumbers(value: unknown, keys: readonly string[], what: string): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${what} is an object of numbers.`;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || !keys.every((k) => k in record)) return `${what} has exactly ${keys.join(', ')}.`;
  for (const k of keys) {
    const v = record[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) return `${k} must be a finite number.`;
    if (Math.abs(v) > CANVAS_FRAME_MAX) return `${k} is out of range.`;
  }
  return null;
}

/** The keys of a {@link CanvasFrame}. */
export const CANVAS_FRAME_KEYS = ['originX', 'originY', 'scale', 'windowX', 'windowY', 'width', 'height', 'pixelRatio'] as const;

/** The keys of a glass sidebar drag's release point (`LibraryDragRelease`). */
export const DRAG_RELEASE_KEYS = ['x', 'y', 'refX', 'refY', 'refScreenX', 'refScreenY', 'windowX', 'windowY'] as const;

/**
 * Validate a {@link CanvasFrame} (`canvasFrame`'s payload, and the frame the
 * host passes back with `libraryDragReleased`): exactly its eight keys, each
 * a finite number in range, the page size positive, the scale and the pixel
 * ratio above 0 and at most 16. Numbers only: nothing in it is a path, a
 * name or a command.
 */
export function validateCanvasFramePayload(value: unknown): string | null {
  const shape = finiteNumbers(value, CANVAS_FRAME_KEYS, 'A canvas frame');
  if (shape) return shape;
  const f = value as Record<string, number>;
  if (f.width <= 0 || f.height <= 0) return 'width and height must be positive.';
  if (f.scale <= 0 || f.scale > 16) return 'scale is out of range.';
  if (f.pixelRatio <= 0 || f.pixelRatio > 16) return 'pixelRatio is out of range.';
  return null;
}

/** Validate a glass sidebar drag's release point (`LibraryDragRelease`): exactly its eight finite numbers, in range. */
export function validateDragReleasePayload(value: unknown): string | null {
  return finiteNumbers(value, DRAG_RELEASE_KEYS, 'A release point');
}

/**
 * Validate a `requestNewRelationshipFiles` payload. It carries nothing — the
 * host answers for the open diagram — so only an absent payload or an empty
 * object passes.
 */
export function validateRequestNewRelationshipFilesPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0) {
    return 'Asking where new relationships go takes no payload.';
  }
  return null;
}

/**
 * Validate a `dismissManifestHint` payload (#113). It carries nothing — only
 * an absent payload or an empty object passes, like `addModelsFromDbt`.
 */
export function validateDismissManifestHintPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0) {
    return 'Dismissing the dbt parse hint takes no payload.';
  }
  return null;
}

/**
 * Validate an `importEmbeddedTables` payload (§2.5). It carries nothing — only
 * an absent payload or an empty object passes.
 */
export function validateImportEmbeddedTablesPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0) {
    return 'Importing the tables of this file takes no payload.';
  }
  return null;
}

/**
 * Validate an `openNotedFile` payload (a "not shown" note's file link): a
 * relative path with `/` separators that never climbs out of the workspace
 * folder, and an optional positive integer `line`. The host still checks the
 * file is inside the project's ERD Studio folder before opening it.
 */
export function validateOpenNotedFilePayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Opening a file needs the file to open.';
  }
  const { file, line } = value as { file?: unknown; line?: unknown };
  if (typeof file !== 'string' || file.trim() === '' || file.length > 1024) {
    return 'Opening a file needs the file to open.';
  }
  if (file.includes('\0') || file.includes('\\') || file.startsWith('/') || /^[A-Za-z]:/.test(file)
    || file.split('/').some((segment) => segment === '..' || segment === '')) {
    return 'That file is not inside this project.';
  }
  if (line !== undefined && !(typeof line === 'number' && Number.isInteger(line) && line >= 1)) {
    return 'The line to open must be a positive whole number.';
  }
  return null;
}

/** `addRelationshipsImports` (a "not shown" note's Add the import) carries nothing. */
export function validateAddRelationshipsImportsPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0) {
    return 'Adding the import takes no payload.';
  }
  return null;
}

/** `addDiagramLayer` (the "not one of the project's layers" screen's New Layer…, #439) carries nothing. */
export function validateAddDiagramLayerPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0) {
    return 'Adding the diagram\'s layer takes no payload.';
  }
  return null;
}

/** `reloadFromDisk` (a "not shown" note's Reload from disk) carries nothing. */
export function validateReloadFromDiskPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0) {
    return 'Reloading from disk takes no payload.';
  }
  return null;
}

/**
 * Validate a `convertProjectToDbml` payload (the canvas information button's
 * Convert to DBML…). It carries nothing: the command's panel lists every
 * change first. Only an absent payload or an empty object passes.
 */
export function validateConvertProjectToDbmlPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0) {
    return 'Converting the project to DBML takes no payload.';
  }
  return null;
}

/**
 * Validate an `exportDiagram` payload. It carries nothing — the host asks for
 * the format and the action — so only an absent payload or an empty object
 * passes, like `addModelsFromDbt`.
 */
export function validateExportDiagramPayload(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length > 0) {
    return 'Export takes no payload.';
  }
  return null;
}

/**
 * Validate an `openModelFile` payload: `{ modelName }`. The name is held to
 * the path-safety rule rather than the authoring pattern, because a model
 * added from dbt may carry a name dbt allows (uppercase, digit-leading) and
 * its broken file must still be openable.
 */
export function validateOpenModelFilePayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Open table file needs a table name.';
  }
  return validateTableNameSafety((value as { modelName?: unknown }).modelName);
}

/**
 * Validate a `guide` payload (the onboarding guide on the canvas): one of the
 * fixed action ids, `step` with a known step id. The host acts on the
 * rebuilt payload only (`parseGuideAction`), never on a field it did not check.
 */
export function validateGuidePayload(value: unknown): string | null {
  return parseGuideAction(value) ? null : 'The guide sent an action it does not have.';
}

/** `viewFile`: no payload, or a positive integer `line` and an optional positive integer `column` (#186). */
export function validateViewFilePayload(value: unknown): value is { line: number; column?: number } | undefined {
  if (value === undefined) return true;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { line, column } = value as { line?: unknown; column?: unknown };
  const positive = (n: unknown): boolean => typeof n === 'number' && Number.isInteger(n) && n >= 1;
  return positive(line) && (column === undefined || positive(column));
}

/**
 * `layoutFinished` (usage telemetry only): a non-negative finite duration, a
 * boolean, an optional `firstOpen` boolean, (2.0) an optional `failure` from
 * `LAYOUT_FAILURES` and an optional `fallback: true`, and (after 2.0.4) the rest of
 * `LayoutFailureDetail` and an optional `rung`, each from its fixed list
 * (`log`: two integers from 0 to `LAYOUT_LOG_COUNT_MAX` and a message of at
 * most `LAYOUT_LOG_MESSAGE_MAX` characters). Every later field is optional,
 * so an older webview's payload passes; one that is present and out of range
 * fails the whole payload.
 */
export function validateLayoutFinishedPayload(value: unknown): value is LayoutFinishedPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { ms, ok, firstOpen, fallback, rung } = value as { ms?: unknown; ok?: unknown; firstOpen?: unknown; fallback?: unknown; rung?: unknown };
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && typeof ok === 'boolean'
    && (firstOpen === undefined || typeof firstOpen === 'boolean')
    && (fallback === undefined || fallback === true)
    && (rung === undefined || isLayoutFallbackRung(rung))
    && readLayoutFailureDetail(value) !== undefined;
}

/** The longest `renderMs` a `dropShown` may carry (ten minutes): anything longer is not a render time. */
export const DROP_SHOWN_MAX_RENDER_MS = 600_000;

/**
 * `dropShown` (a timed drop's tables are on screen; timing only): `trace`, a
 * whole number from 1, and an optional `renderMs`, a whole or fractional
 * number of milliseconds from 0 to {@link DROP_SHOWN_MAX_RENDER_MS}. Nothing
 * else is read.
 */
export function validateDropShownPayload(value: unknown): value is { trace: number; renderMs?: number } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { trace, renderMs } = value as { trace?: unknown; renderMs?: unknown };
  return typeof trace === 'number' && Number.isSafeInteger(trace) && trace >= 1
    && (renderMs === undefined || (typeof renderMs === 'number' && Number.isFinite(renderMs) && renderMs >= 0 && renderMs <= DROP_SHOWN_MAX_RENDER_MS));
}

/** The longest `ms` a `canvasPainted` may carry (ten minutes, as `dropShown`'s `renderMs`): anything longer is not a paint time. */
export const CANVAS_PAINTED_MAX_MS = 600_000;

/**
 * `canvasPainted` (#333; timing only): `ms`, a whole or fractional number of
 * milliseconds from 0 to {@link CANVAS_PAINTED_MAX_MS}, the page's own time
 * from receiving its first diagram to the first paint with it drawn. Nothing
 * else is read.
 */
export function validateCanvasPaintedPayload(value: unknown): value is { ms: number } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { ms } = value as { ms?: unknown };
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= CANVAS_PAINTED_MAX_MS;
}

/**
 * `ready`'s optional `timing`: two numbers of milliseconds on the page's clock,
 * from 0 to {@link CANVAS_PAINTED_MAX_MS}, the script's start no later than
 * the ready. Nothing else is read.
 */
export function validateReadyTiming(value: unknown): value is { scriptMs: number; readyMs: number } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { scriptMs, readyMs } = value as { scriptMs?: unknown; readyMs?: unknown };
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= CANVAS_PAINTED_MAX_MS;
  return ok(scriptMs) && ok(readyMs) && scriptMs <= readyMs;
}

/** `webviewError` (usage telemetry only, 2.0 B13): a `kind` and an `area` from their fixed lists, nothing else read. */
export function validateWebviewErrorPayload(value: unknown): value is WebviewErrorPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { kind, area } = value as { kind?: unknown; area?: unknown };
  return isWebviewErrorKind(kind) && isWebviewErrorArea(area);
}

/**
 * `crashFallback` (the canvas's crash screen): an `action` from its fixed
 * list; for `feedback` an optional `area` from the fixed list and an optional
 * `detail` string of at most `CRASH_DETAIL_MAX` characters (the page cuts it
 * there, after redacting). Anything else fails, never trimmed into shape;
 * the canvas handler then keeps a known `action` alone and drops the area and
 * detail, so the button never goes dead.
 */
export function validateCrashFallbackPayload(value: unknown): value is CrashFallbackPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { action, area, detail } = value as { action?: unknown; area?: unknown; detail?: unknown };
  return isCrashFallbackAction(action)
    && (area === undefined || isWebviewErrorArea(area))
    && (detail === undefined || (typeof detail === 'string' && detail.length <= CRASH_DETAIL_MAX));
}

// ---------------------------------------------------------------------------
// Numbers / positions
// ---------------------------------------------------------------------------

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Validate an `{ x, y }` point with finite numeric coordinates. */
export function validatePoint(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) {
    return 'Position must be an object with x and y.';
  }
  const point = value as { x?: unknown; y?: unknown };
  if (!isFiniteNumber(point.x) || !isFiniteNumber(point.y)) {
    return 'Position coordinates must be finite numbers.';
  }
  return null;
}

/**
 * Validate a `Record<modelName, { x, y }>` positions map as sent by
 * `updatePositions`. Keys must be non-empty strings; values finite points.
 */
export function validatePositions(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Positions must be a map of table name to { x, y }.';
  }
  for (const [name, point] of Object.entries(value as Record<string, unknown>)) {
    if (!name.trim()) {
      return 'Position keys must be non-empty table names.';
    }
    const error = validatePoint(point);
    if (error) {
      return `Position for "${name}" is invalid: ${error}`;
    }
  }
  return null;
}

/**
 * Validate `updatePositions`' optional `unsaved` flag (the first-open auto
 * layout of a diagram whose layout is not to be saved): absent, or `true`.
 */
export function validateUnsavedPositionsFlag(value: unknown): string | null {
  return value === undefined || value === true ? null : '"unsaved" must be true when present.';
}

export interface AnnotationPositionPayload {
  id: string;
  x: number;
  y: number;
}

/**
 * Validate the optional `annotations` list carried by `updatePositions`
 * (`[{ id, x, y }]`). Returns the validated list (empty when absent) or an
 * error string. Ids must be non-empty strings; coordinates finite numbers.
 */
export function validateAnnotationPositions(value: unknown): AnnotationPositionPayload[] | string {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    return 'Annotation positions must be a list of { id, x, y }.';
  }
  const result: AnnotationPositionPayload[] = [];
  for (const entry of value) {
    const id = (entry as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !id.trim()) {
      return 'Annotation position ids must be non-empty strings.';
    }
    const error = validatePoint(entry);
    if (error) {
      return `Position for annotation "${id}" is invalid: ${error}`;
    }
    const point = entry as { x: number; y: number };
    result.push({ id, x: point.x, y: point.y });
  }
  return result;
}

/**
 * Validate an `updateAnnotation` payload. The id addresses an existing note,
 * and every optional field is written straight into `viewConfig.annotations`,
 * so a non-finite width/height (which would serialise as `null` in the domain
 * JSON) or a non-string id/text/colour is rejected here.
 */
export function validateAnnotationUpdate(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Annotation update must be an object.';
  }
  const payload = value as {
    id?: unknown;
    text?: unknown;
    color?: unknown;
    linkedModel?: unknown;
    width?: unknown;
    height?: unknown;
  };
  if (typeof payload.id !== 'string' || !payload.id.trim()) {
    return 'Annotation id must be a non-empty string.';
  }
  if (payload.text !== undefined && typeof payload.text !== 'string') {
    return 'Annotation text must be a string.';
  }
  if (payload.color !== undefined && typeof payload.color !== 'string') {
    return 'Annotation colour must be a string.';
  }
  if (
    payload.linkedModel !== undefined &&
    payload.linkedModel !== null &&
    typeof payload.linkedModel !== 'string'
  ) {
    return 'Annotation linked table must be a table name or null.';
  }
  for (const key of ['width', 'height'] as const) {
    const size = payload[key];
    if (size !== undefined && !isFiniteNumber(size)) {
      return `Annotation ${key} must be a finite number.`;
    }
  }
  return null;
}

/**
 * `goToTable` (the toolbar search's "Not on this diagram" hint): an object
 * with an optional `query` of at most {@link GO_TO_TABLE_QUERY_MAX}
 * characters and no line breaks.
 */
export function validateGoToTablePayload(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Go to Table needs an object payload.';
  }
  const { query } = value as { query?: unknown };
  if (query === undefined) return null;
  if (typeof query !== 'string') return 'The search text must be text.';
  if (query.length > GO_TO_TABLE_QUERY_MAX) return `The search text can be at most ${GO_TO_TABLE_QUERY_MAX} characters.`;
  if (/[\r\n\0]/.test(query)) return 'The search text must be one line.';
  return null;
}

/**
 * A table context-menu action's payload (`showTableOnOtherDiagrams`,
 * `moveTable`, `copyTablePath`, `revealTableInLibrary`): `{ modelName }`,
 * held to the path-safety rule as `openModelFile` is (a table drawn from dbt
 * may carry any name dbt allows).
 */
export function validateTableActionPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'This action needs a table name.';
  }
  return validateTableNameSafety((value as { modelName?: unknown }).modelName);
}

/**
 * The toolbar's dbt menu (`copyDbtCommand`): `{ verb, tables? }`,
 * `verb` one of build / run / test, `tables` (optional) a list of at most
 * `DBT_COMMAND_TABLES_LIMIT` table names, each held to the path-safety rule.
 * Whether each name is on the diagram is the handler's check
 * (`buildDbtCommand` answers "not on this diagram").
 */
export function validateCopyDbtCommandPayload(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'Copying a dbt command needs build, run or test.';
  }
  const { verb, tables } = value as { verb?: unknown; tables?: unknown };
  if (!isDbtCommandVerb(verb)) return 'Copying a dbt command needs build, run or test.';
  if (tables === undefined) return null;
  if (!Array.isArray(tables)) return 'The selected tables must be a list of table names.';
  if (tables.length > DBT_COMMAND_TABLES_LIMIT) return `At most ${DBT_COMMAND_TABLES_LIMIT} tables can be in one dbt command.`;
  for (const name of tables) {
    const error = validateTableNameSafety(name);
    if (error) return error;
  }
  return null;
}

/** The most columns one bulk column edit may name. */
export const BULK_COLUMNS_LIMIT = 5000;

/** The table and the columns a bulk column edit names. */
function validateColumnNames(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return 'Missing payload.';
  const { modelName, columnNames } = payload as { modelName?: unknown; columnNames?: unknown };
  const nameError = validateTableNameSafety(modelName);
  if (nameError) return nameError;
  if (!Array.isArray(columnNames) || columnNames.length === 0 || columnNames.length > BULK_COLUMNS_LIMIT
    || !columnNames.every((c) => typeof c === 'string' && c.trim())) {
    return 'Column names must be a list of non-empty strings.';
  }
  return null;
}

/** Validate a `removeItems` payload: a mixed selection, each list possibly empty. */
export function validateRemoveItemsPayload(payload: unknown): string | null {
  const p = (payload ?? {}) as { modelNames?: unknown; annotationIds?: unknown; relationships?: unknown };
  const strings = (value: unknown): boolean => Array.isArray(value) && value.every((v) => typeof v === 'string');
  if (!strings(p.modelNames) || !strings(p.annotationIds)) return 'Tables and notes must be lists of names.';
  const ends = ['fromModel', 'fromColumn', 'toModel', 'toColumn'];
  if (!Array.isArray(p.relationships) || !p.relationships.every((r: Record<string, unknown> | null) => !!r && ends.every((k) => typeof r[k] === 'string'))) {
    return 'Each relationship needs both its tables and columns.';
  }
  return null;
}

/** The removal toast's buttons (`undoRemoval`, `deleteRemovedFiles`): which removal they answer. */
export function validateRemovalId(payload: unknown): payload is { id: number } {
  return Number.isInteger((payload as { id?: unknown } | null | undefined)?.id);
}

/** Most differences one Compare message may name (a diagram of a few hundred wide tables). */
const COMPARE_KEYS_MAX = 20_000;

function validateCompareKeys(keys: unknown): string | null {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > COMPARE_KEYS_MAX || !keys.every((k) => typeof k === 'string' && k.length > 0)) {
    return 'Choose at least one difference.';
  }
  return null;
}

/** Validate an `applyCompareChanges` payload. */
export function validateApplyCompareChangesPayload(payload: unknown): string | null {
  const { kind, keys } = (payload ?? {}) as { kind?: unknown; keys?: unknown };
  if (kind !== 'take' && kind !== 'remove') return 'Unknown change.';
  return validateCompareKeys(keys);
}

/** Validate a `requestDbtChanges` payload. */
export function validateRequestDbtChangesPayload(payload: unknown): string | null {
  const { keys, to } = (payload ?? {}) as { keys?: unknown; to?: unknown };
  if (to !== 'read' && to !== 'copy' && !isAiAssistantId(to)) return 'Unknown assistant.';
  return validateCompareKeys(keys);
}

/** Validate a `removeColumns` payload. */
export function validateRemoveColumnsPayload(payload: unknown): string | null {
  return validateColumnNames(payload);
}

/** Validate an `updateColumns` payload: the columns, and a data type or one key type to set on them. */
export function validateUpdateColumnsPayload(payload: unknown): string | null {
  const namesError = validateColumnNames(payload);
  if (namesError) return namesError;
  const { dataType, key } = payload as { dataType?: unknown; key?: unknown };
  if (dataType === undefined && key === undefined) return 'Nothing to change on the columns.';
  if (dataType !== undefined && (typeof dataType !== 'string' || !dataType.trim())) return 'Data type is required.';
  if (key !== undefined) {
    const { keyType, value } = (key ?? {}) as { keyType?: unknown; value?: unknown };
    if (!isValidKeyType(keyType)) return `Unknown key type "${String(keyType)}".`;
    if (typeof value !== 'boolean') return 'A key must be set on or off.';
  }
  return null;
}
