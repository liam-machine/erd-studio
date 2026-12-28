/**
 * TableLibraryService — reads and writes canonical model definitions
 * stored as YAML files in .erd-studio/logical-models/.
 *
 * Each model is a single YAML file, either at the top of the library
 * (logical-models/{model_name}.yml) or one folder down
 * (logical-models/{folder}/{model_name}.yml). The folder is purely
 * organisational — by convention the layer id of the domain the model was
 * created in — and never part of the model's identity: domain JSON files
 * reference models by name (string[]), so names stay unique across the whole
 * library, exactly as dbt requires of model names across a project.
 *
 * A DBML table (`<layer>/tables/<schema>/<name>.dbml`) is its schema folder
 * and name instead (`TableId`): two schema folders may each hold a table of
 * one name, and a name two of them hold is read and written by identity.
 */

import * as fs from 'fs';
import * as path from 'path';
import { Document, Pair, YAMLMap, YAMLSeq, parseDocument, isAlias, isMap, isNode, isPair, isScalar, isSeq, visit } from 'yaml';
import type { Alias, Node, Scalar, ScalarTag, Tags } from 'yaml';

import {
  DIAGRAMS_DIR, LAYERS_CONFIG_FILE, LOGICAL_MODELS_DIR, RATIONALE_FIELD_KEYS, RELATIONSHIPS_DIR, TABLES_DIR, TableDbmlError, classifySemanticFile, classifyTableLoadError,
  dbmlName, dbmlTablePath, dbmlTreePathOf, diagramPathOf, isDbmlLayerName, isLibraryFolderName, linkKey, qualifiedRef, subjectAreaStorageOf, tableIdKey, tableLoadWarningOf, parseTableText,
  writesDbml, writesTableNaming,
} from '@erd-studio/core';
import { DBML_CONVERT_FIRST_MESSAGE, DbmlEditRefused, attachRelationships, dbmlTableLookup, outlineDbmlFile, parseTableDbml, readRelationshipsDbml } from '@erd-studio/core/dbml';
import { projectNamingOf } from './projectNaming';
import { projectStorageIn } from './projectStorage';
import type {
  DbmlAttachResult, DbmlAttachTable, DbmlProblem, DbmlMetadataTarget, DbmlRefEndHint, DbmlRelationshipsReading, DbmlTableReading, DbmlTableStructureRule, ProjectStorage, SampleData, TableId, TableLoadErrorKind,
} from '@erd-studio/core';
import type { ColumnDef, TableRelationship, SemanticTable } from '../types/semantic';
import type { YmlModelInfo } from '../types/ymlData';
import type { ManifestData, ManifestModelInfo } from '../types/manifest';
import { OwnWriteTracker, ownWrites } from './ownWriteTracker';
import { sameName } from '../types/naming';
import { isSchemaFolderName } from '../types/schemaFolder';
import { keepLineEndings } from './lineEndings';
import type { FileWrite } from './fileWrites';
import { UnsavedFilesRefused } from './fileWrites';
import { writeFilesWithRollback, type FileWriteIo } from './fsFileWrites';
import { decideSharedSpellingEnds, planDbmlLibraryWrites, relationshipsIndexOf } from './dbmlLibraryWrites';
import type { DbmlDraftTable, DbmlLibraryOps, DbmlLibrarySnapshot, DbmlLibraryWritePlan, DbmlSnapshotTable, DbmlTableHome, NewRefFileChoice, SharedSpellingEnd, SharedSpellingEndChoice } from './dbmlLibraryWrites';
import { placeNewRef } from './dbmlRelationshipsIndex';
import type { RelationshipsIndex } from './dbmlRelationshipsIndex';
import { settleDbmlDiagramWrites } from './dbmlDiagramSettle';
import { dropRelationshipsTo } from './libraryRelationships';
import { memberAttachment, memberSpellings, readingsMembersMayOwn } from './memberAttachment';
import { librarySignature, readRelationshipsText, readTableDbmlText, unreadableRelationships, unreadableTable, type DbmlParseJob, type DbmlParseResult } from './dbmlParseJob';
import { relationshipsTextNames, textMayName, type RelationshipsTextNames } from './relationshipsFileNames';
import { refuseAmbiguousTableName } from './ambiguousTableName';
import { TableLibraryIndex, foldersOf, holdsTableFiles, isLayerFolder, layersListTables, listDir, tableIdOfEntry } from './tableLibraryIndex';
import type { LibraryRefMatch } from './tableLibraryIndex';
import { createLogger, log } from './logger';
import { timedSync } from './trace';

/** Timings of the library's own reads (what took long in the extension host, and why). */
const libraryLog = createLogger('Table Library');

/** Table file writes an editor edit bundles with its diagram change (one WorkspaceEdit). */
export interface TableFileOps {
  /**
   * Tables whose file is written in full (created if missing); `fromName`
   * renames. A DBML table's `configuredSchema` (dbt) picks its schema folder
   * (§2.4). DBML only (D-4): `create` marks a new table, `from` names the
   * existing one by identity, and `sampleData` gives a new one's sample rows
   * (see `DbmlLibrarySave`; a YAML table has no place for them).
   */
  save?: Array<{ model: DbmlDraftTable; fromName?: string; from?: TableId; create?: boolean; sampleData?: SampleData }>;
  /** Tables whose file is deleted: by identity, or by a name only one table has. */
  delete?: Array<string | TableId>;
  /**
   * DBML only: the relationships file the New Relationship dialog picked for
   * the relationship being added (`planDbmlLibraryWrites`' `newRefFile`),
   * already checked by {@link TableLibraryService.chosenRelationshipsFile}.
   */
  newRefFile?: NewRefFileChoice;
  /**
   * DBML only: tables declared with no schema (`Table adresse`) to declare in
   * their schema folder's (`planDbmlLibraryWrites`' `qualify`), by identity.
   */
  qualify?: TableId[];
  /**
   * With `qualify`: the table each Ref end means that its columns do not
   * decide (`decideSharedSpellingEnds`), as the person chose it. An end
   * left undecided refuses the edit.
   */
  qualifyEnds?: SharedSpellingEndChoice[];
}

/**
 * A relationship's two ends, as the library's relationship lookups take
 * them: each table a library reference (its name, or `<schema>.<name>` where
 * two schema folders share it) or a TableId.
 */
export interface LibraryLink {
  fromModel: TableId | string;
  fromColumn: string;
  toModel: TableId | string;
  toColumn: string;
}

// The directory name and the YAML -> SemanticTable parsing live in
// @erd-studio/core; re-exported so existing imports of this module keep working.
export { LOGICAL_MODELS_DIR, TABLES_DIR } from '@erd-studio/core';

/** The names in `dir`, or null when it cannot be listed. */
function listNamesOrNull(dir: string): string[] | null {
  try {
    return fs.readdirSync(dir);
  } catch {
    return null;
  }
}

/**
 * Whether `{semanticRoot}/tables/` is a layer folder rather than v6's table
 * library (#162). A project made before v6 may have a layer called `tables`:
 * it is one when `layers.json` lists a layer with that id, or when the folder
 * holds a subject area file (`tables/*.json`). A library folder holds only
 * `*.yml`, at the top or one folder down. A folder that is a layer keeps the
 * project on v5 (it is never read as a library) until it is renamed. A
 * `.dbml` there is a 1.9 pre-release leftover and changes nothing: the DBML
 * tree lives under the layer folders. `TableLibraryService` answers the same
 * from its index (`tableLibraryIndex.ts`, the same rules over one listing).
 */
export function tablesDirIsLayer(semanticRoot: string): boolean {
  return isLayerFolder(listDir(path.join(semanticRoot, TABLES_DIR)), layersListTables(semanticRoot));
}

/**
 * Whether `{semanticRoot}/tables/` is the v6 table library: it holds a table
 * file (`*.yml`, top level or one folder down) and is not a layer folder
 * (see {@link tablesDirIsLayer}).
 */
export function hasTablesLibrary(semanticRoot: string): boolean {
  const dir = path.join(semanticRoot, TABLES_DIR);
  if (!fs.existsSync(dir) || tablesDirIsLayer(semanticRoot)) return false;
  // A folder made by hand (or by an assistant) is not a library until it holds a table file.
  return holdsTableFiles(listDir(dir), (folder) => listNamesOrNull(path.join(dir, folder)));
}

/** Parsed model cached against the file's mtime + size. */
interface CachedTable {
  readonly signature: string;
  readonly model: SemanticTable;
}

/**
 * Stringify options for model files. `lineWidth: 0` disables folding so
 * long descriptions are never re-wrapped, keeping diffs limited to the
 * fields that actually changed.
 */
const STRINGIFY_OPTIONS = { lineWidth: 0 } as const;

/**
 * The `yaml` library prints a number from its value, not from the text it was
 * parsed from, so every save rewrote `007`, `1e3`, `.5` and `+1` as `7`,
 * `1e+3`, `0.5` and `1` — though core's reader takes a number's text, so a
 * `meta` value of `007` then read "7" (#157). A number that still holds the
 * text it was parsed from, and that text reads as its value, prints as that
 * text. One changed by {@link setScalarValue} has no text left, and prints as
 * usual. Given to every document parsed for editing.
 */
function keepNumberText(tags: Tags): Tags {
  const NUMBER_TAGS = new Set(['tag:yaml.org,2002:int', 'tag:yaml.org,2002:float']);
  return tags.map((tag) => {
    if (typeof tag === 'string' || !NUMBER_TAGS.has(tag.tag)) return tag;
    const print = (tag as ScalarTag).stringify;
    if (typeof print !== 'function') return tag;
    const keep: ScalarTag['stringify'] = (item, ...rest) => {
      const { value, source } = item as Scalar;
      const asWritten = typeof value === 'number' && typeof source === 'string'
        && source !== '' && source.trim() === source && Number(source) === value;
      return asWritten ? source : print(item, ...rest);
    };
    return { ...tag, stringify: keep } as ScalarTag;
  });
}

/**
 * Folders the extension itself may create under logical-models/: the layer id
 * format (`LayerService` / core `validateLayersConfig` use the same pattern).
 * Reading is more tolerant — any one-level, non-dot folder a user made by hand
 * is indexed — but a new file only ever lands in a folder with a layer-shaped
 * name, so nothing a domain file says can make the extension write elsewhere.
 */
const TABLE_FOLDER_PATTERN = /^[a-z][a-z0-9_-]*$/;

/** One model file found in the library. */
/**
 * Why a model file that exists could not be read. A fixed set, derived from
 * the `yaml` library's own error code (never the message text), so it is safe
 * to count in usage telemetry and to branch on in the UI.
 */
export type TableFileErrorKind = TableLoadErrorKind;

/** What the sidebar shows of a table already read: {@link TableLibraryService.peekTableSummary}. */
export interface TableSummary {
  readonly alias?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** What the sidebar's filter searches in a table already read: {@link TableLibraryService.peekTableSearchFacts}. */
export interface TableSearchFacts {
  readonly description?: string;
  /** Its role as stored (`conformed-dim`, `transaction-fact`, …). */
  readonly role?: string;
  /** The schema its file declares, when it names one (a YAML table's `schema:`). */
  readonly schema?: string;
  readonly columns: readonly string[];
}

/**
 * A model file that exists but cannot be read or parsed. `message` is the
 * parser's own text and may quote the file — show it locally, never send it.
 */
export interface TableFileError {
  name: string;
  filePath: string;
  kind: TableFileErrorKind;
  /** 1-based, when the parser reported a position. */
  line?: number;
  column?: number;
  /** The parser's code: the `yaml` library's (`BLOCK_AS_IMPLICIT_KEY`) or a DBML diagnostic's (`3025`, `structure:notOneTable`). */
  code?: string;
  /** The file holds unresolved git merge conflicts (#145); `line` is the first `<<<<<<<`. */
  mergeConflict?: true;
  /** A `.dbml` table's `Metadata` block whose table or column is missing (D25). */
  target?: DbmlMetadataTarget;
  /** A `.dbml` table file that declares no Table yet (`structure:notOneTable`, #416): empty, or only comments. */
  noTable?: true;
  /**
   * For `structure:nameMismatch`: the name the file's Table has (#489), when
   * that name is all that is wrong between them, so the message can say both.
   */
  declared?: string;
  /** For `noTable`: the file's schema folder (`tables/<schema>/`), so the message names the Table to write. */
  schema?: string;
  /**
   * The model was still read (#164): a key written twice, whose last value is
   * used. The file is refused for writing until one copy is removed.
   */
  readable?: true;
  /** For a readable duplicate key: the key written twice, as the file spells it. */
  key?: string;
  message: string;
}

/** Describe a failure thrown while reading or parsing a model file. */
export function describeTableFileError(name: string, filePath: string, err: unknown): TableFileError {
  const message = err instanceof Error ? err.message : String(err);
  // The classification is core's, so the extension and loadDisplaySubjectArea agree.
  return { name, filePath, ...classifyTableLoadError(err), message };
}

/** The {@link TableFileError} for a model read from a file with a key written twice (#164). */
function duplicateKeyFileError(name: string, filePath: string, warning: { key: string; line: number }): TableFileError {
  return {
    name,
    filePath,
    kind: 'yamlDuplicateKey',
    line: warning.line,
    code: 'DUPLICATE_KEY',
    readable: true,
    ...(warning.key ? { key: warning.key } : {}),
    message: `${warning.key ? `"${warning.key}"` : 'A key'} is written twice in one block (line ${warning.line}); the last value is used`,
  };
}

export interface TableFileEntry {
  /** Model name: the file stem as listed (a `.dbml` file's declared name may differ in case, D2). */
  readonly name: string;
  /**
   * Sub-folder under its library folder (`''` for a file at the top level);
   * a DBML table's schema folder (`<layer>/tables/<schema>/`).
   */
  readonly folder: string;
  /** A DBML table's layer folder (`<layer>/tables/<schema>/<name>.dbml`); absent for YAML. */
  readonly layer?: string;
  /** Absolute path to the yml file. */
  readonly filePath: string;
  /**
   * Set when another file with the same name wins the lookup (top level
   * first, then folders alphabetically; `logical-models/` before `tables/`):
   * the path of the file that is used. A shadowed file is never read for a
   * domain.
   */
  readonly shadowedBy?: string;
  /**
   * Set on a file in v6's `tables/` library (#162), which is read but never
   * written by this version. Absent for `logical-models/`.
   */
  readonly library?: typeof TABLES_DIR;
  /**
   * How the file stores the table: `yaml` (`*.yml`, in `logical-models/` or
   * `tables/`) or `dbml` (`<layer>/tables/<schema>/*.dbml`).
   */
  readonly storage: 'yaml' | 'dbml';
  /**
   * The table's identity, from its path: a DBML table's schema folder (as
   * listed) and name, a YAML table's name with schema `''`. Always set by the
   * library's listing; an entry built by hand may leave it out
   * (`tableIdOfEntry` derives it).
   */
  readonly id?: TableId;
}

/** One table as the Add Existing Table dialog lists it ({@link TableLibraryService.tablePreviews}). */
export interface TablePreview {
  /** The table's name (as declared; the file name for a `pending` row). */
  name: string;
  /** Its file, absolute. */
  filePath: string;
  schema: string;
  description: string;
  columnCount: number;
  /** The file has not been read yet: `schema` and `description` are empty and `columnCount` is 0. */
  pending?: true;
}

/** A `.dbml` table file read through the cache: the reader's answer for its text. */
interface CachedDbmlTable {
  readonly signature: string;
  readonly reading: DbmlTableReading;
}

/** A relationships file read through the cache. */
interface CachedRelationships {
  readonly signature: string;
  readonly reading: DbmlRelationshipsReading;
}

/**
 * The message a YAML write of a `.dbml` table file gets: DBML tables are
 * written only by the DBML writer (`planTableWrites`), so reaching this is a bug.
 */
export const DBML_TABLE_EDITING_NOT_AVAILABLE = 'A DBML table file is written by the DBML writer, never as YAML (an ERD Studio bug; nothing was changed).';

/** Refused: a YAML render of a `.dbml` table file (never written as YAML). */
export class DbmlTableWriteRefused extends Error {
  readonly filePath?: string;
  constructor(message: string = DBML_TABLE_EDITING_NOT_AVAILABLE, filePath?: string) {
    super(message);
    this.name = 'DbmlTableWriteRefused';
    if (filePath !== undefined) this.filePath = filePath;
  }
}

/**
 * The key a placement answer is filed under for a table: a name's lower-case
 * spelling (as it always was), a TableId's identity key (`<schema>/<name>`).
 */
export function placementKey(table: TableId | string): string {
  return typeof table === 'string' ? table.toLowerCase() : tableIdKey(table);
}

/**
 * A stored relationship's whole text, for telling an unchanged one from an
 * added or changed one: every field, keys sorted, text without case.
 */
function relationshipText(rel: TableRelationship): string {
  const record = rel as unknown as Record<string, unknown>;
  return JSON.stringify(Object.keys(record).sort().map((key) => [key, typeof record[key] === 'string' ? (record[key] as string).toLowerCase() : record[key]]));
}

/** Whether `filePath` is a `.dbml` file. */
function isDbmlFile(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.dbml');
}

/** A file's `mtime:size`, or null when it cannot be stat'ed (the parse worker takes the same, `librarySignature`). */
const fileSignature = librarySignature;

/** A `.dbml` file name's stem (`fct_order.dbml` → `fct_order`). */
function dbmlStem(fileName: string): string {
  return fileName.slice(0, -'.dbml'.length);
}

/** The {@link TableDbmlError} for a reading that failed, so `classifyTableLoadError` classifies it as core's loader does. */
function dbmlReadingError(error: Extract<DbmlTableReading, { ok: false }>['error']): Error {
  if (error.kind === 'read') {
    // A file the parse worker could not read: a read failure, as the YAML reader's is. (An empty
    // file is no longer one: core reads it as a file with no Table yet, #416.)
    return Object.assign(new Error(error.message), { code: 'EEMPTY' });
  }
  const code = error.code;
  const rule = code?.startsWith('structure:') ? code.slice('structure:'.length) : undefined;
  const dbmlCode = code !== undefined && /^\d+$/.test(code) ? Number(code) : undefined;
  return new TableDbmlError(error.message, {
    ...(dbmlCode !== undefined ? { dbmlCode } : {}),
    ...(rule !== undefined ? { rule: rule as DbmlTableStructureRule } : {}),
    ...(error.line !== undefined ? { line: error.line } : {}),
    ...(error.column !== undefined ? { column: error.column } : {}),
    ...(error.mergeConflict ? { mergeConflict: true } : {}),
    ...(error.target !== undefined ? { target: error.target } : {}),
    ...(error.noTable ? { noTable: true } : {}),
    ...(dbmlCode === undefined && rule === undefined && error.kind === 'dbmlSyntax' ? { dbmlCode: 1000 } : {}),
  });
}

/**
 * A table whose name (ignoring case) has a file in both `logical-models/`
 * and `tables/` (#162): a project half-way between the v5 and v6 naming.
 * `kept` is the file that is read (the `logical-models/` one); `ignored` is
 * never read. Reported, never resolved silently.
 */
export interface TableNamingConflict {
  readonly name: string;
  readonly kept: string;
  readonly ignored: string;
}

/** Keys ERD Studio owns on a model file. Unknown keys are left untouched. */
// `relationships` is synced on its own, entry by entry (syncRelationships).
const TABLE_KEYS = ['name', 'schema', 'alias', 'description', 'grain', 'modelRole', 'rationale', 'meta', 'columns'] as const;
const RELATIONSHIP_KEYS = ['fromColumn', 'toModel', 'toColumn', 'cardinality', 'role', 'compositeKey'] as const;
/** A non-empty top-level `relationships:` list, as text (for a file that does not parse). */
const RELATIONSHIPS_IN_TEXT = /^relationships[ \t]*:(?:\s*#.*)*\s*(?:-|\[\s*[^\s\]])/m;
const COLUMN_KEYS = [
  'name', 'dataType', 'description',
  'isPrimaryKey', 'isForeignKey', 'isNaturalKey',
  'scdType', 'additiveType', 'meta',
] as const;
/** dbt's spelling of a column's `dataType`, which core reads as an alias (#144). */
const DATA_TYPE_ALIAS = 'data_type';
/** Whether a pair's key is `key`, as a plain or scalar key. */
function keyIs(pair: Pair, key: string): boolean {
  return isScalar(pair.key) ? pair.key.value === key : pair.key === key;
}
/**
 * Set a parsed scalar's value in place, keeping its style and comments. The
 * `yaml` library keeps the text it parsed the node from in `source`, and
 * that text is what a number is read as (core's `scalarValue`, and this
 * service's), so it goes too: left behind, `scdType: &s 2` changed to 1 would
 * still read as 2 to this save while it prints 1.
 */
function setScalarValue(node: Scalar, value: unknown): void {
  node.value = value;
  node.source = undefined;
}
/** What core's reader fills in for a column key the file leaves out or leaves empty. */
const COLUMN_READ_DEFAULTS: Readonly<Record<string, unknown>> = { name: '', dataType: 'unknown' };
/**
 * The text each editable document was parsed from. The `yaml` library keeps
 * node offsets but not the source, and one question needs it: whether a key
 * that a write drops really had a blank line after it (see
 * {@link TableLibraryService.renameDataTypeAlias}).
 */
const SOURCE_TEXT = new WeakMap<Document, string>();
/**
 * Every alias a save in progress judged to read as the model already has it,
 * with a detached copy of what it read then (see
 * {@link TableLibraryService.confirmAliases}).
 */
const KEPT_ALIASES = new WeakMap<Document, Map<Alias, Node>>();
/** A line holding nothing but whitespace. */
const BLANK_LINE = /\n[ \t]*\r?\n/;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Where a refused write's file is, when the refusal knows it (#189): the
 * absolute path, and the 1-based line to put the cursor on. A command that
 * shows the refusal offers Open File with it.
 */
export interface RefusedFileLocation {
  filePath: string;
  line?: number;
}

/**
 * A model file's `relationships:` list that cannot be rewritten in place
 * (not a list, an alias, an entry the reader cannot use): the edit is refused,
 * naming file and line, rather than lose what is written there.
 */
export class RelationshipsRewriteRefused extends Error {
  readonly location?: RefusedFileLocation;

  constructor(message: string, location?: RefusedFileLocation) {
    super(message);
    this.name = 'RelationshipsRewriteRefused';
    if (location) this.location = location;
  }
}

/**
 * A model file that holds a key written twice (#164): it is read (the last
 * copy wins) but never written, because an in-place edit would change the
 * first copy, which nothing reads. The edit is refused, naming file and line.
 */
export class DuplicateKeyWriteRefused extends Error {
  readonly location?: RefusedFileLocation;

  constructor(message: string, location?: RefusedFileLocation) {
    super(message);
    this.name = 'DuplicateKeyWriteRefused';
    if (location) this.location = location;
  }
}

/**
 * A write to a table file that holds a key in both namings (#162) —
 * `modelRole` and `tableRole`, or a relationship's `toModel` and `toTable`.
 * Only the v6 one is read, so which one an edit should change is the
 * user's call: refused, by file and key.
 */
export class TableNamingWriteRefused extends Error {
  readonly location?: RefusedFileLocation;

  constructor(message: string, location?: RefusedFileLocation) {
    super(message);
    this.name = 'TableNamingWriteRefused';
    if (location) this.location = location;
  }
}

/** The v6 name of each table file key the naming renames (#162), at the root and in a relationship entry. */
const V6_TABLE_KEYS: Readonly<Record<string, string>> = { modelRole: 'tableRole' };
const V6_RELATIONSHIP_KEYS: Readonly<Record<string, string>> = { fromModel: 'fromTable', toModel: 'toTable' };

/** Each map whose keys the naming renames: the root, and every `relationships:` entry. */
function namingMaps(root: YAMLMap): Array<{ map: YAMLMap; keys: Readonly<Record<string, string>> }> {
  const maps = [{ map: root, keys: V6_TABLE_KEYS }];
  const relationships = root.items.find((pair) => keyIs(pair, 'relationships'))?.value;
  if (isSeq(relationships)) {
    for (const item of relationships.items) {
      if (isMap(item)) maps.push({ map: item, keys: V6_RELATIONSHIP_KEYS });
    }
  }
  return maps;
}

/** Whether a table file's root map uses a v6 key (#162): `tableRole`, or a relationship's `fromTable` / `toTable`. */
function usesTableNamingKeys(root: YAMLMap): boolean {
  return namingMaps(root).some(({ map, keys }) =>
    Object.values(keys).some((v6) => map.items.some((pair) => keyIs(pair, v6))));
}

/** A diagram file's layer: from its path in the layer-first tree, else its directory's name. */
function diagramLayerOf(diagramFilePath: string): string {
  return diagramPathOf(diagramFilePath)?.layer ?? path.basename(path.dirname(diagramFilePath));
}

/**
 * Rename the naming's keys of a table file in place (#182), keeping each
 * key's style and comments: `toV5` before a save edits it under the keys
 * this service manages, `toV6` after, so a v6 file is written in v6. Throws
 * {@link TableNamingWriteRefused} for a map holding a key in both namings.
 */
function renameNamingKeys(root: YAMLMap, direction: 'toV5' | 'toV6', file: string, filePath?: string): void {
  for (const { map, keys } of namingMaps(root)) {
    for (const [v5, v6] of Object.entries(keys)) {
      const [from, to] = direction === 'toV5' ? [v6, v5] : [v5, v6];
      const pair = map.items.find((p) => keyIs(p, from));
      if (!pair) continue;
      if (map.items.some((p) => keyIs(p, to))) {
        throw new TableNamingWriteRefused(
          `${file} holds both "${v5}" and "${v6}", so ERD Studio cannot tell which one to change. Remove "${v5}" (only "${v6}" is read), then try again.`,
          filePath ? { filePath } : undefined,
        );
      }
      if (isScalar(pair.key)) setScalarValue(pair.key, to);
      else pair.key = to;
    }
  }
}

/**
 * The relationships index kept between lookups that read one state of the
 * library (one sync plan): filled by the first lookup that needs it. Never
 * kept across an edit.
 */
export interface RelationshipsIndexMemo {
  index?: RelationshipsIndex;
}

/** Each reading's Ref (and pending line) end table parts, lower case, worked out once per reading. */
const readingEndNames = new WeakMap<DbmlRelationshipsReading, ReadonlySet<string>>();

/** The table parts (lower case, and trimmed) the Refs and pending lines of `reading` spell at either end. */
function endNamesOf(reading: DbmlRelationshipsReading): ReadonlySet<string> {
  let names = readingEndNames.get(reading);
  if (names === undefined) {
    const found = new Set<string>();
    for (const ref of [...reading.refs, ...(reading.pending ?? [])]) {
      for (const rel of ref.relationships) {
        // Trimmed too: the canvas context matches a member by its trimmed name (a quoted `" x "`).
        for (const end of [rel.fromModel, rel.toModel]) {
          found.add(end.toLowerCase());
          found.add(end.trim().toLowerCase());
        }
      }
    }
    names = found;
    readingEndNames.set(reading, names);
  }
  return names;
}

export class TableLibraryService {
  private readonly tablesDir: string;
  /** v6's library folder (`tables/`, #162): read after `tablesDir`, never written. */
  private readonly v6TablesDir: string;
  private readonly semanticRoot: string;

  /**
   * In-memory parse cache keyed by file path. Each entry is validated against
   * the file's current mtime + size on read, so an external edit (or a change
   * missed by the watcher) is never served stale; invalidateCache() drops
   * entries eagerly when the logical-model watcher fires.
   */
  private readonly cache = new Map<string, CachedTable>();
  /** `.dbml` table files' readings, keyed by path and checked against mtime + size like {@link cache}. */
  private readonly dbmlCache = new Map<string, CachedDbmlTable>();
  /**
   * Every relationships file's reading (§5.1), keyed by path and checked
   * against mtime + size. Not part of a table's cache entry: a relationships
   * file changing needs no table re-read.
   */
  private readonly relationshipsCache = new Map<string, CachedRelationships>();
  /**
   * What each relationships file's text can name (`relationshipsTextNames`),
   * by path and checked against mtime + size: a diagram open parses only the
   * files that may hold a Ref of its tables ({@link relationshipsFilesNaming}),
   * and an unchanged file's text is not read again.
   */
  private readonly relationshipsNames = new Map<string, { readonly signature: string; readonly names: RelationshipsTextNames; readonly text: string }>();
  /**
   * The last {@link libraryAttachment}, against two keys. `key`: every
   * relationships file's signature, the listed table files and
   * {@link tableCacheGeneration}. `quickKey`: the same relationships files,
   * `layers.json` and every library directory's own signature (a file added,
   * removed or renamed in a directory changes its mtime), with the
   * generation; checked first, with a few stats and no directory listing.
   */
  private attachMemo: {
    key: string;
    quickKey: string;
    relFiles: readonly string[];
    dirs: readonly string[];
    result: DbmlAttachResult;
    /**
     * The index snapshot (`snapshotEpoch`) and table-cache generation the
     * quick key was last found to hold in: within that snapshot, while no
     * table is read anew, the memo stands without the stats again
     * ({@link attachMemoHolds}).
     */
    checkedIn?: { readonly epoch: number; readonly generation: number };
  } | undefined;
  /**
   * Bumped whenever a table's cache entry changes (a file read anew, dropped,
   * or the caches invalidated), so {@link libraryAttachment} can tell that a
   * table it read changed without re-stat'ing the whole library on every
   * read: the memo is checked against the set of cache keys (§5.1).
   */
  private tableCacheGeneration = 0;
  /** Bumped by every invalidation (a file ERD Studio or someone else changed): {@link listTablesWithFilesSliced} gives up when it moves. */
  private invalidations = 0;
  /**
   * When each file was last said to have changed (invalidated, or primed
   * with a reading after an own write), by resolved path, on
   * {@link readPlanClock}; and when every file, or every relationships file,
   * was. A reading made elsewhere of a job planned before that is refused
   * ({@link acceptReading}): the file may have been rewritten to the same
   * size inside one mtime tick, which its signature cannot tell.
   */
  private readPlanClock = 0;
  private readonly changedAt = new Map<string, number>();
  private everythingChangedAt = 0;
  private relationshipsChangedAt = 0;
  /**
   * The mtime + size each `.yml` was last read at, whether it parsed or not
   * (a file that throws keeps no {@link cache} entry), so
   * {@link peekTableFileError} can tell a file read in this version from one
   * never read.
   */
  private readonly yamlReadSignatures = new Map<string, string>();
  /**
   * How many times a table file has been read from disk (a cache miss in
   * {@link readTableFile} or {@link readDbmlTableFile}), ever. A canvas open
   * takes the difference across its load to tell a cold open from a warm one
   * (#333's `canvasLoadCold`) without a look at the library of its own.
   */
  private tableFileReadCount = 0;
  /** DBML reader warnings already logged, by path and signature, so a refresh does not repeat them. */
  private readonly loggedDbmlProblems = new Set<string>();

  /**
   * Told when a model file exists but cannot be read or parsed, or was read
   * with a key written twice (`readable`, #164) — at most
   * **once per file path per session** (#113), even if the file is fixed and
   * breaks again (an AI assistant's edit loop does exactly that). The
   * extension host counts these for usage telemetry and warns the user; other
   * callers (the MCP server, the CLI) leave it unset and ask
   * {@link getTableFileError}, which always reflects the live state.
   */
  onParseFailure?: (error: TableFileError) => void;
  /**
   * Told each time a save is refused because a model file's `relationships:`
   * list cannot be rewritten in place ({@link RelationshipsRewriteRefused}).
   * Set by the extension host for usage telemetry; unset elsewhere.
   */
  onSyncRefused?: () => void;
  /**
   * Told each time a relationships file's reading is cached anew (parsed, or
   * primed after a write), with the file. Set by the extension host so the
   * Explorer's counts, which never parse, pick the reading up.
   */
  onRelationshipsRead?: (filePath: string) => void;
  /** The last failure per file path, until the file reads cleanly again. */
  private readonly failedPaths = new Map<string, TableFileError>();
  /** Paths already reported to {@link onParseFailure}; never cleared in a session. */
  private readonly reportedPaths = new Set<string>();
  /**
   * While a pass over many aliases runs (see {@link withAliasTargets}), every
   * alias in the document mapped to the node its anchor names. `Alias.resolve`
   * walks the whole document on each call, so a file with thousands of aliases
   * made a save quadratic. Never held across a change to the document.
   */
  private aliasTargets: Map<Alias, Node | undefined> | null = null;
  /**
   * The name → file index of both library folders (`tableLibraryIndex.ts`):
   * every lookup, listing and "is `tables/` a layer?" answer comes from one
   * listing, re-validated by the directories' signatures on each use.
   */
  private readonly index: TableLibraryIndex;
  /**
   * Each table's attach fingerprint (what `attachRelationships` reads of it:
   * name, folder, storage, DBML alias, column names and keys), by the parsed
   * object the cache holds, so an unchanged table is not re-fingerprinted.
   */
  private readonly attachFingerprints = new WeakMap<object, string>();
  /**
   * While {@link readingTables} runs: the tables being read (lower-case
   * names) and, once worked out, the relationships they own
   * ({@link scopedAttachment}).
   */
  private memberScope: { keys: ReadonlySet<string>; computed: boolean; attachment?: DbmlAttachResult } | undefined;

  /**
   * A table's identity is its schema folder and name (a YAML table's, its
   * name): two DBML tables of one name in different schema folders are both
   * tables, each read, attached and addressed by its identity.
   */
  constructor(
    workspaceRoot: string,
    semanticDir = '.erd-studio',
    private readonly ownWriteTracker: OwnWriteTracker = ownWrites,
  ) {
    this.semanticRoot = path.join(workspaceRoot, semanticDir);
    this.tablesDir = path.join(this.semanticRoot, LOGICAL_MODELS_DIR);
    this.v6TablesDir = path.join(this.semanticRoot, TABLES_DIR);
    this.index = new TableLibraryIndex(this.semanticRoot, this.tablesDir, this.v6TablesDir);
  }

  /** How many times the library index was built (tests and benchmarks). */
  get indexBuilds(): number {
    return this.index.builds;
  }

  /**
   * Whether two schema folders each hold a table of one name somewhere in
   * the library ({@link TableLibraryIndex.hasSharedNames}). While none do, a
   * table's name names it everywhere, and what the sidebar and the canvas
   * show and send is exactly what they showed and sent by name.
   */
  hasSharedNames(): boolean {
    return this.index.hasSharedNames();
  }

  /** The table of identity `id` (its unshadowed entry), or undefined when the library has none. */
  findTableById(id: TableId): TableFileEntry | undefined {
    return this.index.findById(id);
  }

  /** The listed entry of the table file `filePath` (shadowed or not), or undefined. */
  tableEntryAt(filePath: string): TableFileEntry | undefined {
    return this.index.entryAt(filePath);
  }

  /** The identity of the table `table` names: itself for a TableId, the file a bare name resolves to (index order) for a name. Undefined when there is none. */
  tableIdOf(table: TableId | string): TableId | undefined {
    if (typeof table !== 'string') return table;
    const filePath = this.findFileOrNull(table);
    const entry = filePath === null ? undefined : this.index.entryAt(filePath);
    return entry === undefined ? undefined : tableIdOfEntry(entry);
  }

  /** Whether tables of more than one identity (DBML tables in different schema folders) are named `name`. */
  isAmbiguousName(name: string): boolean {
    return this.index.isAmbiguousName(name);
  }

  /** The tables of distinct identities named `name`, in index order. */
  tablesNamed(name: string): TableFileEntry[] {
    return this.index.identitiesNamed(name);
  }

  /**
   * The table's reference in the library: its name, or `<schema folder>.<name>`
   * where another table of the library has its name. What a relationship end
   * names it by in the library's attach, its index and its planner. Undefined
   * when the library has no such table.
   */
  libraryRef(id: TableId): string | undefined {
    return this.index.libraryRef(id);
  }

  /** What `text` (a library reference, `<schema>.<name>` or a bare name) names among the library's tables ({@link TableLibraryIndex.resolveLibraryRef}). */
  resolveLibraryRef(text: string): LibraryRefMatch {
    return this.index.resolveLibraryRef(text);
  }

  /**
   * The library reference of the table in the file `filePath`, where it
   * differs from the table's name (a name two schema folders share);
   * undefined otherwise, and for a shadowed copy, which the library knows by
   * its name.
   */
  private qualifiedLibraryRefAt(filePath: string): string | undefined {
    const entry = this.index.entryAt(filePath);
    if (entry === undefined || entry.shadowedBy) return undefined;
    const ref = this.index.libraryRef(tableIdOfEntry(entry));
    return ref !== undefined && ref.toLowerCase() !== entry.name.toLowerCase() ? ref : undefined;
  }

  /**
   * The fail-closed guard every write entry asks first (D-5): throws
   * `AmbiguousTableName` when `table` is a bare name tables in more than one
   * schema folder share, so a write is
   * never sent to the first file of that name. A TableId, and a name one
   * table has, pass.
   */
  refuseAmbiguousName(table: TableId | string): void {
    if (typeof table !== 'string' || !this.index.isAmbiguousName(table)) return;
    refuseAmbiguousTableName(table, this.index.identitiesNamed(table).map(tableIdOfEntry));
  }

  /**
   * {@link refuseAmbiguousName} for every table a batch of library writes
   * names: saved (by its old name for a rename), deleted, moved or gaining
   * its file. A save marked `create` names a new table, and one with `from`
   * or a move with `table` names its table by identity: none of them is
   * ambiguous (D-4: a new `addresse` in ccc is not an edit of bqs's).
   */
  private refuseAmbiguousOps(ops: Pick<DbmlLibraryOps, 'save' | 'delete' | 'move' | 'gainFile'> | undefined): void {
    for (const name of ops?.delete ?? []) this.refuseAmbiguousName(name);
    for (const { model, fromName, from, create } of ops?.save ?? []) if (!create && from === undefined) this.refuseAmbiguousName(fromName ?? model.name);
    for (const { name, table } of ops?.move ?? []) if (table === undefined) this.refuseAmbiguousName(name);
    for (const name of ops?.gainFile ?? []) this.refuseAmbiguousName(name);
  }

  /**
   * D-9's write half: a YAML table names the tables its relationships point
   * at by name alone, so, told apart by identity, a relationship from a YAML
   * table to a name DBML tables in two schema folders share (or to one of
   * them by its `<schema>.<name>` reference) cannot be written into its
   * `.yml`: refused, never written qualified or left to resolve to either.
   */
  private refuseYamlRelationshipsToSharedNames(model: SemanticTable, storedAs: string = model.name): void {
    if (!this.index.hasSharedNames()) return;
    // A relationship the file already stores, unchanged, is left as it is (owner decision E): the
    // edit writes nothing new about it, and it stays unresolved until it is fixed. Only one the edit
    // adds or changes is refused.
    const stored = new Set((this.tableExists(storedAs) ? this.getTable(storedAs)?.relationships ?? [] : []).map(relationshipText));
    for (const rel of model.relationships ?? []) {
      if (stored.has(relationshipText(rel))) continue;
      const found = this.index.resolveLibraryRef(rel.toModel);
      const shared = this.index.isAmbiguousName(rel.toModel)
        || (found.kind === 'found' && found.entry.name.toLowerCase() !== rel.toModel.toLowerCase());
      if (!shared) continue;
      const named = this.index.identitiesNamed(found.kind === 'found' ? found.entry.name : rel.toModel).map(tableIdOfEntry);
      throw new DbmlEditRefused(this.semanticRelative(this.tablePath(model.name)),
        `Can't store the relationship ${model.name}.${rel.fromColumn} → ${rel.toModel}.${rel.toColumn}: more than one table is named ${named[0]?.name ?? rel.toModel} `
        + `(${named.map((id) => qualifiedRef(id.schema, id.name)).join(', ')}), and a YAML table's relationships name tables by name alone. ${DBML_CONVERT_FIRST_MESSAGE}.`);
    }
  }

  /** {@link findTableFile} without throwing: null for an unsafe name. */
  private findFileOrNull(name: string): string | null {
    try {
      return this.findTableFile(name);
    } catch {
      return null;
    }
  }

  /**
   * The file of the table `table` names: a TableId's own file (null when the
   * library has no table of that identity), else what `byName` answers for
   * a name (each per-table API's own rule, kept as it was).
   */
  private fileOfTable(table: TableId | string, byName: (name: string) => string | null): string | null {
    if (typeof table === 'string') return byName(table);
    return this.index.findById(table)?.filePath ?? null;
  }

  /** The name a table is reported under: a TableId's name, or the name given. */
  private nameOfTable(table: TableId | string): string {
    return typeof table === 'string' ? table : table.name;
  }

  /** Whether the next lookup lists the library from scratch (no index yet, or a directory changed). */
  indexIsCold(): boolean {
    return this.index.isCold();
  }

  /** Whether `tables/` is a layer folder (`tablesDirIsLayer`), from the index. */
  tablesDirIsLayer(): boolean {
    return this.index.get().v6IsLayer;
  }

  /** Whether `tables/` is read as the v6 library (it exists and is not a layer folder). */
  hasTablesLibrary(): boolean {
    return this.index.get().v6IsLibrary;
  }

  /** Whether `filePath` is inside v6's `tables/` library (not a layer folder of that name), whose files are written in v6 (#182). */
  isTableNamingFile(filePath: string): boolean {
    const rel = path.relative(path.resolve(this.v6TablesDir), path.resolve(filePath));
    return !rel.startsWith('..') && !path.isAbsolute(rel) && !this.tablesDirIsLayer();
  }

  /**
   * Whether a shadowed `entry` is a copy, in another kind of library, of a
   * name an earlier library has: a `tables/` file shadowed by
   * `logical-models/` (#181, the naming migration's conflict), or a DBML
   * table shadowed by a YAML file (a project part-way through Convert).
   * Reported with "keep one of the two files", never renamed by Give
   * Duplicate Its Own Name. False for a duplicate within one library.
   */
  isCrossLibraryDuplicate(entry: Pick<TableFileEntry, 'shadowedBy' | 'library' | 'layer'>): boolean {
    if (entry.shadowedBy === undefined) return false;
    if (entry.layer !== undefined) return !/\.dbml$/i.test(entry.shadowedBy);
    return entry.library === TABLES_DIR && !this.isTableNamingFile(entry.shadowedBy);
  }

  /**
   * `logical-models/…` or `tables/…`: a library file's path as messages name
   * it, relative to the semantic dir with `/` separators.
   */
  libraryRelativePath(filePath: string): string {
    return path.relative(this.semanticRoot, filePath).split(path.sep).join('/');
  }

  /**
   * The library file holding `table` (a name, or a TableId), relative to the
   * semantic dir (`logical-models/gold/x.yml`, `tables/x.yml`), or null when
   * there is none or the name is not path-safe.
   */
  tableLibraryFile(table: TableId | string): string | null {
    const filePath = this.fileOfTable(table, (name) => this.findFileOrNull(name));
    return filePath === null ? null : this.libraryRelativePath(filePath);
  }

  /** Whether `logical-models/` holds a table file (an empty leftover folder says nothing, #182). */
  hasV5TableFiles(): boolean {
    return this.listTableFiles().some((e) => e.storage === 'yaml' && !e.library);
  }

  /** Whether `logical-models/` exists, empty or not. */
  hasV5Folder(): boolean {
    return this.index.get().v5Exists;
  }

  /**
   * Whether a new table file goes to `tables/` in the v6 naming (#182): the
   * project's naming (`projectNamingOf`) is `v6` — a new, empty project too —
   * or `mixed`. A v5 project keeps writing `logical-models/` until it migrates.
   */
  writesTableNaming(): boolean {
    // Read paths ask too (a missing table's would-be path), so a burst of
    // them scans the subject areas once; any write or invalidation re-asks.
    const now = Date.now();
    if (this.namingMemo === undefined || now - this.namingMemo.at > 1000) {
      this.namingMemo = { at: now, v6: writesTableNaming(projectNamingOf(this.semanticRoot, this)) };
    }
    return this.namingMemo.v6;
  }

  /** {@link writesTableNaming}'s last answer, briefly. */
  private namingMemo: { at: number; v6: boolean } | undefined;

  /**
   * The project's storage to write (§3.2): `projectStorageIn` over this
   * library and the project's diagrams, memoised briefly like
   * {@link writesTableNaming} and invalidated the same way. The one host
   * answer (`projectStorageOf`).
   */
  projectStorage(): ProjectStorage {
    const now = Date.now();
    if (this.storageMemo === undefined || now - this.storageMemo.at > 1000) {
      this.storageMemo = { at: now, storage: projectStorageIn(this.semanticRoot, this, this.tablesDirIsLayer()) };
    }
    return this.storageMemo.storage;
  }

  /** {@link projectStorage}'s last answer, briefly. */
  private storageMemo: { at: number; storage: ProjectStorage } | undefined;

  /**
   * Whether a NEW table file is written as DBML (§3.2, the one switch-over):
   * the project's storage is `dbml` (a new, empty project too) or `mixed`.
   * `projectStorage` already answers `yaml` when `tables/` is a layer.
   * An existing table always keeps its own format.
   */
  writesDbml(): boolean {
    return writesDbml(this.projectStorage());
  }

  /** The library new table files are created in (see {@link writesTableNaming}; a DBML project's is always `tables/`). */
  private newTablesDir(): string {
    if (this.writesDbml()) return this.v6TablesDir;
    return this.writesTableNaming() && !this.tablesDirIsLayer() ? this.v6TablesDir : this.tablesDir;
  }

  /** The folder name (`tables` or `logical-models`) new table files are created in, as sync plans report it. */
  newTableLibraryDirName(): string {
    return this.newTablesDir() === this.v6TablesDir ? TABLES_DIR : LOGICAL_MODELS_DIR;
  }

  /** Every table name with a file in both `logical-models/` and `tables/`, ignoring case. */
  tableNamingConflicts(): TableNamingConflict[] {
    return this.listTableFiles()
      .filter((e) => e.library === TABLES_DIR && e.shadowedBy !== undefined && !this.isTableNamingFile(e.shadowedBy))
      .map((e) => ({ name: e.name, kept: e.shadowedBy!, ignored: e.filePath }));
  }

  /**
   * Drop cached parses. Pass a model name to drop that table's entry only
   * ({@link invalidatePaths} of its file), or nothing to clear everything —
   * every parse, the attach memo and the library index (a bulk change on
   * disk, such as Convert or a migration).
   */
  invalidateCache(name?: string): void {
    this.invalidations++;
    if (name === undefined) {
      log.debug('[Table Library] Every cached table read dropped (a bulk change)');
      this.everythingChangedAt = ++this.readPlanClock;
      this.changedAt.clear();
      this.namingMemo = undefined;
      this.storageMemo = undefined;
      this.attachMemo = undefined;
      this.tableCacheGeneration++;
      this.cache.clear();
      this.dbmlCache.clear();
      this.relationshipsCache.clear();
      this.relationshipsNames.clear();
      this.yamlReadSignatures.clear();
      this.index.invalidate();
      return;
    }
    this.invalidateTables([name]);
  }

  /**
   * {@link invalidateCache} of each of `names` (a watcher's batch of table
   * files changed outside ERD Studio), against one look at the library: the
   * names are resolved inside one index snapshot, then their files dropped
   * together, so the index is listed again at most once for the batch.
   * Resolving them one by one while the files are still changing (Edit >
   * Undo of Convert deleting 1,100) listed it again for every name.
   *
   * `changedFiles` (the watcher's own paths) are dropped too, by path: the
   * file a name resolves to is the first of that name, and two tables of one
   * name in different schema folders are two files.
   */
  invalidateTables(names: readonly string[], changedFiles: readonly string[] = []): void {
    if (names.length === 0 && changedFiles.length === 0) return;
    this.invalidations++;
    // An unsafe name was never cached (nothing was read for it), so there is
    // nothing to drop — and dropping a cache entry must never throw.
    const filePaths = [...this.index.withSnapshot(() => names.map((name) => this.resolveTablePath(name))), ...changedFiles];
    this.namingMemo = undefined;
    this.storageMemo = undefined;
    const found = filePaths.filter((p): p is string => p !== null);
    if (found.length > 0) this.invalidatePaths(found);
    if (found.length < filePaths.length) this.tableCacheGeneration++;
  }

  /**
   * Drop what is cached for exactly these files, after ERD Studio wrote,
   * created or deleted them (or a watcher saw them change): a table's parse
   * (which tells the attach memo to re-check, keeping its result when no
   * table's name, columns or keys changed), a relationships file's reading
   * (and the attach memo with it), and the library index when a file
   * appeared in or left the library. Anything else stays cached; the parse
   * caches are checked against mtime + size on every read regardless.
   */
  invalidatePaths(paths: Iterable<string>): void {
    this.invalidations++;
    this.namingMemo = undefined;
    this.storageMemo = undefined;
    const index = this.index.peek();
    let indexStale = false;
    for (const given of paths) {
      const resolved = path.resolve(given);
      this.noteChanged(resolved);
      let dropped = false;
      for (const key of new Set([given, resolved])) {
        if (this.cache.delete(key)) dropped = true;
        if (this.dbmlCache.delete(key)) dropped = true;
        this.yamlReadSignatures.delete(key);
        if (this.relationshipsCache.delete(key)) this.attachMemo = undefined;
        this.relationshipsNames.delete(key);
      }
      const inLibrary = this.isLibraryPath(resolved);
      // A library file told to have changed always moves the generation, so
      // the attach memo re-checks its tables: one that did not read before
      // (and so had no cache entry to drop) may read now.
      if (dropped || inLibrary) this.tableCacheGeneration++;
      if (!inLibrary) continue;
      const kind = this.classifyLibraryFile(resolved).kind;
      if (kind === 'relationships') {
        this.attachMemo = undefined;
        if (index && index.relationshipsFiles.some((f) => path.resolve(f) === resolved) !== fs.existsSync(resolved)) indexStale = true;
      } else if (kind === 'table') {
        if (index && index.tableFiles.has(resolved) !== fs.existsSync(resolved)) indexStale = true;
      } else {
        // A folder, or a file that is neither: list the library again.
        indexStale = true;
      }
    }
    // The index re-validates itself by the directories' signatures; a write
    // in the same clock tick as its build could leave those unchanged.
    if (indexStale) this.index.invalidate();
  }

  /** List the library again on the next lookup (the parses stay cached; they are checked against mtime + size). */
  invalidateIndex(): void {
    this.invalidations++;
    this.namingMemo = undefined;
    this.storageMemo = undefined;
    this.index.invalidate();
  }

  /**
   * Whether `filePath` (absolute) is inside `logical-models/` or `tables/`,
   * or inside a DBML layer's `tables/` or `relationships/` folder.
   */
  private isLibraryPath(filePath: string): boolean {
    const inYaml = [this.tablesDir, this.v6TablesDir].some((dir) => {
      const rel = path.relative(path.resolve(dir), filePath);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
    if (inYaml) return true;
    const rel = path.relative(path.resolve(this.semanticRoot), filePath);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const segments = rel.split(path.sep);
    return segments.length >= 2 && isDbmlLayerName(segments[0]) && (segments[1] === TABLES_DIR || segments[1] === RELATIONSHIPS_DIR);
  }

  /**
   * Drop the cached reading of the relationships file `filePath` (it changed,
   * appeared or went on disk), or of every relationships file when none is
   * given (Reload Diagrams from Disk), and the attach memo with it. The
   * other files' readings stay: each is checked against the file's mtime +
   * size on every read regardless, so a change to one file never makes an
   * unchanged one be parsed again. The library index checks its folders by
   * their signatures on every use, as before.
   */
  invalidateRelationships(filePath?: string): void {
    this.invalidations++;
    this.attachMemo = undefined;
    if (filePath === undefined) {
      this.relationshipsChangedAt = ++this.readPlanClock;
      this.relationshipsCache.clear();
      this.relationshipsNames.clear();
      return;
    }
    this.noteChanged(path.resolve(filePath));
    for (const key of new Set([filePath, path.resolve(filePath)])) {
      this.relationshipsCache.delete(key);
      this.relationshipsNames.delete(key);
    }
  }

  /** Record that `resolved` changed now ({@link changedAt}). */
  private noteChanged(resolved: string): void {
    this.changedAt.set(resolved, ++this.readPlanClock);
  }

  /**
   * Read + parse a YAML model file, serving from the cache when the file on
   * disk is unchanged. Returns a fresh deep copy so callers may mutate freely.
   * Returns null when the file is missing, empty, not a mapping, or has no
   * `name`; throws on read/parse failure.
   */
  private readTableFile(filePath: string, fallbackName: string, options: { clone?: boolean } = {}): SemanticTable | null {
    const clone = options.clone !== false;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      if (this.cache.delete(filePath)) this.tableCacheGeneration++;
      return null;
    }
    const signature = `${stat.mtimeMs}:${stat.size}`;
    const cached = this.cache.get(filePath);
    if (cached && cached.signature === signature) {
      return clone ? structuredClone(cached.model) : cached.model;
    }
    // The cache entry changes now whatever the read finds (a file that
    // throws keeps no entry), and only then: a file that stays broken does
    // not bump the generation on every read.
    if (this.cache.delete(filePath)) this.tableCacheGeneration++;
    // This version of the file has been read now, whatever the read finds (`peekTableFileError`).
    this.yamlReadSignatures.set(filePath, signature);
    this.tableFileReadCount++;
    const content = fs.readFileSync(filePath, 'utf-8');
    // A key written twice is read as dbt reads it, the last copy winning; the
    // model carries a loadWarning and writes are refused (loadEditableDocument).
    const model = parseTableText(content, fallbackName, { duplicateKeys: 'last' });
    if (!model) return null;
    const cachedModel = structuredClone(model);
    this.cache.set(filePath, { signature, model: cachedModel });
    this.tableCacheGeneration++;
    return clone ? model : cachedModel;
  }

  /**
   * The one place a table file is read (§5.1): a `.yml` through
   * {@link readTableFile}, a `.dbml` through core's `parseTableDbml`, both
   * cached against the file's mtime + size. A DBML table gets the
   * relationships it owns from the library's relationships files
   * ({@link libraryAttachment}), which are not part of its cache entry.
   * Returns a fresh copy; null when the file is missing; throws on a file
   * that cannot be read.
   */
  private readTableEntry(filePath: string, fallbackName: string, options: { relationships?: boolean } = {}): SemanticTable | null {
    if (!isDbmlFile(filePath)) return this.readTableFile(filePath, fallbackName);
    const reading = this.readDbmlTableFile(filePath);
    if (reading === null) return null;
    if (!reading.ok) throw dbmlReadingError(reading.error);
    const model = structuredClone(reading.table);
    if (options.relationships !== false) this.attachOwned(model, this.attachmentFor(model.name), this.qualifiedLibraryRefAt(filePath));
    return model;
  }

  /**
   * Give a DBML table the relationships it owns in `attachment`, under the
   * name the attach knows it by: `ref` (its library reference, where another
   * table of the library has its name), else its name.
   */
  private attachOwned(model: SemanticTable, attachment: DbmlAttachResult | undefined, ref?: string): void {
    const relationships = attachment?.byOwner.get((ref ?? model.name).toLowerCase());
    if (relationships && relationships.length > 0) model.relationships = structuredClone(relationships);
  }

  /** A `.dbml` table file's reading, through {@link dbmlCache}; null when the file is gone. Never throws. */
  private readDbmlTableFile(filePath: string): DbmlTableReading | null {
    const signature = fileSignature(filePath);
    if (signature === null) {
      if (this.dbmlCache.delete(filePath)) this.tableCacheGeneration++;
      return null;
    }
    const cached = this.dbmlCache.get(filePath);
    if (cached && cached.signature === signature) return cached.reading;
    this.tableCacheGeneration++;
    this.tableFileReadCount++;
    let reading: DbmlTableReading;
    try {
      // Its schema folder is the schema of an unqualified Table (§1.2), as core's loader reads it.
      const schemaFolder = dbmlTreePathOf(this.semanticRelative(filePath))?.schema;
      // The one place the extension asks for a table's sample rows (D37): the Detail panel shows them
      // read-only. They ride on the table as a sidecar that no writer reads and no log line, message or
      // telemetry field carries. Every read through this service carries them, the CLI's (doctor,
      // inventory, diff, changes) and the MCP server's included, and those outputs list their fields
      // one by one; a draft drops them from a reused table (`displayFromTables`). Readers that do not
      // come through here (Convert and its self-check, Import's own parse) go without.
      // The same read as the parse worker's (`dbmlParseJob.ts`), so a reading made there is this one.
      reading = readTableDbmlText(fs.readFileSync(filePath, 'utf-8'), dbmlStem(path.basename(filePath)), schemaFolder);
    } catch (err) {
      reading = unreadableTable(err);
    }
    this.dbmlCache.set(filePath, { signature, reading });
    // An unqualified Table's note (read with its schema folder) is doctor's to report, not one log line per table.
    if (reading.ok) this.logDbmlProblems(filePath, signature, reading.problems.filter((p) => p.code !== 'unqualifiedTable'));
    return reading;
  }

  /** Log a DBML reader's warnings once per file version. */
  private logDbmlProblems(filePath: string, signature: string, problems: readonly DbmlProblem[]): void {
    if (problems.length === 0) return;
    const key = `${filePath}\0${signature}`;
    if (this.loggedDbmlProblems.has(key)) return;
    this.loggedDbmlProblems.add(key);
    for (const problem of problems) {
      log.warn(`[LogicalModelService] ${this.libraryRelativePath(filePath)}${problem.line !== undefined ? ` line ${problem.line}` : ''}: ${problem.message}`);
    }
  }

  /**
   * Every relationships file of the DBML library (`<layer>/relationships/*.dbml`
   * of every DBML layer folder), by path in byte order, from the index.
   */
  listRelationshipsFiles(): string[] {
    return [...this.index.get().relationshipsFiles];
  }

  /** A relationships file's reading, through {@link relationshipsCache}; null when it is gone. */
  readRelationshipsFile(filePath: string): DbmlRelationshipsReading | null {
    const signature = fileSignature(filePath);
    if (signature === null) {
      this.relationshipsCache.delete(filePath);
      return null;
    }
    const cached = this.relationshipsCache.get(filePath);
    if (cached && cached.signature === signature) return cached.reading;
    // The text the scan of `relationshipsFilesNaming` just read for this version, if it did: not read twice.
    const scanned = this.relationshipsNames.get(filePath);
    const text = scanned?.signature === signature ? scanned.text : undefined;
    // A reading answers what the file names from here on; the scan (and the text it held) is not needed.
    this.relationshipsNames.delete(filePath);
    let reading: DbmlRelationshipsReading;
    try {
      reading = timedSync(
        libraryLog,
        'library',
        `Parsed ${filePath} (no reading of it was cached)`,
        () => readRelationshipsText(text ?? fs.readFileSync(filePath, 'utf-8')),
        (read) => `${read.refs.length} Ref(s)`,
      );
    } catch (err) {
      reading = unreadableRelationships(err);
    }
    this.relationshipsCache.set(filePath, { signature, reading });
    this.logDbmlProblems(filePath, signature, reading.problems);
    this.onRelationshipsRead?.(filePath);
    return reading;
  }

  /**
   * The cached reading of the relationships file `filePath` as it is on
   * disk now (a stat), or undefined when it has not been read in this
   * version (or is gone). Never reads or parses: for the Explorer's counts,
   * which wait for a reading something else made ({@link onRelationshipsRead}).
   */
  cachedRelationshipsReading(filePath: string): DbmlRelationshipsReading | undefined {
    const signature = fileSignature(filePath);
    const cached = this.relationshipsCache.get(filePath);
    return cached && signature !== null && cached.signature === signature ? cached.reading : undefined;
  }

  /**
   * A relationships file's reading when it costs no parse: the cached
   * reading of the file as it is now, or, for a file holding git conflict
   * markers (found by the text scan of {@link relationshipsFilesNaming},
   * done now if it was not), the reader's refusal, which it gives before
   * parsing. Undefined for a file not read in its current version, and for
   * one that is gone.
   */
  peekRelationshipsReading(filePath: string): DbmlRelationshipsReading | undefined {
    const signature = fileSignature(filePath);
    if (signature === null) return undefined;
    const cached = this.relationshipsCache.get(filePath);
    if (cached && cached.signature === signature) return cached.reading;
    return this.relationshipsTextScan(filePath)?.conflict === true ? this.readRelationshipsFile(filePath) ?? undefined : undefined;
  }

  /**
   * The relationships files of the library (in byte order) that may hold a
   * Ref end spelled as one of `names` (any case): every file except one
   * whose text can be shown to name none of them (`textMayName`). A file
   * whose text cannot be read is kept (its reading says why). Reads each
   * file's text once per version; parses nothing.
   */
  relationshipsFilesNaming(names: Iterable<string>): string[] {
    const wanted = [...names];
    const lowered = new Set(wanted.map((n) => n.toLowerCase()));
    return this.listRelationshipsFiles().filter((filePath) => {
      // A file read in its current version answers from its reading: exactly the table parts its Refs spell.
      const signature = fileSignature(filePath);
      const cached = this.relationshipsCache.get(filePath);
      if (cached && signature !== null && cached.signature === signature) {
        return !cached.reading.readable || [...endNamesOf(cached.reading)].some((n) => lowered.has(n));
      }
      const scan = this.relationshipsTextScan(filePath);
      // A file gone since the listing holds nothing (its reading is null too).
      return scan === undefined || (scan !== null && textMayName(scan, wanted));
    });
  }

  /** {@link relationshipsNames}' entry for `filePath` as it is now: null when it is gone, undefined when its text does not read. */
  private relationshipsTextScan(filePath: string): RelationshipsTextNames | null | undefined {
    const signature = fileSignature(filePath);
    if (signature === null) {
      this.relationshipsNames.delete(filePath);
      return null;
    }
    const known = this.relationshipsNames.get(filePath);
    if (known && known.signature === signature) return known.names;
    let text: string;
    try {
      text = fs.readFileSync(filePath, 'utf-8');
    } catch {
      this.relationshipsNames.delete(filePath);
      return undefined;
    }
    const names = relationshipsTextNames(text);
    // The text is kept until the file is parsed ({@link readRelationshipsFile} takes it), so it is read once.
    this.relationshipsNames.set(filePath, { signature, names, text });
    return names;
  }

  // -------------------------------------------------------------------------
  // Readings made elsewhere (the parse worker): a cache warmer, nothing more
  // -------------------------------------------------------------------------

  /**
   * The job that reads the DBML table file `filePath` exactly as
   * {@link readDbmlTableFile} does (its stem and schema folder), stamped
   * with the moment it was planned ({@link acceptReading}).
   */
  tableParseJob(filePath: string): DbmlParseJob {
    const schemaFolder = dbmlTreePathOf(this.semanticRelative(filePath))?.schema;
    return { kind: 'table', filePath, stem: dbmlStem(path.basename(filePath)), ...(schemaFolder !== undefined ? { schemaFolder } : {}), generation: this.readPlanClock };
  }

  /** The job that reads the relationships file `filePath` as {@link readRelationshipsFile} does, stamped like {@link tableParseJob}. */
  relationshipsParseJob(filePath: string): DbmlParseJob {
    return { kind: 'relationships', filePath, generation: this.readPlanClock };
  }

  /** Whether `filePath` was said to have changed after the moment `generation` ({@link changedAt}). */
  private changedSince(filePath: string, generation: number, kind: DbmlParseJob['kind']): boolean {
    const at = Math.max(this.changedAt.get(path.resolve(filePath)) ?? 0, this.everythingChangedAt, kind === 'relationships' ? this.relationshipsChangedAt : 0);
    return at > generation;
  }

  /** Whether the library holds a reading of `filePath` (a table or relationships file) for the file as it is now. */
  hasCurrentReading(filePath: string): boolean {
    const signature = fileSignature(filePath);
    if (signature === null) return true;
    if (this.relationshipsCache.get(filePath)?.signature === signature) return true;
    return isDbmlFile(filePath) && this.dbmlCache.get(filePath)?.signature === signature;
  }

  /**
   * Take a reading made by {@link runDbmlParseJob} elsewhere (the parse
   * worker) into the cache the service's own read would have filled, with the
   * same bookkeeping. Taken only when the file's signature now is the one
   * taken before it was read (a file changed meanwhile is read again by the
   * next lookup, in this thread), no current reading is there already, and
   * nothing said the file changed after its job was planned (an
   * invalidation, or an own write's primed reading): a rewrite to the same
   * size inside one mtime tick (1–2 s on HFS+, FAT, some network shares)
   * keeps the signature, and the in-thread read, which always reads again
   * after an invalidation, never served the old text. A result of a job not
   * planned here (no `generation`) is refused. Returns whether it was taken.
   * The synchronous reads stay the one source of truth: this can only spare
   * them a parse.
   */
  acceptReading(result: DbmlParseResult): boolean {
    // A layout check is not a reading (the editor takes it: `noteCanonicalDbml`).
    if (result.kind === 'layout') return false;
    const { filePath } = result;
    if (result.generation === undefined || this.changedSince(filePath, result.generation, result.kind)) return false;
    if (result.signature === null || fileSignature(filePath) !== result.signature || this.hasCurrentReading(filePath)) return false;
    const signature = result.signature;
    if (result.kind === 'table') {
      if (!result.reading) return false;
      this.tableCacheGeneration++;
      this.tableFileReadCount++;
      this.dbmlCache.set(filePath, { signature, reading: result.reading });
      if (result.reading.ok) this.logDbmlProblems(filePath, signature, result.reading.problems.filter((p) => p.code !== 'unqualifiedTable'));
      return true;
    }
    if (result.readingJson === undefined) return false;
    let reading: DbmlRelationshipsReading;
    try {
      const json = result.readingJson;
      reading = timedSync(
        libraryLog,
        'library',
        `Took a worker's reading of ${filePath}`,
        () => JSON.parse(json) as DbmlRelationshipsReading,
        (read) => `${read.refs.length} Ref(s), ${json.length} characters of JSON`,
      );
    } catch {
      return false;
    }
    this.relationshipsCache.set(filePath, { signature, reading });
    this.relationshipsNames.delete(filePath);
    this.logDbmlProblems(filePath, signature, reading.problems);
    this.onRelationshipsRead?.(filePath);
    return true;
  }

  /**
   * What opening a diagram of `members` (its tables: a name, and the file its
   * `use` line reads when known) will read that the library has not read
   * yet, listed with no parse: the members' table files (and every DBML
   * table file of a member's name, which the scoped attach reads for its
   * DBML aliases), and the relationships files that may name a member
   * (`relationshipsFilesNaming`). Each with its size. For a library holding
   * a YAML table with a relationships file, the open attaches the whole
   * library ({@link scopedAttachment} → {@link libraryAttachment}): then it
   * is what that reads, every relationships file and every DBML table file
   * ({@link libraryReadPlan}); the YAML files are read in the host as before.
   * An all-YAML library has nothing to plan.
   */
  openReadPlan(members: ReadonlyArray<{ readonly name: string; readonly filePath?: string }>): { tables: Array<{ job: DbmlParseJob; size: number }>; relationships: Array<{ job: DbmlParseJob; size: number }> } {
    return this.index.withSnapshot(() => {
      const index = this.index.get();
      if (index.entries.some((e) => !e.shadowedBy && e.storage !== 'dbml')) {
        if (this.listRelationshipsFiles().length === 0) return { tables: [], relationships: [] };
        const plan = this.libraryReadPlan();
        return { tables: plan.filter((p) => p.job.kind === 'table'), relationships: plan.filter((p) => p.job.kind === 'relationships') };
      }
      const tableFiles = new Set<string>();
      for (const member of members) {
        if (member.filePath !== undefined && isDbmlFile(member.filePath) && this.index.listsTableFile(member.filePath)) tableFiles.add(path.resolve(member.filePath));
        for (const entry of this.index.entriesNamed(member.name.toLowerCase())) if (entry.storage === 'dbml') tableFiles.add(entry.filePath);
      }
      const sized = (filePath: string): number | undefined => {
        const signature = fileSignature(filePath);
        if (signature === null || this.hasCurrentReading(filePath)) return undefined;
        return Number(signature.slice(signature.lastIndexOf(':') + 1)) || 0;
      };
      const tables = [...tableFiles].flatMap((filePath) => {
        const size = sized(filePath);
        return size === undefined ? [] : [{ job: this.tableParseJob(filePath), size }];
      });
      const relationships = this.relationshipsFilesNaming(members.map((m) => m.name)).flatMap((filePath) => {
        const size = sized(filePath);
        return size === undefined ? [] : [{ job: this.relationshipsParseJob(filePath), size }];
      });
      return { tables, relationships };
    });
  }

  /**
   * The DBML table files the scoped attach of `memberNames` will read for
   * the other ends of the Refs the members may own (`readingsMembersMayOwn`
   * over the relationships readings already cached), not read yet, each with
   * its size. Reads nothing: a relationships file not read yet adds nothing,
   * and a member's DBML aliases come from its cached reading only.
   */
  farEndReadPlan(memberNames: readonly string[]): Array<{ job: DbmlParseJob; size: number }> {
    return this.index.withSnapshot(() => {
      const keys = new Set(memberNames.map((n) => n.toLowerCase()));
      const cachedAliases = (key: string): string[] => this.index.entriesNamed(key).flatMap((entry) => {
        const cached = this.dbmlCache.get(entry.filePath);
        return cached?.reading.ok && cached.reading.alias ? [cached.reading.alias] : [];
      });
      const readings = this.relationshipsFilesNaming(memberNames).flatMap((filePath) => {
        const reading = this.cachedRelationshipsReading(filePath);
        return reading ? [{ path: this.libraryRelativePath(filePath), reading, semanticPath: this.libraryRelativePath(filePath) }] : [];
      });
      const ends = new Set<string>();
      for (const item of readingsMembersMayOwn(readings, memberSpellings(keys, cachedAliases))) {
        for (const ref of [...item.reading.refs, ...(item.reading.pending ?? [])]) {
          const first = ref.relationships[0];
          if (first) {
            ends.add(first.fromModel.toLowerCase());
            ends.add(first.toModel.toLowerCase());
          }
        }
      }
      const out: Array<{ job: DbmlParseJob; size: number }> = [];
      for (const end of ends) {
        for (const entry of this.index.entriesNamed(end)) {
          if (entry.storage !== 'dbml') continue;
          const signature = fileSignature(entry.filePath);
          if (signature === null || this.hasCurrentReading(entry.filePath)) continue;
          out.push({ job: this.tableParseJob(entry.filePath), size: Number(signature.slice(signature.lastIndexOf(':') + 1)) || 0 });
        }
      }
      return out;
    });
  }

  /**
   * What reading the whole library ({@link listTablesWithFilesSliced}: the
   * relationship survey) will parse that is not read in its current version:
   * every relationships file and every DBML table file (not shadowed), each
   * with its size, as jobs for the parse pool. Listed with no parse. Empty
   * for a library holding YAML tables only.
   */
  libraryReadPlan(): Array<{ job: DbmlParseJob; size: number }> {
    return this.index.withSnapshot(() => {
      const sized = (filePath: string): number | undefined => {
        const signature = fileSignature(filePath);
        if (signature === null || this.hasCurrentReading(filePath)) return undefined;
        return Number(signature.slice(signature.lastIndexOf(':') + 1)) || 0;
      };
      const out: Array<{ job: DbmlParseJob; size: number }> = [];
      for (const filePath of this.listRelationshipsFiles()) {
        const size = sized(filePath);
        if (size !== undefined) out.push({ job: this.relationshipsParseJob(filePath), size });
      }
      for (const entry of this.listTableFiles()) {
        if (entry.shadowedBy || entry.storage !== 'dbml') continue;
        const size = sized(entry.filePath);
        if (size !== undefined) out.push({ job: this.tableParseJob(entry.filePath), size });
      }
      return out;
    });
  }

  /**
   * Run `fn`, which only reads, with `members` (a diagram's tables) in view:
   * the library index is checked once rather than on every lookup
   * (`TableLibraryIndex.withSnapshot`), and a member's relationships come
   * from the Refs that name the members ({@link scopedAttachment}) instead of
   * an attach over the whole library, so opening a diagram reads its own
   * tables, not every table file. Nothing inside `fn` may write.
   */
  readingTables<T>(members: Iterable<string>, fn: () => T): T {
    const outer = this.memberScope;
    this.memberScope = { keys: new Set([...members].map((m) => m.toLowerCase())), computed: false };
    try {
      return this.index.withSnapshot(fn);
    } finally {
      this.memberScope = outer;
    }
  }

  /** Run `fn`, which only reads, against one check of the library index (see {@link readingTables}). */
  withIndexSnapshot<T>(fn: () => T): T {
    return this.index.withSnapshot(fn);
  }

  /** Whether any table file of the library is YAML (listed, not read). */
  hasYamlTableFiles(): boolean {
    return this.index.get().entries.some((e) => e.storage === 'yaml');
  }

  /** The attachment `name`'s relationships come from: the scoped one for a member being read, else the whole library's. */
  private attachmentFor(name: string): DbmlAttachResult | undefined {
    const scope = this.memberScope;
    if (!scope || !scope.keys.has(name.toLowerCase())) return this.libraryAttachment();
    if (!scope.computed) {
      scope.attachment = this.scopedAttachment(scope.keys);
      scope.computed = true;
    }
    return scope.attachment;
  }

  /**
   * What the tables `keys` (lower-case names) own, as {@link libraryAttachment}
   * would attach it, from the Refs that name them (`memberAttachment`):
   * reads those tables and the other ends of their Refs, not the whole
   * library. The whole library's attachment instead when its memo is still
   * good (it costs a few stats then), when the library holds a YAML table (a
   * yml's own `name:` may differ from its file name, so a name cannot be
   * resolved from the listing), or when an end needs the whole library's
   * lookup (a dangling end, an alias, a file that does not read).
   */
  private scopedAttachment(keys: ReadonlySet<string>): DbmlAttachResult | undefined {
    const memo = this.attachMemo;
    if (memo && this.attachMemoHolds(memo)) return memo.result;
    if (this.listRelationshipsFiles().length === 0) return undefined;
    const entries = this.index.get().entries;
    if (entries.some((e) => !e.shadowedBy && e.storage !== 'dbml')) return this.libraryAttachment();
    // Only the files that may hold a Ref spelled as a member (by name or DBML alias) are parsed: a Ref of
    // any other file names no member at either end, so it is in no member's list (`memberAttachment`).
    const aliasesOf = (key: string): string[] => this.dbmlAliasesNamed(key);
    const files = this.relationshipsFilesNaming(memberSpellings(keys, aliasesOf));
    return this.scopedAttachmentById(this.attachReadings(files), keys, aliasesOf);
  }

  /** The DBML aliases the readable DBML tables named `key` (lower case) declare (`Table x as X`). */
  private dbmlAliasesNamed(key: string): string[] {
    const aliases: string[] = [];
    for (const entry of this.index.entriesNamed(key)) {
      const reading = entry.storage === 'dbml' ? this.readDbmlTableFile(entry.filePath) : null;
      if (reading?.ok && reading.alias) aliases.push(reading.alias);
    }
    return aliases;
  }

  /**
   * {@link scopedAttachment}'s work: an end is resolved among the tables of its name
   * only (read now, each once), by the same rule as the whole library's
   * lookup (`dbmlTableLookup`: the file's own `use` line, then the
   * qualifier, then the one table of the name). An end that names no
   * readable table of its name, one that names several and nothing decides,
   * or one of a name a table that does not read also has, needs the whole
   * library's attach, as before.
   */
  private scopedAttachmentById(
    readings: ReturnType<TableLibraryService['attachReadings']>,
    keys: ReadonlySet<string>,
    aliasesOf: (key: string) => string[] = (key) => this.dbmlAliasesNamed(key),
  ): DbmlAttachResult | undefined {
    const lookups = new Map<string, ReturnType<typeof dbmlTableLookup> | null>();
    const lookupOf = (key: string): ReturnType<typeof dbmlTableLookup> | null => {
      if (lookups.has(key)) return lookups.get(key)!;
      const tables: DbmlAttachTable[] = [];
      let complete = true;
      for (const entry of this.index.entriesNamed(key)) {
        const reading = entry.storage === 'dbml' ? this.readDbmlTableFile(entry.filePath) : null;
        if (!reading?.ok || reading.table.name.toLowerCase() !== key) {
          complete = false;
          break;
        }
        tables.push(this.attachTableOf(entry, reading.table, reading.alias));
      }
      const lookup = complete && tables.length > 0 ? dbmlTableLookup(tables, { exists: this.attachExists }) : null;
      lookups.set(key, lookup);
      return lookup;
    };
    const resolve = (key: string, hint?: DbmlRefEndHint): DbmlAttachTable | undefined => lookupOf(key)?.(key, hint);
    // A member's aliases, whichever of its name's tables declares them.
    return memberAttachment(readings, keys, resolve, aliasesOf) ?? this.libraryAttachment();
  }

  /**
   * Every relationships file's reading, as the attach reads them: by path
   * relative to the semantic dir, with that path as `semanticPath`, so each file's
   * own `use` lines resolve its Ref ends to table files.
   */
  private attachReadings(relFiles: readonly string[]): Array<{ path: string; reading: DbmlRelationshipsReading; semanticPath?: string }> {
    const out: Array<{ path: string; reading: DbmlRelationshipsReading; semanticPath?: string }> = [];
    for (const filePath of relFiles) {
      const reading = this.readRelationshipsFile(filePath);
      if (reading === null) continue;
      const rel = this.libraryRelativePath(filePath);
      out.push({ path: rel, reading, semanticPath: rel });
    }
    return out;
  }

  /**
   * What the attach knows of a table: its name, columns and DBML alias, its
   * file, its schema folder, the schema its file declares and its library
   * reference where that differs from its name: what a Ref end's `use` line
   * and qualifier are matched with. All from the listing and the table's
   * own reading: nothing else is read.
   */
  private attachTableOf(entry: TableFileEntry, model: Pick<SemanticTable, 'name' | 'columns' | 'schema'>, alias: string | undefined): DbmlAttachTable {
    const table: DbmlAttachTable = {
      table: { name: model.name, columns: model.columns },
      storage: entry.storage,
      ...(alias !== undefined ? { dbmlAlias: alias } : {}),
    };
    const id = tableIdOfEntry(entry);
    // The same reference `attachOwned` fetches the table's list by.
    const ref = this.qualifiedLibraryRefAt(entry.filePath);
    return {
      ...table,
      table: { ...table.table, ...(typeof model.schema === 'string' && model.schema !== '' ? { schema: model.schema } : {}) },
      path: this.libraryRelativePath(entry.filePath),
      ...(id.schema !== '' ? { schema: id.schema } : {}),
      ...(ref !== undefined ? { ref } : {}),
    };
  }

  /** Whether a table file a `use` line names (semantic-relative) is listed: the attach's rule-4 question, answered with no read. */
  private readonly attachExists = (rel: string): boolean => this.index.listsTableFile(this.semanticAbsolute(rel));

  /**
   * One `attachRelationships` over every relationships file of the library
   * onto every table that reads (§2.4, §5.1): what each DBML table owns,
   * from whichever file holds each Ref, duplicates removed, orphans reported. Memoised
   * against the signatures of every file it read, so it is recomputed at
   * call time when any of them changed. Undefined when the library has no
   * relationships file (no DBML table owns anything then).
   */
  libraryAttachment(): DbmlAttachResult | undefined {
    // One look at the listing for every table it asks about (each one's identity and library reference).
    return timedSync(
      libraryLog,
      'library',
      'Attached every relationship to its table (the whole library)',
      () => this.index.withSnapshot(() => this.libraryAttachmentNow()),
      () => `${this.listRelationshipsFiles().length} relationships file(s), ${this.tableFileReadCount} table file(s) read so far in this window`,
    );
  }

  /**
   * Whether the attach memo still holds: its quick key (a stat of every
   * relationships file, `layers.json` and every library folder, with the
   * table-cache generation) is unchanged. Checked once per index snapshot
   * (`withIndexSnapshot`, as the index itself is): a read-only pass that
   * asks for the attach once per table (the Relationships view's build, a
   * diagram's load) stats those files once, not once per table. A table read
   * anew in the snapshot (the generation moves) or an invalidation (the
   * snapshot's epoch moves, or the memo is dropped) checks again at once.
   */
  private attachMemoHolds(memo: NonNullable<TableLibraryService['attachMemo']>): boolean {
    const epoch = this.index.snapshotEpoch();
    if (epoch !== undefined && memo.checkedIn?.epoch === epoch && memo.checkedIn.generation === this.tableCacheGeneration) return true;
    if (memo.quickKey !== this.attachQuickKey(memo.relFiles, memo.dirs)) return false;
    memo.checkedIn = epoch === undefined ? undefined : { epoch, generation: this.tableCacheGeneration };
    return true;
  }

  private libraryAttachmentNow(): DbmlAttachResult | undefined {
    const memo = this.attachMemo;
    if (memo && this.attachMemoHolds(memo)) return memo.result;
    const relFiles = this.listRelationshipsFiles();
    if (relFiles.length === 0) {
      this.attachMemo = undefined;
      return undefined;
    }
    const dirs = this.libraryDirs();
    const keyParts: string[] = [];
    const readings = this.attachReadings(relFiles);
    for (const filePath of relFiles) {
      if (!this.relationshipsCache.has(filePath)) continue;
      keyParts.push(`${filePath}\0${this.relationshipsCache.get(filePath)?.signature ?? ''}`);
    }
    // The memo is checked against what attachRelationships reads of each
    // table (its fingerprint), not against the table's file: a table read
    // anew (the generation moved) whose name, columns and keys are what
    // they were — a description, a note, a position elsewhere — keeps the
    // result, and only the tables themselves are read (through the caches,
    // one stat each), never attached again (§7.6 budgets).
    const tables: DbmlAttachTable[] = [];
    for (const entry of this.listTableFiles()) {
      if (entry.shadowedBy) continue;
      let model: SemanticTable | null = null;
      let alias: string | undefined;
      try {
        if (entry.storage === 'dbml') {
          const reading = this.readDbmlTableFile(entry.filePath);
          if (reading?.ok) {
            model = reading.table;
            alias = reading.alias;
          }
        } else {
          model = this.readTableFile(entry.filePath, entry.name, { clone: false });
        }
      } catch {
        model = null;
      }
      if (!model) {
        keyParts.push(`${entry.filePath}\0-`);
        continue;
      }
      const table = this.attachTableOf(entry, model, alias);
      tables.push(table);
      keyParts.push(`${entry.filePath}\0${this.attachFingerprint(model, table)}`);
    }
    const key = keyParts.join('\n');
    if (memo && memo.key === key) {
      // Something listed or read anew changed nothing the attachment reads.
      this.attachMemo = { ...memo, relFiles, dirs, quickKey: this.attachQuickKey(relFiles, dirs) };
      return memo.result;
    }
    // A Ref end whose `use` line names another listed file is not that file's namesake (rule 4).
    const result = attachRelationships(readings, dbmlTableLookup(tables, { exists: this.attachExists }));
    for (const warning of result.warnings) log.warn(`[LogicalModelService] ${warning}`);
    // Keyed after the reads above, which bump the generation for any table they found changed.
    this.attachMemo = { key, quickKey: this.attachQuickKey(relFiles, dirs), relFiles, dirs, result };
    return result;
  }

  /**
   * What {@link libraryAttachment} reads of a table, as one string; its own
   * part cached by the parsed object. Its place in the library — storage,
   * DBML alias, schema folder, declared schema and library reference — is
   * not cached: a twin appearing elsewhere changes a table's reference.
   */
  private attachFingerprint(model: SemanticTable, table: DbmlAttachTable): string {
    const place = `${table.storage}\0${table.dbmlAlias ?? ''}\0${table.schema ?? ''}\0${table.table.schema ?? ''}\0${table.ref ?? ''}`;
    let own = this.attachFingerprints.get(model);
    if (own === undefined) {
      own = [
        model.name,
        ...(model.columns ?? []).map((c) => c && typeof c === 'object'
          ? `${String(c.name)}\u0001${c.isPrimaryKey ? 1 : 0}${c.isNaturalKey ? 1 : 0}${(c as { dbtKey?: unknown }).dbtKey !== undefined ? JSON.stringify((c as { dbtKey?: unknown }).dbtKey) : ''}`
          : String(c)),
      ].join('\u0002');
      this.attachFingerprints.set(model, own);
    }
    return `${place}\0${own}`;
  }

  /**
   * Every directory whose listing {@link libraryAttachment} depends on: both
   * YAML libraries and their folders, the semantic dir and each DBML layer
   * folder (a new layer, `tables/` or `relationships/`), and each layer's
   * `tables/`, schema folders and `relationships/`.
   */
  private libraryDirs(): string[] {
    const index = this.index.get();
    return [
      this.tablesDir, ...index.v5Folders.map((f) => path.join(this.tablesDir, f)),
      this.v6TablesDir, ...index.v6Folders.map((f) => path.join(this.v6TablesDir, f)),
      this.semanticRoot,
      ...index.dbmlLayers.flatMap((l) => {
        const layerDir = path.join(this.semanticRoot, l.layer);
        const tablesDir = path.join(layerDir, TABLES_DIR);
        return [
          layerDir,
          ...(l.hasTables ? [tablesDir, ...l.schemas.map((schema) => path.join(tablesDir, schema))] : []),
          ...(l.hasRelationships ? [path.join(layerDir, RELATIONSHIPS_DIR)] : []),
        ];
      }),
    ];
  }

  /** {@link attachMemo}'s quick key: signatures only, no listing. */
  private attachQuickKey(relFiles: readonly string[], dirs: readonly string[]): string {
    const sig = (p: string): string => fileSignature(p) ?? '-';
    return [
      ...relFiles.map(sig),
      sig(path.join(this.semanticRoot, LAYERS_CONFIG_FILE)),
      ...dirs.map(sig),
      `#${this.tableCacheGeneration}`,
    ].join('\n');
  }

  /**
   * The reader's problems for `name`'s `.dbml` table file (through the cache,
   * so the answer is the file as it is on disk now), with the file: what
   * `doctor` reports for it and what the canvas's "not shown" notes are
   * arranged from (`src/services/filesNotShown.ts`). Null for a YAML table, a
   * name with no file, and a file that does not read (its card says why).
   * Reads only; never throws.
   */
  dbmlTableProblems(table: TableId | string): { filePath: string; problems: readonly DbmlProblem[] } | null {
    try {
      const filePath = this.fileOfTable(table, (name) => this.findTableFile(name));
      if (filePath === null || !isDbmlFile(filePath)) return null;
      const reading = this.readDbmlTableFile(filePath);
      return reading?.ok ? { filePath, problems: reading.problems } : null;
    } catch {
      return null;
    }
  }

  /**
   * One string that changes whenever a file a diagram of `members` is drawn
   * from changes on disk: each member's table file (its path, so a table
   * that moved or appeared counts, and its `mtime:size`) and every
   * relationships file of the library. A stat per file, nothing read: the
   * canvas compares it with the one it drew from to tell whether it still
   * shows the files (`SemanticEditorProvider.revalidateAgainstDisk`).
   *
   * A member is a name (the file the library picks for it), a TableId (its
   * own file) or a `{ filePath }`: the file a diagram's `use` line read it
   * from, so two members of one name in different schema folders are each
   * checked against their own file.
   */
  filesSignature(members: Iterable<string | TableId | { readonly filePath: string }>): string {
    return this.index.withSnapshot(() => {
      const parts: string[] = [];
      for (const member of members) {
        let label: string;
        let filePath: string | null;
        if (typeof member === 'string') {
          label = member.toLowerCase();
          filePath = this.findFileOrNull(member);
        } else if ('filePath' in member) {
          label = `@${path.resolve(member.filePath)}`;
          filePath = member.filePath;
        } else {
          label = `#${member.schema.toLowerCase()}/${member.name.toLowerCase()}`;
          filePath = this.index.findById(member)?.filePath ?? null;
        }
        parts.push(`${label}=${filePath ?? ''}@${filePath === null ? '' : fileSignature(filePath) ?? ''}`);
      }
      for (const filePath of this.listRelationshipsFiles()) parts.push(`${filePath}@${fileSignature(filePath) ?? ''}`);
      return parts.join('\n');
    });
  }

  /** How `table`'s file stores it: `yaml`, `dbml`, or undefined when there is no file (or the name is unsafe). */
  tableStorage(table: TableId | string): 'yaml' | 'dbml' | undefined {
    const filePath = this.fileOfTable(table, (name) => this.findFileOrNull(name));
    return filePath === null ? undefined : isDbmlFile(filePath) ? 'dbml' : 'yaml';
  }

  /**
   * Where a NEW Ref of the foreign-key table `tableName` goes (decision 5,
   * `placeNewRef` over the project's relationships files): the file holding
   * most of its Refs, else its schema's own file when one exists, else its
   * layer's `<L>/relationships/<L>.dbml`, which may not exist yet. Absolute;
   * undefined for a YAML table or no table. `table` is a name (the file the
   * library picks for it) or a TableId. `memo` keeps the relationships
   * index between calls that read the same library (one sync plan).
   */
  relationshipsFileForNewRef(table: TableId | string, memo?: RelationshipsIndexMemo): string | undefined {
    return this.relationshipsFilesForNewRefs([table], memo).get(placementKey(table));
  }

  /**
   * Where a new Ref of `tableName` goes when it has no table file yet but
   * will get the DBML one at `newFilePath` (absolute, or relative to the
   * semantic dir; `pathForNewTable`'s answer): the same `placeNewRef` rule
   * {@link relationshipsFileForNewRef} uses, from the layer and schema that
   * path names: a file already holding Refs of it, else its schema's own
   * file when that exists, else its layer's default file, which may not
   * exist yet. Absolute; undefined when the table has a file (ask
   * {@link relationshipsFileForNewRef}), the path is not a DBML table file,
   * or the files do not read.
   */
  relationshipsFileForNewTable(tableName: string, newFilePath: string, memo?: RelationshipsIndexMemo): string | undefined {
    try {
      if (!isDbmlFile(newFilePath)) return undefined;
      const rel = path.isAbsolute(newFilePath) ? this.semanticRelative(newFilePath) : newFilePath.replace(/\\/g, '/');
      const kind = classifySemanticFile(rel, { tablesDirIsLayer: this.tablesDirIsLayer() });
      if (kind.kind !== 'table') return undefined;
      // The table is new when its own identity is (another schema folder may have the name).
      const id: TableId = { schema: kind.schema ?? '', name: tableName };
      if (kind.schema !== undefined ? this.index.findById(id) !== undefined : this.findTableFile(tableName) !== null) return undefined;
      const layer = kind.layer ?? this.defaultDbmlLayer();
      // Its Refs are counted by its identity only where another table has its name (so that table's Refs
      // are not counted for it); otherwise by name, so Refs left naming it (its file gone) keep it with them.
      const table = kind.schema !== undefined && this.index.entriesNamed(tableName).length > 0 ? id : tableName;
      const index = memo ? (memo.index ??= this.relationshipsIndex()) : this.relationshipsIndex();
      const placed = placeNewRef({ table, layer, ...(kind.schema !== undefined ? { schema: kind.schema } : {}) }, index).file;
      return this.semanticAbsolute(placed);
    } catch {
      return undefined;
    }
  }

  /**
   * {@link relationshipsFileForNewRef} for several tables, reading the
   * relationships files and the table list once: lower-case name (or a
   * TableId's identity key, `placementKey`) → absolute file. A YAML table,
   * or a name with no table, is left out.
   */
  relationshipsFilesForNewRefs(tables: Iterable<TableId | string>, memo?: RelationshipsIndexMemo): Map<string, string> {
    return new Map([...this.newRelationshipPlacements(tables, memo)].map(([name, placed]) => [name, placed.file]));
  }

  /**
   * {@link relationshipsFilesForNewRefs} with the New Relationship dialog's
   * choice: lower-case name → `file`, the absolute file `placeNewRef` puts a
   * new Ref of that table in (it may not exist yet), and `choices`, the
   * relationships files (relative to the semantic dir) it may be saved in
   * instead: that file first, then every other relationships file of the
   * table's layer that reads, in path byte order (rule 1 can name a file of
   * another layer; it stays first). A YAML table, or a name with no table, is
   * left out. Reads the relationships files and the table list once. Each
   * table is a name (the file the library picks for it; keyed by its
   * lower-case name) or a TableId (its own file; keyed by its identity key),
   * and its Refs are counted by its identity where the library tells tables
   * apart by it.
   */
  newRelationshipPlacements(tables: Iterable<TableId | string>, memo: RelationshipsIndexMemo = {}): Map<string, { file: string; choices: string[] }> {
    const out = new Map<string, { file: string; choices: string[] }>();
    for (const table of tables) {
      try {
        const filePath = this.fileOfTable(table, (name) => this.findTableFile(name));
        if (filePath === null || !isDbmlFile(filePath)) continue;
        const rel = this.semanticRelative(filePath);
        const kind = classifySemanticFile(rel, { tablesDirIsLayer: this.tablesDirIsLayer() });
        const layer = kind.layer ?? this.defaultDbmlLayer();
        // The listed entry of that file: its name as listed, and its identity (an index of names matches it by name).
        const entry = this.index.entryAt(filePath);
        const counted: TableId | string = entry !== undefined ? tableIdOfEntry(entry) : this.nameOfTable(table);
        const refs = memo.index ??= this.relationshipsIndex();
        const placed = placeNewRef({ table: counted, layer, ...(kind.schema !== undefined ? { schema: kind.schema } : {}) }, refs).file;
        // The index's files are byte-sorted already.
        const layerFiles = refs.files.filter((f) => f !== placed && !refs.unreadable.has(f)
          && dbmlTreePathOf(f)?.layer.toLowerCase() === layer.toLowerCase());
        out.set(placementKey(table), { file: this.semanticAbsolute(placed), choices: [placed, ...layerFiles] });
      } catch {
        // Not placed: the caller says nothing about it.
      }
    }
    return out;
  }

  /**
   * The relationships file the New Relationship dialog picked (`relPath`,
   * relative to the semantic dir; its shape already checked by
   * `validateRelationshipsFileChoice`), when a new relationship may be saved
   * there: a relationships file by its path (`classifySemanticFile`), inside
   * the semantic dir (no symbolic link out of it either), one the library
   * lists (exactly, else in another case: its listed spelling is returned)
   * and that reads. Otherwise why not, in words, naming the file as `shown`
   * spells an absolute path.
   */
  chosenRelationshipsFile(relPath: string, shown: (filePath: string) => string = (p) => this.libraryRelativePath(p)): { path: string } | { error: string } {
    const wanted = path.resolve(this.semanticAbsolute(relPath));
    const inside = (root: string, p: string): boolean => {
      const rel = path.relative(root, p);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    if (classifySemanticFile(relPath, { tablesDirIsLayer: this.tablesDirIsLayer() }).kind !== 'relationships' || !inside(path.resolve(this.semanticRoot), wanted)) {
      return { error: `${relPath} is not a relationships file (<layer>/relationships/<name>.dbml) inside ${path.basename(this.semanticRoot)}.` };
    }
    const listed = this.listRelationshipsFiles();
    const found = listed.find((f) => path.resolve(f) === wanted) ?? listed.find((f) => path.resolve(f).toLowerCase() === wanted.toLowerCase());
    if (found === undefined || !fs.existsSync(found)) return { error: `There is no relationships file ${shown(wanted)}.` };
    try {
      if (!inside(fs.realpathSync(this.semanticRoot), fs.realpathSync(found))) {
        return { error: `${shown(found)} is outside ${path.basename(this.semanticRoot)}; choose a relationships file inside it.` };
      }
    } catch {
      return { error: `There is no relationships file ${shown(wanted)}.` };
    }
    const reading = this.readRelationshipsFile(found);
    if (reading === null) return { error: `There is no relationships file ${shown(wanted)}.` };
    if (!reading.readable) return { error: `${shown(found)} does not read; fix it first, or save the relationship in another file.` };
    return { path: this.semanticRelative(found) };
  }

  /**
   * The relationships file that holds the relationship `rel` (any one column
   * pair of it), as the attach step read it (`locations`: the copy kept for a
   * link stored twice). Absolute; undefined when no relationships file holds it.
   */
  relationshipsFileHolding(rel: LibraryLink): string | undefined {
    const at = this.libraryAttachment()?.locations?.get(linkKey(this.libraryLink(rel)));
    return at === undefined ? undefined : this.semanticAbsolute(at.path);
  }

  /**
   * `rel` with each end named as the library's attach names it: a string as
   * given (a library reference: a table's name, or `<schema>.<name>` where
   * two schema folders share it), a TableId by its library reference.
   */
  private libraryLink(rel: LibraryLink): { fromModel: string; fromColumn: string; toModel: string; toColumn: string } {
    return { fromModel: this.libraryRefText(rel.fromModel), fromColumn: rel.fromColumn, toModel: this.libraryRefText(rel.toModel), toColumn: rel.toColumn };
  }

  /** A table as the library's attach names it: a string as given, a TableId by its library reference (its name when the library has no such table). */
  private libraryRefText(table: TableId | string): string {
    return typeof table === 'string' ? table : this.index.libraryRef(table) ?? table.name;
  }

  /**
   * {@link relationshipsFileHolding} with the line: where the relationship
   * `rel` is written (absolute path, 1-based line of its Ref). Undefined when
   * no relationships file holds it (a YAML table's own relationship).
   */
  relationshipLocation(rel: LibraryLink): { filePath: string; line: number } | undefined {
    const at = this.libraryAttachment()?.locations?.get(linkKey(this.libraryLink(rel)));
    return at === undefined ? undefined : { filePath: this.semanticAbsolute(at.path), line: at.line };
  }

  /**
   * Every relationships file (relative to the semantic dir) holding a copy
   * of `owner`'s relationship `rel`, as the attachment `owner`'s list came
   * from read it (the members' own while {@link readingTables} runs, else
   * the whole library's): the copy it kept first, then each duplicate it
   * dropped. `pending` marks a copy that is a `// erd-studio pending:` line
   * (D27). Empty when no relationships file holds it (a YAML table's own
   * relationship).
   */
  relationshipHolders(owner: TableId | string, rel: { fromColumn: string; toModel: TableId | string; toColumn: string }): Array<{ path: string; pending: boolean }> {
    const attachment = this.attachmentFor(this.nameOfTable(owner));
    const kept = attachment?.locations?.get(linkKey(this.libraryLink({ fromModel: owner, ...rel })));
    if (!attachment || kept === undefined) return [];
    const copies = [kept, ...attachment.duplicates
      .filter((d) => d.kept.path === kept.path && d.kept.line === kept.line)
      .map((d) => d.dropped)];
    return copies.map((at) => {
      const reading = this.readRelationshipsFile(this.semanticAbsolute(at.path));
      return { path: at.path, pending: reading?.pending?.some((p) => p.line === at.line) === true };
    });
  }

  /**
   * The table in the file `filePath` (absolute; a listed table file), with
   * its relationships, whatever table the library would pick for `name`: a
   * diagram's member read by its `use` path (two layers may each hold a
   * table of that name). Null when the file does not read.
   */
  getTableAt(filePath: string, name: string): SemanticTable | null {
    try {
      return this.readTableEntry(filePath, name);
    } catch {
      return null;
    }
  }

  /**
   * {@link getTableAt} without the copy, for a caller that only reads what it
   * is given and keeps none of it past its own work (the Relationships view's
   * build: a copy of every column of every table was most of its time). The
   * table is the cache's own object (a YAML table), or a shallow copy of the
   * cached DBML reading whose `relationships` is the attach's own list:
   * **never write to it, or to anything it holds**; the next reader of the
   * caches would see the change. The same table, field for field, as
   * {@link getTableAt} returns.
   */
  peekTableAt(filePath: string, name: string): Readonly<SemanticTable> | null {
    try {
      if (!isDbmlFile(filePath)) return this.readTableFile(filePath, name, { clone: false });
      const reading = this.readDbmlTableFile(filePath);
      if (reading === null || !reading.ok) return null;
      const owned = this.attachmentFor(reading.table.name)?.byOwner.get((this.qualifiedLibraryRefAt(filePath) ?? reading.table.name).toLowerCase());
      return owned && owned.length > 0 ? { ...reading.table, relationships: owned } : reading.table;
    } catch {
      return null;
    }
  }

  /** The project's relationships files as one index (`relationshipsIndexOf` over {@link dbmlSnapshot}). */
  relationshipsIndex(): RelationshipsIndex {
    return timedSync(libraryLog, 'library', 'Built the relationships index (every table and relationships file)', () => relationshipsIndexOf(this.dbmlSnapshot()));
  }

  /** Whether the library holds a DBML table or a relationships file (`usesLibraryRelationships`' DBML clause, §5.1). */
  hasDbmlLibrary(): boolean {
    return this.listRelationshipsFiles().length > 0 || this.listTableFiles().some((e) => e.storage === 'dbml');
  }

  /** A path relative to the semantic dir, posix. */
  private semanticRelative(filePath: string): string {
    return path.relative(this.semanticRoot, filePath).split(path.sep).join('/');
  }

  /** An absolute path from one relative to the semantic dir. */
  semanticAbsolute(relPath: string): string {
    return path.join(this.semanticRoot, ...relPath.split('/'));
  }

  /**
   * What `planDbmlLibraryWrites` reads (§4.6): every listed table (winners)
   * with its real spelling, declared reference, columns and key; every
   * relationships file's reading; every table and relationships file path.
   * `readText` reads a file by absolute path (the editor passes one that
   * prefers an open document); by default the disk, byte-order mark stripped.
   *
   * `moved` (an Explorer move, §2.8): files already at `to` on disk that the
   * snapshot reads as if they were still at `from` (absolute paths), so the
   * planner plans the move from the old place; `to` itself is not listed.
   */
  dbmlSnapshot(readText?: (filePath: string) => string | null, moved: ReadonlyArray<{ from: string; to: string }> = []): DbmlLibrarySnapshot {
    // One look at the listing for every table it asks about (each one's identity and library reference).
    return timedSync(
      libraryLog,
      'library',
      'Read the whole library for a write plan or the relationships index',
      () => this.index.withSnapshot(() => this.dbmlSnapshotNow(readText, moved)),
      (snapshot) => `${snapshot.tables.size} table(s), ${this.tableFileReadCount} table file(s) read so far in this window`,
    );
  }

  private dbmlSnapshotNow(readText: ((filePath: string) => string | null) | undefined, moved: ReadonlyArray<{ from: string; to: string }>): DbmlLibrarySnapshot {
    const tables = new Map<string, DbmlSnapshotTable>();
    const files = new Set<string>();
    const read = readText ?? ((filePath: string): string | null => {
      try {
        return fs.readFileSync(filePath, 'utf-8');
      } catch {
        return null;
      }
    });
    const wasAt = new Map(moved.map((m) => [path.resolve(m.to), path.resolve(m.from)]));
    const nowAt = new Map(moved.map((m) => [path.resolve(m.from), path.resolve(m.to)]));
    // Told apart by identity, each table's library reference as the snapshot sees the library: a moved
    // file counts at its old place (the index lists it at its new one), so a name it shared or stops
    // sharing there is qualified as the plan reads it.
    // Which files win is decided as before the move too: a file moved onto an identity another layer's
    // file has must not hide that file from the plan (whose refusal names it), nor be hidden by it.
    const asBefore = moved.length > 0 ? this.winnersAsBefore(wasAt) : undefined;
    const movedRefs = asBefore ? this.libraryRefsAsBefore(asBefore) : undefined;
    for (const entry of this.listTableFiles()) {
      const was = wasAt.get(path.resolve(entry.filePath));
      files.add(this.semanticRelative(was ?? entry.filePath));
      if (asBefore ? !asBefore.has(path.resolve(entry.filePath)) : entry.shadowedBy) continue;
      // A moved table file is read from its new place, as its old file name and folder.
      const tree = was !== undefined ? dbmlTreePathOf(this.semanticRelative(was)) : undefined;
      const folder = tree?.kind === 'table' && tree.schema !== undefined ? tree.schema : entry.folder;
      const layer = tree?.kind === 'table' ? tree.layer : entry.layer;
      let model: SemanticTable | null = null;
      let reference: string | undefined;
      let alias: string | undefined;
      try {
        if (entry.storage === 'dbml') {
          const movedText = was !== undefined ? read(entry.filePath) : null;
          const reading = was === undefined
            ? this.readDbmlTableFile(entry.filePath)
            : movedText === null ? null : parseTableDbml(movedText.replace(/^\uFEFF/, ''), dbmlStem(path.basename(was)));
          if (reading?.ok) {
            model = reading.table;
            reference = reading.declaredReference;
            alias = reading.alias;
          }
        } else {
          model = this.readTableFile(entry.filePath, entry.name, { clone: false });
        }
      } catch {
        model = null;
      }
      const name = model?.name ?? tree?.name ?? entry.name;
      const columns = (model?.columns ?? []).map((c) => c.name);
      // A DBML table its file does not declare (it does not read) is spelled as its writer would: `<schema>.<name>`.
      const dbmlTree = entry.storage === 'dbml' && layer !== undefined;
      const fallbackReference = dbmlTree ? `${dbmlName(folder)}.${dbmlName(name)}` : dbmlName(name);
      // Told apart by identity, a name tables in two schema folders share is keyed by each one's library reference.
      const ref = movedRefs ? movedRefs.get(path.resolve(entry.filePath)) : this.qualifiedLibraryRefAt(entry.filePath);
      tables.set((ref ?? name).toLowerCase(), {
        name,
        reference: reference ?? fallbackReference,
        path: this.semanticRelative(was ?? entry.filePath),
        storage: entry.storage,
        folder,
        ...(dbmlTree ? { layer, schema: folder } : {}),
        columns,
        primaryKey: (model?.columns ?? []).filter((c) => c.isPrimaryKey).map((c) => c.name),
        ...(alias !== undefined ? { dbmlAlias: alias } : {}),
        ...(ref !== undefined ? { ref } : {}),
      });
    }
    const relationshipsFiles = new Map<string, DbmlRelationshipsReading>();
    for (const filePath of this.listRelationshipsFiles()) {
      const reading = this.readRelationshipsFile(filePath);
      if (reading === null) continue;
      const rel = this.semanticRelative(wasAt.get(path.resolve(filePath)) ?? filePath);
      relationshipsFiles.set(rel, reading);
      files.add(rel);
    }
    return {
      semanticDir: this.semanticRoot,
      tables,
      // The library tells tables apart by identity: two schema folders may each hold a table of one name.
      schemaScopedNames: true,
      relationshipsFiles,
      files,
      readText: (rel) => {
        const filePath = path.resolve(this.semanticAbsolute(rel));
        const text = nowAt.has(filePath) ? read(nowAt.get(filePath)!) : wasAt.has(filePath) ? null : read(filePath);
        return text === null ? null : text.replace(/^\uFEFF/, '');
      },
      schemaAsListed: (layer, schema) => this.schemaAsListed(layer, schema),
    };
  }

  /**
   * The library's winners as they were before an Explorer move, by absolute
   * path (where each is now), with the files in `wasAt` (now → before)
   * counted at their old place: its name and schema folder there. A DBML
   * file wins unless one listed before it had the same identity there, or a
   * YAML table its name (the index's rule told apart by identity), so a move onto
   * an identity another layer's file has hides neither file from the plan.
   */
  private winnersAsBefore(wasAt: ReadonlyMap<string, string>): Map<string, { name: string; schema: string }> {
    const out = new Map<string, { name: string; schema: string }>();
    const keys = new Set<string>();
    const yamlNames = new Set<string>();
    for (const e of this.listTableFiles()) {
      const filePath = path.resolve(e.filePath);
      const was = wasAt.get(filePath);
      const tree = was !== undefined ? dbmlTreePathOf(this.semanticRelative(was)) : undefined;
      const name = tree?.kind === 'table' ? tree.name : e.name;
      const schema = e.storage === 'dbml' ? (tree?.kind === 'table' && tree.schema !== undefined ? tree.schema : e.folder) : '';
      // A YAML table never moves with the Explorer's DBML moves: the index's own answer stands.
      if (e.storage === 'yaml') {
        if (e.shadowedBy) continue;
        yamlNames.add(name.toLowerCase());
        out.set(filePath, { name, schema });
        continue;
      }
      const key = tableIdKey({ schema, name });
      if (keys.has(key) || yamlNames.has(name.toLowerCase())) continue;
      keys.add(key);
      out.set(filePath, { name, schema });
    }
    return out;
  }

  /**
   * Each table's library reference where it differs from its name
   * (`<schema folder>.<name>`, where another table shares the name), by
   * absolute path, over the winners as they were before an Explorer move
   * ({@link winnersAsBefore}): {@link dbmlSnapshot}'s view of the move.
   */
  private libraryRefsAsBefore(winners: ReadonlyMap<string, { name: string; schema: string }>): Map<string, string> {
    const rows = [...winners].map(([filePath, { name, schema }]) => ({ filePath, name, schema }));
    const schemasOf = new Map<string, Set<string>>();
    for (const r of rows) {
      const schemas = schemasOf.get(r.name.toLowerCase()) ?? new Set<string>();
      schemasOf.set(r.name.toLowerCase(), schemas);
      schemas.add(r.schema.toLowerCase());
    }
    const out = new Map<string, string>();
    for (const r of rows) if (r.schema !== '' && (schemasOf.get(r.name.toLowerCase())?.size ?? 0) > 1) out.set(r.filePath, qualifiedRef(r.schema, r.name));
    return out;
  }

  /**
   * The table file writes for `ops` (§5.1), with absolute paths: YAML tables
   * as today (`serializeTable`, in place), DBML tables through
   * `planDbmlLibraryWrites`. A new table is DBML when `options.dbml` (it is
   * added through a DBML diagram, D20), else YAML. `plan` is set whenever a
   * DBML table is written, or `options.dbml` asks for the DBML resolver.
   *
   * `home` is where a new table goes: a DBML diagram's `{ layer, schema }`,
   * or a layer folder's name (a YAML table's library folder; for a DBML
   * table the layer, its name as the schema). Without one a new DBML table
   * goes to {@link defaultDbmlHome}. `options.schemaFromSource` (Import):
   * a new DBML table keeps its own `schema` as its schema folder (§2.4).
   */
  planTableWrites(
    ops: TableFileOps | undefined,
    home?: DbmlTableHome | string,
    options: { dbml?: boolean; readText?: (filePath: string) => string | null; schemaFromSource?: boolean } = {},
  ): { writes: FileWrite[]; plan?: DbmlLibraryWritePlan } {
    // A table named by a name tables in two schema folders share is refused before anything is planned.
    this.refuseAmbiguousOps(ops);
    const layerFolder = typeof home === 'string' ? home : home?.layer;
    const writes: FileWrite[] = [];
    const dbmlOps: DbmlLibraryOps = { save: [], delete: [] };
    const storageOf = (table: TableId | string): 'yaml' | 'dbml' | undefined => this.tableStorage(table);
    for (const name of ops?.delete ?? []) {
      if (storageOf(name) === 'dbml') {
        dbmlOps.delete!.push(name);
        continue;
      }
      // A YAML table's identity is its name (schema ''); a DBML identity no table has deletes nothing.
      const yamlName = typeof name === 'string' ? name : name.schema === '' ? name.name : undefined;
      if (yamlName === undefined || !this.tableExists(yamlName)) continue;
      writes.push({ kind: 'delete', path: this.tablePath(yamlName) });
    }
    for (const save of ops?.save ?? []) {
      const { model, fromName } = save;
      // A new table is DBML when it joins a DBML diagram (D20), or when the
      // project writes DBML (§3.2); an existing one keeps its format.
      const existing = save.create ? undefined : storageOf(save.from ?? fromName ?? model.name);
      // `create` only says the table is new: where it is written is decided as for any new table.
      const storage = existing ?? (options.dbml || this.writesDbml() ? 'dbml' : 'yaml');
      if (storage === 'dbml') {
        dbmlOps.save!.push(save);
        continue;
      }
      this.refuseYamlRelationshipsToSharedNames(model, fromName);
      // A renamed file stays in its own library and folder (#182).
      const renamed = fromName !== undefined && fromName !== model.name;
      const modelPath = renamed ? this.renamedTablePath(fromName, model.name) : this.tablePath(model.name, layerFolder);
      const { configuredSchema: _transient, ...yamlModel } = model;
      const text = this.serializeTable(yamlModel, fromName);
      writes.push(this.tableExists(model.name) ? { kind: 'replace', path: modelPath, text } : { kind: 'create', path: modelPath, text });
    }
    const anyDbml = dbmlOps.save!.length > 0 || dbmlOps.delete!.length > 0 || (ops?.qualify?.length ?? 0) > 0;
    if (!anyDbml && !options.dbml) return { writes };
    const plan = planDbmlLibraryWrites(this.dbmlSnapshot(options.readText), {
      ...dbmlOps,
      ...(ops?.qualify && ops.qualify.length > 0 ? { qualify: ops.qualify, ...(ops.qualifyEnds ? { qualifyEnds: ops.qualifyEnds } : {}) } : {}),
      newTableHome: this.dbmlHomeOf(home),
      ...(options.schemaFromSource ? { schemaFromSource: true } : {}),
      ...(ops?.newRefFile ? { newRefFile: ops.newRefFile } : {}),
    });
    for (const w of plan.writes) writes.push({ ...w, path: this.semanticAbsolute(w.path) } as FileWrite);
    return { writes, plan };
  }

  /**
   * The Ref ends Qualify (`qualify`) cannot re-spell without being told which
   * table each means: both tables a `use` spelling names have the end's
   * columns (`decideSharedSpellingEnds`). Empty when the columns decide every one.
   */
  sharedSpellingEndsToDecide(qualify: readonly TableId[], readText?: (filePath: string) => string | null): SharedSpellingEnd[] {
    if (qualify.length === 0) return [];
    return decideSharedSpellingEnds(this.dbmlSnapshot(readText), qualify).undecided;
  }

  /**
   * Where a new DBML table goes when nothing names a layer (§2.4 step 2):
   * the {@link defaultDbmlLayer}, its name as the schema (as its `tables/`
   * lists it).
   */
  defaultDbmlHome(): DbmlTableHome {
    const layer = this.defaultDbmlLayer();
    return { layer, schema: this.schemaAsListed(layer, layer) };
  }

  /**
   * A new DBML table's home from what a caller gives: a `{ layer, schema }`
   * as it is; a layer folder's name when it is a DBML layer name (the
   * schema is the layer's name, as its `tables/` lists it); else the
   * {@link defaultDbmlHome}. `groupsByFolder` is never consulted: in the
   * layer-first tree a table always sits in a layer.
   */
  dbmlHomeOf(home: DbmlTableHome | string | undefined): DbmlTableHome {
    if (home !== undefined && typeof home !== 'string') return home;
    if (home !== undefined && isDbmlLayerName(home)) return { layer: home, schema: this.schemaAsListed(home, home) };
    return this.defaultDbmlHome();
  }

  /**
   * `planDbmlLibraryWrites` over this library for any ops (moves included),
   * with absolute paths: Organise Table Library's moves (§5.7). `moved`: as
   * {@link dbmlSnapshot}'s (an Explorer move, planned from the old places).
   */
  planDbmlLibraryOps(
    ops: DbmlLibraryOps,
    readText?: (filePath: string) => string | null,
    moved: ReadonlyArray<{ from: string; to: string }> = [],
  ): { writes: FileWrite[]; plan: DbmlLibraryWritePlan } {
    // A table named by a name tables in two schema folders share is refused before anything is planned.
    this.refuseAmbiguousOps(ops);
    const plan = planDbmlLibraryWrites(this.dbmlSnapshot(readText, moved), ops);
    return { writes: plan.writes.map((w) => ({ ...w, path: this.semanticAbsolute(w.path) }) as FileWrite), plan };
  }

  /**
   * Every DBML diagram of the project (`<layer>/diagrams/*.dbml` of every
   * DBML layer folder), absolute, in path byte order.
   */
  listDbmlDiagrams(): string[] {
    const out: string[] = [];
    let layers: fs.Dirent[];
    try {
      layers = fs.readdirSync(this.semanticRoot, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const layer of layers) {
      if (!layer.isDirectory() || !isDbmlLayerName(layer.name)) continue;
      let names: string[];
      try {
        names = fs.readdirSync(path.join(this.semanticRoot, layer.name, DIAGRAMS_DIR));
      } catch {
        continue;
      }
      for (const name of names) {
        const rel = `${layer.name}/${DIAGRAMS_DIR}/${name}`;
        if (classifySemanticFile(rel, { tablesDirIsLayer: false }).kind === 'diagram') out.push(this.semanticAbsolute(rel));
      }
    }
    return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /**
   * Plan one batch of DBML library ops outside the editor (§2.6): the
   * library plan once, then ONE settle over every DBML diagram (none when
   * the plan changes no path, creates no table, re-qualifies nothing and
   * moves no Ref pair). Throws a refusal before anything is written,
   * including {@link UnsavedFilesRefused} when a write would land on a
   * file `dirtyFiles` reports as having unsaved changes. Absolute paths.
   */
  planDbmlBatch(input: {
    ops: DbmlLibraryOps;
    dirtyFiles?: (paths: readonly string[]) => readonly string[];
    readText?: (filePath: string) => string | null;
    /** Diagrams the caller writes itself (absolute): left out of the settle. */
    exceptDiagrams?: readonly string[];
    /**
     * More files the caller writes in the same batch, from the plan (a new
     * diagram and its README: `writeNewSubjectArea`), absolute: checked for
     * unsaved edits with the rest.
     */
    extraWrites?: (plan: DbmlLibraryWritePlan) => FileWrite[];
  }): { writes: FileWrite[]; plan: DbmlLibraryWritePlan } {
    // A table named by a name tables in two schema folders share is refused before anything is planned.
    this.refuseAmbiguousOps(input.ops);
    const plan = planDbmlLibraryWrites(this.dbmlSnapshot(input.readText), input.ops);
    const writes = plan.writes.map((w) => ({ ...w, path: this.semanticAbsolute(w.path) }) as FileWrite);
    if (input.extraWrites) writes.push(...input.extraWrites(plan));
    // §2.6 step 0: an edit that changes no path and no Ref pair settles nothing (no listing, no reads).
    const settles = plan.pathChanged.size > 0 || plan.createdTables.length > 0 || plan.requalified.size > 0 || plan.changedPairs.size > 0;
    if (settles) {
      const except = new Set((input.exceptDiagrams ?? []).map((p) => path.resolve(p)));
      const readText = input.readText ?? ((filePath: string): string | null => {
        try {
          return fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
        } catch {
          return null;
        }
      });
      const diagrams = this.listDbmlDiagrams().filter((d) => !except.has(path.resolve(d)));
      writes.push(...settleDbmlDiagramWrites({ semanticRoot: this.semanticRoot, diagrams, plan, readText }));
    }
    const dirty = input.dirtyFiles?.(writes.map((w) => w.path)) ?? [];
    if (dirty.length > 0) throw new UnsavedFilesRefused(dirty);
    return { writes, plan };
  }

  /**
   * {@link planDbmlBatch}, then the writes straight to disk, all or nothing
   * (`writeFilesWithRollback`, creates in the tree's order), recording own
   * writes, dropping what is cached for the files written, and priming the
   * relationships cache with each written relationships file's reading
   * (§2.4 step 9), so the next snapshot reads none of them again. Returns
   * the plan, the writes and each written file's text before (null: it was
   * not there), for a caller that must put them back later.
   */
  applyDbmlBatch(input: {
    ops: DbmlLibraryOps;
    dirtyFiles?: (paths: readonly string[]) => readonly string[];
    readText?: (filePath: string) => string | null;
    exceptDiagrams?: readonly string[];
    extraWrites?: (plan: DbmlLibraryWritePlan) => FileWrite[];
    /** The file operations (a test makes one fail). */
    io?: FileWriteIo;
  }): { plan: DbmlLibraryWritePlan; writes: FileWrite[]; before: Map<string, string | null> } {
    const { writes, plan } = this.planDbmlBatch(input);
    const before = new Map<string, string | null>();
    for (const w of writes) {
      if (before.has(w.path)) continue;
      try {
        before.set(w.path, fs.readFileSync(w.path, 'utf-8'));
      } catch {
        before.set(w.path, null);
      }
    }
    if (writes.length === 0) return { plan, writes, before };
    try {
      writeFilesWithRollback(writes, {
        semanticRoot: this.semanticRoot,
        ...(input.io ? { io: input.io } : {}),
        onWritten: (filePath, kind) => {
          if (kind === 'delete') this.ownWriteTracker.recordDelete(filePath);
          else this.ownWriteTracker.recordWrite(filePath);
        },
      });
    } finally {
      this.invalidatePaths(writes.map((w) => w.path));
    }
    this.primeRelationships(writes);
    return { plan, writes, before };
  }

  /**
   * Cache the reading of each relationships file among `filePaths`
   * (absolute; anything else is skipped), read from disk now and keyed by
   * its signature (§2.4 step 9): the editor calls it once an edit's files
   * are saved, so the next snapshot reads none of them again. A file that
   * is gone or does not read is left uncached.
   */
  primeRelationshipsFiles(filePaths: Iterable<string>): void {
    for (const filePath of filePaths) {
      if (this.classifyLibraryFile(path.resolve(filePath)).kind !== 'relationships') continue;
      const signature = fileSignature(filePath);
      if (signature === null) continue;
      // Already read as it is now (the parse pool read it after the save, #397): nothing to parse again.
      if (this.relationshipsCache.get(filePath)?.signature === signature) {
        this.noteChanged(path.resolve(filePath));
        continue;
      }
      let text: string;
      try {
        text = fs.readFileSync(filePath, 'utf-8');
      } catch {
        continue;
      }
      this.relationshipsCache.set(filePath, { signature, reading: readRelationshipsDbml(text) });
      // A reading newer than any planned before now: one of those arriving later is refused.
      this.noteChanged(path.resolve(filePath));
      this.onRelationshipsRead?.(filePath);
    }
  }

  /**
   * Cache the reading of each relationships file `writes` created or
   * replaced, keyed by its signature on disk now (§2.4 step 9).
   */
  private primeRelationships(writes: readonly FileWrite[]): void {
    for (const w of writes) {
      if (w.kind === 'delete') continue;
      if (this.classifyLibraryFile(path.resolve(w.path)).kind !== 'relationships') continue;
      const signature = fileSignature(w.path);
      if (signature === null) continue;
      this.relationshipsCache.set(w.path, { signature, reading: readRelationshipsDbml(w.text) });
      this.noteChanged(path.resolve(w.path));
      this.onRelationshipsRead?.(w.path);
    }
  }

  // -------------------------------------------------------------------------
  // Read operations
  // -------------------------------------------------------------------------

  /**
   * Returns the path to the logical-models directory.
   */
  getTablesDir(): string {
    return this.tablesDir;
  }

  /**
   * Whether the project has a table library folder: `logical-models/`, v6's
   * `tables/` (#182) when it is not a layer folder, or a DBML layer's
   * `tables/` (`<layer>/tables/`).
   */
  dirExists(): boolean {
    const index = this.index.get();
    return index.v5Exists || (index.v6Exists && !index.v6IsLayer) || index.dbmlLayers.some((l) => l.hasTables);
  }

  /**
   * Ensure the logical-models directory exists, creating it if necessary.
   * Pass a model file path (from {@link tablePath}) to create its layer
   * folder as well; a path outside the library is refused. A file of the
   * DBML tree creates its `<layer>/tables/<schema>/` or
   * `<layer>/relationships/` folder.
   */
  ensureDir(forFile?: string): void {
    const inside = (root: string, dir: string): boolean => {
      const rel = path.relative(root, dir);
      return !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    const target = forFile === undefined ? undefined : path.dirname(path.resolve(forFile));
    if (target !== undefined && this.isDbmlTreeDir(target)) {
      if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
      return;
    }
    // Either library (#182): a v6 project's files are created in `tables/`.
    const root = [this.tablesDir, this.v6TablesDir].map((d) => path.resolve(d)).find((d) => target !== undefined && inside(d, target))
      ?? path.resolve(this.newTablesDir());
    const dir = target ?? root;
    if (!inside(root, dir)) {
      throw new Error(`Refusing to create ${dir}: outside the Table Library.`);
    }
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  /** Whether `dir` (absolute) is a folder of the DBML tree: `<layer>/tables/<schema>` or `<layer>/relationships`. */
  private isDbmlTreeDir(dir: string): boolean {
    const rel = path.relative(path.resolve(this.semanticRoot), dir);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const segments = rel.split(path.sep);
    if (!isDbmlLayerName(segments[0])) return false;
    return (segments.length === 3 && segments[1] === TABLES_DIR && isLibraryFolderName(segments[2]))
      || (segments.length === 2 && segments[1] === RELATIONSHIPS_DIR);
  }

  /**
   * The layer a new DBML table goes to when no diagram gives one (§2.4): the
   * first layer `layers.json` lists, else the first DBML layer folder on
   * disk (sorted), else `main`.
   */
  defaultDbmlLayer(): string {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(this.semanticRoot, LAYERS_CONFIG_FILE), 'utf-8')) as { layers?: unknown };
      if (Array.isArray(config.layers)) {
        for (const l of config.layers) {
          const id = !!l && typeof l === 'object' ? (l as { id?: unknown }).id : undefined;
          if (typeof id === 'string' && isDbmlLayerName(id)) return id;
        }
      }
    } catch {
      // No (readable) layers.json: the folders decide.
    }
    return this.index.get().dbmlLayers[0]?.layer ?? 'main';
  }

  /**
   * Every DBML layer folder of the semantic dir with its schema folders
   * (`<layer>/tables/<schema>/`, empty ones too), layers and schemas sorted:
   * the destinations Move Table offers.
   */
  listDbmlLayerFolders(): ReadonlyArray<{ layer: string; schemas: readonly string[] }> {
    return this.index.get().dbmlLayers.map((l) => ({ layer: l.layer, schemas: l.schemas }));
  }

  /** Whether `<layer>/tables/` already holds a schema folder spelled exactly `schema`. */
  listsSchemaFolder(layer: string, schema: string): boolean {
    return (this.index.get().dbmlLayers.find((l) => l.layer === layer)?.schemas ?? []).includes(schema);
  }

  /**
   * `schema` as `<layer>/tables/` lists it (§1.2 One spelling): an existing
   * schema folder that matches case-insensitively wins, else `schema` itself.
   */
  schemaAsListed(layer: string, schema: string): string {
    const listed = this.index.get().dbmlLayers.find((l) => l.layer === layer)?.schemas ?? [];
    return listed.find((s) => s === schema) ?? listed.find((s) => s.toLowerCase() === schema.toLowerCase()) ?? schema;
  }

  /**
   * Resolve a model name to its file path without throwing.
   *
   * Read paths must degrade rather than fail: a hand-edited or AI-written
   * domain file can reference a name that is not path-safe, and one bad entry
   * must show as one broken-reference node, not take down the whole canvas.
   * Write paths keep using {@link tablePath}, which throws.
   */
  resolveTablePath(name: string): string | null {
    try {
      return this.tablePath(name);
    } catch (err) {
      log.warn(`[LogicalModelService] Unsafe model name: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Check if a model file exists. An unsafe name has no file (and is never
   * looked up on disk), so this returns false rather than throwing.
   */
  tableExists(name: string): boolean {
    const filePath = this.resolveTablePath(name);
    return filePath !== null && fs.existsSync(filePath);
  }

  /**
   * The library's spelling of a model whose name matches `name` ignoring
   * case, or null when there is none. {@link tableExists} asks the file
   * system, which ignores case on macOS/Windows but not on Linux; this lists
   * the files, so `dimdate.yml` blocks a new `DimDate` on every platform —
   * the two would be one file on a teammate's Mac and one table in dbt.
   */
  findTableNameIgnoringCase(name: string): string | null {
    if (typeof name !== 'string') return null;
    return this.index.get().firstNameByKey.get(name.trim().toLowerCase()) ?? null;
  }

  /**
   * The table file a DBML table called `name` in the schema folder `schema`
   * would clash with, or undefined (both compared without case): a table of
   * that identity in any layer (the same schema folder and name: DBML cannot
   * tell them apart), or a YAML table of that name (a YAML table's name is
   * unique across the project). A table of that name in another schema
   * folder is another table and no clash. The first in index order.
   */
  tableTakingName(name: string, schema: string): TableFileEntry | undefined {
    if (typeof name !== 'string') return undefined;
    const key = name.trim().toLowerCase();
    return this.index.get().entries.find((e) => e.name.toLowerCase() === key
      && (e.storage !== 'dbml' || e.layer === undefined || e.folder.toLowerCase() === schema.toLowerCase()));
  }

  /**
   * Read a single model from its YAML file.
   * Returns null if the name is not path-safe, or the file doesn't exist or is
   * invalid — callers render a broken-reference placeholder for null.
   */
  getTable(table: TableId | string): SemanticTable | null {
    // One look at the listing for the table's file, its library reference and its relationships' tables.
    return this.index.withSnapshot(() => this.getTableNow(table));
  }

  private getTableNow(table: TableId | string): SemanticTable | null {
    const filePath = this.fileOfTable(table, (n) => this.resolveTablePath(n));
    if (filePath === null) {
      return null;
    }
    const name = this.nameOfTable(table);
    try {
      const model = this.readTableEntry(filePath, name);
      const warning = model ? tableLoadWarningOf(model) : undefined;
      if (warning) {
        this.recordFailure(filePath, duplicateKeyFileError(name, filePath, warning), null);
      } else {
        this.failedPaths.delete(filePath);
      }
      return model;
    } catch (err) {
      this.recordFailure(filePath, this.describeFileError(name, filePath, err), err);
      return null;
    }
  }

  /**
   * {@link describeTableFileError}, with the schema folder of a `.dbml` file
   * that declares no Table yet (#416), so its message names the Table to write,
   * and with the name the Table has when it is not its file's (#489).
   */
  private describeFileError(name: string, filePath: string, err: unknown): TableFileError {
    const error = describeTableFileError(name, filePath, err);
    if (error.code === 'structure:nameMismatch' && !error.mergeConflict) {
      const declared = this.declaredTableName(filePath);
      return declared !== undefined ? { ...error, declared } : error;
    }
    if (!error.noTable) return error;
    const schema = dbmlTreePathOf(this.semanticRelative(filePath))?.schema;
    return schema !== undefined ? { ...error, schema } : error;
  }

  /** The one Table's name in the `.dbml` file at `filePath`, or undefined when a file of that name would not hold it either. */
  private declaredTableName(filePath: string): string | undefined {
    try {
      const text = fs.readFileSync(filePath, 'utf-8');
      const tables = outlineDbmlFile(text, path.basename(filePath)).tables ?? [];
      if (tables.length !== 1) return undefined;
      const reading = readTableDbmlText(text, tables[0], undefined);
      return !reading.ok && reading.error.code === 'structure:nameMismatch' ? undefined : tables[0];
    } catch {
      return undefined;
    }
  }

  /** Remember why `filePath` is broken, and report it once per session. */
  private recordFailure(filePath: string, error: TableFileError, cause: unknown): void {
    // Once per broken file, not once per canvas refresh that re-reads it
    // (nor for getTableFileError's own re-read).
    const known = this.failedPaths.has(filePath);
    this.failedPaths.set(filePath, error);
    if (!known) {
      // Where, for the log reader: the file and, when the parser said, its line.
      const where = `${filePath}${error.line !== undefined ? `:${error.line}${error.column !== undefined ? `:${error.column}` : ''}` : ''}`;
      if (error.readable) {
        log.warn(`[LogicalModelService] ${where}: Model "${error.name}": ${error.message}`);
      } else {
        log.error(`[LogicalModelService] ${where}: Failed to read model "${error.name}":`, cause);
      }
      if (!this.reportedPaths.has(filePath)) {
        this.reportedPaths.add(filePath);
        this.onParseFailure?.(error);
      }
    }
  }

  /**
   * Why `name`'s file could not be read (or, with `readable`, what is wrong in
   * a file that was read), or null when it reads cleanly, is
   * missing, or its name is unsafe. Reads the file (through the cache), so the
   * answer is current — a file fixed since the last read reports null.
   */
  getTableFileError(table: TableId | string): TableFileError | null {
    const filePath = this.fileOfTable(table, (n) => this.resolveTablePath(n));
    return filePath === null ? null : this.getTableFileErrorAt(filePath, this.nameOfTable(table));
  }

  /**
   * {@link getTableFileError} for the table file `filePath` (absolute) a
   * diagram's member was read from, whatever table the library would pick
   * for its name `name` (two schema folders may each hold one).
   */
  getTableFileErrorAt(filePath: string, name: string): TableFileError | null {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    // getTable's bookkeeping without its copy and relationships: only the
    // file's own reading decides whether it is broken.
    try {
      let model: SemanticTable | null;
      if (isDbmlFile(filePath)) {
        const reading = this.readDbmlTableFile(filePath);
        if (reading !== null && !reading.ok) throw dbmlReadingError(reading.error);
        model = reading?.ok ? reading.table : null;
      } else {
        model = this.readTableFile(filePath, name, { clone: false });
      }
      const warning = model ? tableLoadWarningOf(model) : undefined;
      if (warning) {
        this.recordFailure(filePath, duplicateKeyFileError(name, filePath, warning), null);
      } else {
        this.failedPaths.delete(filePath);
      }
    } catch (err) {
      this.recordFailure(filePath, this.describeFileError(name, filePath, err), err);
    }
    return this.failedPaths.get(filePath) ?? null;
  }

  /**
   * {@link getTableFileError} when the file has already been read in its
   * current version (the answer then costs a stat and the cache), else
   * undefined: the Table Library shows a large library at once and reads
   * the files it has not read yet afterwards, in the background.
   */
  peekTableFileError(table: TableId | string): TableFileError | null | undefined {
    const filePath = this.fileOfTable(table, (n) => this.resolveTablePath(n));
    if (filePath === null) return null;
    const signature = fileSignature(filePath);
    if (signature === null) return null;
    const read = isDbmlFile(filePath)
      ? this.dbmlCache.get(filePath)?.signature === signature
      : this.yamlReadSignatures.get(filePath) === signature;
    return read ? this.getTableFileError(table) : undefined;
  }

  /**
   * A table's warehouse name (`alias`) and `meta`, from the reading of its
   * file already cached in the file's current version: no read, no copy and
   * no relationships attached, so a tree render can ask for every table.
   * Undefined when the file has not been read in this version, did not read
   * as a table, or is gone. `meta` is the cached object: read it, never change it.
   */
  peekTableSummary(name: TableId | string): TableSummary | undefined {
    const table = this.peekCachedTable(name);
    if (!table) return undefined;
    return {
      ...(table.alias ? { alias: table.alias } : {}),
      ...(table.meta ? { meta: table.meta } : {}),
    };
  }

  /**
   * What the sidebar's filter searches in a table beyond its summary — its
   * description, role, schema and column names — from the same cached
   * reading as {@link peekTableSummary}: never a read. Undefined while the
   * file has not been read in its current version.
   */
  peekTableSearchFacts(name: TableId | string): TableSearchFacts | undefined {
    const table = this.peekCachedTable(name);
    if (!table) return undefined;
    const columns = (table.columns ?? []).map((c) => (typeof c.name === 'string' ? c.name : '')).filter((c) => c !== '');
    return {
      ...(typeof table.description === 'string' && table.description.trim() !== '' ? { description: table.description } : {}),
      ...(typeof table.modelRole === 'string' && (table.modelRole as string) !== '' ? { role: table.modelRole } : {}),
      ...(typeof table.schema === 'string' && table.schema !== '' ? { schema: table.schema } : {}),
      columns,
    };
  }

  /** The cached reading of `name`'s file in its current version (no read), or undefined. Read it, never change it. */
  private peekCachedTable(table: TableId | string): SemanticTable | undefined {
    const filePath = this.fileOfTable(table, (n) => this.resolveTablePath(n));
    if (filePath === null) return undefined;
    const signature = fileSignature(filePath);
    if (signature === null) return undefined;
    if (isDbmlFile(filePath)) {
      const cached = this.dbmlCache.get(filePath);
      if (cached?.signature !== signature || !cached.reading.ok) return undefined;
      return cached.reading.table;
    }
    const cached = this.cache.get(filePath);
    if (cached?.signature !== signature) return undefined;
    return cached.model;
  }

  /**
   * Every model file in the library: the top level first, then each
   * one-level sub-folder in alphabetical order, files sorted by name inside
   * each. A name that appears more than once is flagged `shadowedBy` on every
   * copy but the first (the one {@link findTableFile} resolves to).
   * Dot-folders, deeper nesting and symlinked folders are not scanned.
   */
  listTableFiles(): TableFileEntry[] {
    return [...this.index.get().entries];
  }

  /**
   * What a file in the library is, by the single classifier (D10, §3.5):
   * its path relative to the semantic dir, with `tables/` read as the
   * library (callers list `tables/` only while it is one).
   */
  private classifyLibraryFile(filePath: string): ReturnType<typeof classifySemanticFile> {
    return classifySemanticFile(path.relative(this.semanticRoot, filePath).split(path.sep).join('/'), { tablesDirIsLayer: false });
  }

  /**
   * One-level sub-folders of logical-models/ that are scanned for models,
   * sorted alphabetically. Dot-folders (`.git`, editor state) are skipped.
   */
  listFolders(): string[] {
    return [...this.index.get().v5Folders];
  }

  /** A library's folders, from the index (either library) or a listing. */
  private listFoldersOf(dir: string): string[] {
    const resolved = path.resolve(dir);
    if (resolved === path.resolve(this.tablesDir)) return this.listFolders();
    if (resolved === path.resolve(this.v6TablesDir)) return [...this.index.get().v6Folders];
    return foldersOf(listDir(dir));
  }

  /**
   * Read all model files from the logical-models directory (top level and
   * one folder down). A shadowed duplicate is skipped, and so are files that
   * fail to parse.
   */
  listTables(): SemanticTable[] {
    return this.listTablesWithFiles().map(({ model }) => model);
  }

  /**
   * {@link listTables}, each table with the listed entry of its file (its
   * schema folder and identity): two tables of one name in different schema
   * folders are told apart by it.
   */
  listTablesWithFiles(): Array<{ model: SemanticTable; entry: TableFileEntry }> {
    // One look at the listing for every table it reads.
    return this.index.withSnapshot(() => this.listTablesWithFilesNow());
  }

  private listTablesWithFilesNow(): Array<{ model: SemanticTable; entry: TableFileEntry }> {
    const out: Array<{ model: SemanticTable; entry: TableFileEntry }> = [];
    const dbmlModels: Array<{ model: SemanticTable; ref?: string }> = [];
    for (const entry of this.listTableFiles()) {
      if (entry.shadowedBy) continue;
      try {
        // The relationships are attached once below, not once per table.
        const model = this.readTableEntry(entry.filePath, entry.name, { relationships: false });
        if (model) {
          out.push({ model, entry });
          if (entry.storage === 'dbml') dbmlModels.push({ model, ref: this.qualifiedLibraryRefAt(entry.filePath) });
        }
      } catch {
        // Skip invalid files
      }
    }
    if (dbmlModels.length > 0) {
      const attachment = this.libraryAttachment();
      for (const { model, ref } of dbmlModels) this.attachOwned(model, attachment, ref);
    }
    return out;
  }

  /**
   * {@link listTablesWithFiles}, worked out a little at a time so the host is
   * never held for long: each relationships file read in a slice of its own
   * (one may be a large parse), the table files read (each a copy) in slices
   * of about `sliceMs`, and the library's relationships attached once, after
   * a pause. `pause` is awaited between slices (`yieldToEventLoop`). The
   * same tables, in the same order, with the same relationships as
   * {@link listTablesWithFiles}. Null when the library changed meanwhile (an
   * invalidation, or a library folder whose listing changed: a burst of files
   * changing on a branch switch): what it read is not one state of the
   * library, and it stops there rather than list the library again and attach
   * over a library still changing. For work whose
   * only use is a count (the telemetry survey), which can wait for a later
   * open.
   */
  async listTablesWithFilesSliced(pause: () => Promise<void>, sliceMs = 20): Promise<Array<{ model: SemanticTable; entry: TableFileEntry }> | null> {
    const invalidations = this.invalidations;
    const changed = (): boolean => this.invalidations !== invalidations || this.index.listingChanged();
    // One look at the listing, first: the slices below read files by path and never list the library
    // again, so a burst of file changes while they run (a branch switch) costs no listing per slice.
    const { relFiles, entries } = this.index.withSnapshot(() => ({
      relFiles: this.listRelationshipsFiles(),
      entries: this.listTableFiles().filter((e) => !e.shadowedBy)
        .map((entry) => ({ entry, ref: entry.storage === 'dbml' ? this.qualifiedLibraryRefAt(entry.filePath) : undefined })),
    }));
    for (const filePath of relFiles) {
      this.readRelationshipsFile(filePath);
      await pause();
      if (changed()) return null;
    }
    const out: Array<{ model: SemanticTable; entry: TableFileEntry }> = [];
    const dbmlModels: Array<{ model: SemanticTable; ref?: string }> = [];
    let next = 0;
    while (next < entries.length) {
      const started = Date.now();
      do {
        const { entry, ref } = entries[next++];
        try {
          const model = this.readTableEntry(entry.filePath, entry.name, { relationships: false });
          if (model) {
            out.push({ model, entry });
            if (entry.storage === 'dbml') dbmlModels.push({ model, ref });
          }
        } catch {
          // Skip invalid files, as listTablesWithFiles does
        }
      } while (next < entries.length && Date.now() - started < sliceMs);
      await pause();
      if (changed()) return null;
    }
    if (dbmlModels.length > 0) {
      const attachment = this.libraryAttachment();
      for (const { model, ref } of dbmlModels) this.attachOwned(model, attachment, ref);
    }
    return out;
  }

  /**
   * One string that changes whenever what {@link listTablesWithFiles} gives
   * may have changed: a table file read anew or dropped (the cache
   * generation, which a watcher's change moves too), a relationships file
   * changed, or a library folder listed differently. A few stats; nothing
   * read. Equal strings mean nothing was seen to change in between.
   */
  libraryStateKey(): string {
    return this.index.withSnapshot(() => {
      const relFiles = this.listRelationshipsFiles();
      return this.attachQuickKey(relFiles, this.libraryDirs());
    });
  }

  /**
   * What the Add Existing Table dialog shows of each table in the library
   * (shadowed copies skipped, as {@link listTables} skips them), without
   * attaching relationships or copying the cached tables. A file not read in
   * its current version is read now — unless more than `readAtMost` are
   * unread: then each of those is only its file name and path, `pending`, and
   * none is read, so a diagram on a large library opens without reading
   * every table file. A file that does not read is left out, as
   * {@link listTables} leaves it out.
   */
  tablePreviews(options: { readAtMost?: number } = {}): TablePreview[] {
    const entries = this.index.get().entries.filter((e) => !e.shadowedBy);
    const unread = new Set(entries.filter((e) => !this.isReadNow(e.filePath)));
    const readUnread = unread.size <= (options.readAtMost ?? Infinity);
    const previews: TablePreview[] = [];
    for (const entry of entries) {
      if (!readUnread && unread.has(entry)) {
        previews.push({ name: entry.name, filePath: entry.filePath, schema: '', description: '', columnCount: 0, pending: true });
        continue;
      }
      let model: SemanticTable | null = null;
      try {
        if (entry.storage === 'dbml') {
          const reading = this.readDbmlTableFile(entry.filePath);
          model = reading?.ok ? reading.table : null;
        } else {
          model = this.readTableFile(entry.filePath, entry.name, { clone: false });
        }
      } catch {
        model = null;
      }
      if (!model) continue;
      previews.push({
        name: model.name,
        filePath: entry.filePath,
        schema: model.schema ?? '',
        description: model.description ?? '',
        columnCount: (model.columns ?? []).length,
      });
    }
    return previews;
  }

  /**
   * How many table files have been read from disk so far (every cache miss,
   * whoever asked). Free to call: it touches no file. The difference across a
   * canvas load says whether that load read any (#333).
   */
  tableFileReads(): number {
    return this.tableFileReadCount;
  }

  /** The library's table files (shadowed copies skipped) not read in their current version. */
  unreadTableFiles(): TableFileEntry[] {
    return this.index.get().entries.filter((e) => !e.shadowedBy && !this.isReadNow(e.filePath));
  }

  /**
   * Read one table file into the cache, as a lookup would, without
   * relationships, a copy, or a report of a file that does not read (the
   * read that needs the table reports it). Never throws. For background
   * reads that make the next open of a diagram find its tables read.
   */
  warmTableFile(entry: Pick<TableFileEntry, 'filePath' | 'name' | 'storage'>): void {
    try {
      if (entry.storage === 'dbml') this.readDbmlTableFile(entry.filePath);
      else this.readTableFile(entry.filePath, entry.name, { clone: false });
    } catch {
      // Reported by the read that needs it.
    }
  }

  /**
   * Work out every relationship of the library once (`libraryAttachment`),
   * so the next edit of a table finds it worked out. Never throws.
   */
  warmLibraryAttachment(): void {
    try {
      if (this.index.get().entries.some((e) => e.storage === 'dbml')) this.libraryAttachment();
    } catch {
      // A relationships file that does not read is reported where it is used.
    }
  }

  /** Whether `filePath` was read (or found unreadable) in its current version. */
  private isReadNow(filePath: string): boolean {
    const signature = fileSignature(filePath);
    if (signature === null) return true;
    return isDbmlFile(filePath)
      ? this.dbmlCache.get(filePath)?.signature === signature
      : this.yamlReadSignatures.get(filePath) === signature;
  }

  /**
   * List model names (without reading full content), each once even when a
   * name is present in more than one folder.
   */
  listTableNames(): string[] {
    return this.listTableFiles().filter((e) => !e.shadowedBy).map((e) => e.name);
  }

  /**
   * Whether a model file that fails to parse still shows a non-empty
   * `relationships:` list, so a broken file cannot switch the project's
   * relationship mode (`usesLibraryRelationships`).
   */
  hasUnreadableRelationships(): boolean {
    // A relationships file that does not read holds Refs nobody can see (§4.3).
    if (this.listRelationshipsFiles().some((filePath) => this.readRelationshipsFile(filePath)?.readable === false)) return true;
    return this.listTableFiles().some((entry) => {
      // A `.dbml` table holds no relationships of its own (they are in relationships files).
      if (entry.shadowedBy || entry.storage === 'dbml') return false;
      try {
        this.readTableFile(entry.filePath, entry.name, { clone: false });
        return false;
      } catch {
        try { return RELATIONSHIPS_IN_TEXT.test(fs.readFileSync(entry.filePath, 'utf-8')); } catch { return false; }
      }
    });
  }

  /**
   * Whether new models should be created in layer folders. Folders are
   * opt-in per project: true once any model file lives in a LAYER folder
   * (someone ran "Organise Model Library by Layer", or organised by hand),
   * and for an empty library, which has no flat convention to keep. A flat
   * library stays flat — a new file in a folder would switch every teammate's
   * view to the grouped layout, and hide the model from anyone still on an
   * extension version that only reads the top level.
   *
   * `layerIds` (the layers in layers.json) keeps a hand-made folder such as
   * `Staging/` from counting as opting in. Without it any folder counts.
   */
  groupsByFolder(layerIds?: ReadonlySet<string>): boolean {
    // YAML libraries only: a DBML table always sits in a layer's schema folder, so its folder is no opt-in.
    const entries = this.listTableFiles().filter((e) => e.storage !== 'dbml');
    return entries.length === 0 ||
      entries.some((e) => e.folder !== '' && (layerIds === undefined || layerIds.has(e.folder)));
  }

  /**
   * The folder a model's file lives in: `''` for the top level, the folder
   * name for a file one level down, or null when there is no file.
   */
  tableFolder(table: TableId | string): string | null {
    const filePath = this.fileOfTable(table, (n) => this.findTableFile(n));
    if (filePath === null) return null;
    const dir = path.dirname(filePath);
    return dir === path.resolve(this.tablesDir) || dir === path.resolve(this.v6TablesDir) ? '' : path.basename(dir);
  }

  // -------------------------------------------------------------------------
  // Write operations
  // -------------------------------------------------------------------------

  /**
   * Save a model to its YAML file. Creates the file if it doesn't exist.
   *
   * When the file already exists it is edited in place: only the keys that
   * actually changed are touched, so comments, key order, unknown keys and
   * scalar styles that a user or AI agent put in the file survive UI edits.
   * (One caveat of the `yaml` Document API: folded `>` block scalars are
   * re-emitted on a single line — their value is unchanged.) A file that
   * fails to parse is rewritten from scratch.
   *
   * The write is atomic: content goes to a sibling temp file first and is then
   * renamed over the target, so a crash mid-write never leaves a truncated yml.
   *
   * Note: this bypasses VS Code's undo stack. Editor-driven mutations should
   * go through the SemanticEditorProvider's WorkspaceEdit path instead (which
   * uses `serializeTable()`), so the yml change is undoable together with the
   * domain change. Use this for non-editor callers (migration, seeding, CLI).
   */
  saveTable(model: DbmlDraftTable, folder?: string): void {
    this.refuseAmbiguousName(model.name);
    // A DBML table is spliced in place and its relationships placed by the
    // planner (§2.4); a new table in a project that writes DBML is created as
    // one (§3.2), in `<folder>/tables/<folder>/` when `folder` is a layer,
    // else in the default layer. A batch of one: one plan, one settle.
    if (this.writesTableAsDbml(model.name)) {
      this.applyDbmlBatch({ ops: { save: [{ model }], newTableHome: this.dbmlHomeOf(folder) } });
      return;
    }
    this.refuseYamlRelationshipsToSharedNames(model);
    const { configuredSchema: _transient, ...yamlModel } = model;
    model = yamlModel;
    const filePath = this.tablePath(model.name, folder);
    this.ensureDir(filePath);
    this.writeAtomic(filePath, this.renderTable(model, filePath));
  }

  /** Whether a save of `name` writes DBML: its file is `.dbml`, or it has none and the project writes DBML (§3.2). */
  writesTableAsDbml(name: string): boolean {
    const storage = this.tableStorage(name);
    return storage === 'dbml' || (storage === undefined && this.writesDbml());
  }

  /**
   * Serialize a model to the YAML text that `saveModel` would write, without
   * touching disk. Used by the editor to route yml writes through a
   * WorkspaceEdit so they share an undo step with the domain file change.
   * When the model file already exists on disk the text is produced by the
   * same in-place edit `saveModel` performs, so hand-written comments, key
   * order and unknown keys survive editor-driven saves too.
   *
   * `fromName` names the model file whose existing document supplies those
   * comments / key order / unknown keys. It exists for renames: the target
   * file does not exist yet, so without it the document would be regenerated
   * from scratch and everything hand-written in the old file would be lost.
   */
  serializeTable(model: SemanticTable, fromName?: string): string {
    return this.renderTable(model, this.tablePath(fromName ?? model.name));
  }

  /**
   * Like {@link serializeTable}, but the document that supplies comments, key
   * order and unknown keys is the file at `sourcePath`. Name lookups resolve to
   * the file that WINS a duplicated name, so the copy that is ignored can only
   * be addressed by its path.
   */
  serializeTableAt(model: SemanticTable, sourcePath: string): string {
    return this.renderTable(model, sourcePath);
  }

  /**
   * Produce the full YAML text for a model: the existing document at
   * `filePath` edited in place when it can be parsed, otherwise a fresh
   * document generated from the model. Line endings follow the file's own.
   */
  private renderTable(model: SemanticTable, filePath: string): string {
    // A `.dbml` table is never written as YAML: it is spliced by the DBML
    // writer (`planTableWrites`). Refused before anything is built.
    if (isDbmlFile(filePath)) throw new DbmlTableWriteRefused(undefined, filePath);
    const existing = this.loadEditableDocument(filePath);
    // A model read from a file with a key written twice is never written, even
    // when that key is `name:` and so points the write at another file (#164).
    const warning = tableLoadWarningOf(model);
    if (warning) {
      // No location: `loadEditableDocument` refuses `filePath` itself when it
      // holds the duplicate, so the warning's line is in another file (#189).
      throw new DuplicateKeyWriteRefused(
        `Can't change "${model.name}": ${warning.key ? `"${warning.key}"` : 'a key'} is written twice in one block of its table file ` +
          `(line ${warning.line}). Remove one copy, then try again.`,
      );
    }
    const doc = existing ?? new Document(this.tableToPlain(model));
    if (isMap(doc.contents)) {
      // A v6 file (#182) — in `tables/`, or using a v6 key — is edited under
      // the keys this service manages and written back in v6.
      const v6 = this.isTableNamingFile(filePath) || (existing !== null && usesTableNamingKeys(doc.contents));
      if (v6) renameNamingKeys(doc.contents, 'toV5', this.libraryRelativePath(filePath), filePath);
      this.applyTable(doc, doc.contents, model, filePath);
      if (v6) renameNamingKeys(doc.contents, 'toV6', this.libraryRelativePath(filePath), filePath);
    }
    return keepLineEndings(doc.toString(STRINGIFY_OPTIONS), this.readExisting(filePath));
  }

  /** The text of `filePath`, or undefined when there is none to read. */
  private readExisting(filePath: string): string | undefined {
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch {
      return undefined;
    }
  }

  /**
   * Atomically write `content` to `filePath` (temp file + rename), record it
   * as our own write so the logical-model watcher does not bounce it back as
   * an external change (which would trigger a second identical domainLoaded),
   * and drop what is cached for the path (the index too, when the file is new).
   */
  private writeAtomic(filePath: string, content: string): void {
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, content, 'utf-8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* temp file may not exist */ }
      throw err;
    }
    this.ownWriteTracker.recordWrite(filePath);
    // The watchers swallow our own writes, so the index is told here: on a
    // file system with whole-second times a create in the same second as the
    // last build leaves the directory's signature as it was.
    this.invalidatePaths([filePath]);
  }

  /**
   * Delete a model's YAML file.
   */
  deleteTable(table: TableId | string): void {
    this.refuseAmbiguousName(table);
    if (typeof table !== 'string') {
      // By identity: a DBML table's own file, never its namesake's (a YAML table is named by its name).
      if (this.tableStorage(table) === 'dbml') {
        this.applyDbmlBatch({ ops: this.dbmlDeleteCascadeOps([table]) });
        return;
      }
      if (this.tableStorage(table) === undefined) return;
    }
    const name = typeof table === 'string' ? table : table.name;
    const filePath = this.tablePath(name);
    if (isDbmlFile(filePath)) {
      // D16: the file, the Refs it owns and other DBML owners' Refs to it, in
      // one go. A YAML table's relationship to it stays in its yml, as a YAML
      // delete leaves it (the planner writes DBML tables only).
      this.applyDbmlBatch({ ops: this.dbmlDeleteCascadeOps([name]) });
      return;
    }
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      this.ownWriteTracker.recordDelete(filePath);
    }
    this.invalidatePaths([filePath]);
  }

  /**
   * The library half of Delete Table for DBML tables (D16), shared by the
   * canvas and every other caller so they cannot disagree: delete the
   * tables, and save each other DBML owner without its relationships to
   * them. The owners come from the relationships index (the Refs whose
   * other end is a deleted table), so only they are read. A YAML owner keeps
   * its relationship in its yml (the planner writes DBML tables only), as
   * deleting a YAML table leaves it today.
   */
  dbmlDeleteCascadeOps(tables: ReadonlyArray<TableId | string>): { delete: Array<TableId | string>; save: Array<{ model: SemanticTable; from?: TableId }> } {
    for (const table of tables) this.refuseAmbiguousName(table);
    // Each deleted table by its library reference, as the index names Ref ends and a model's
    // relationships name it: `<schema>.<name>` where two schema folders share its name.
    const refs = tables.map((t) => (typeof t === 'string' ? t : this.index.libraryRef(t) ?? t.name));
    const gone = new Set(refs.map((n) => n.toLowerCase()));
    const owners = new Set<string>();
    for (const ref of this.relationshipsIndex().refs) {
      if (gone.has(ref.target) && !gone.has(ref.owner)) owners.add(ref.owner);
    }
    const saves: Array<{ model: SemanticTable; from?: TableId }> = [];
    for (const label of [...owners].sort()) {
      // The index names an owner by its library reference: a name two schema folders share is
      // `<schema>.<name>`, which no file is named, so it is found by that reference and saved by
      // its identity, never by its name. A name only one table has is that table's name.
      const found = this.index.resolveLibraryRef(label);
      const owner: TableId | string = found.kind === 'found' && found.entry.name.toLowerCase() !== label.toLowerCase() ? tableIdOfEntry(found.entry) : label;
      if (this.tableStorage(owner) !== 'dbml') continue;
      const model = this.getTable(owner);
      if (!model) continue;
      let copy = model;
      for (const ref of refs) copy = dropRelationshipsTo([copy], ref)[0] ?? copy;
      if (copy !== model) saves.push({ model: copy, ...(typeof owner !== 'string' ? { from: owner } : {}) });
    }
    return { delete: [...tables], save: saves };
  }

  /**
   * Rename a model file and update the name field inside the YAML, carrying
   * the existing document (comments, key order, extra keys) across.
   * Throws if the target name already exists — a model file may be shared by
   * several domains, so it must never be silently overwritten. The renamed
   * file stays in the old file's folder.
   *
   * Like `saveModel`, this bypasses VS Code's undo stack, so it is for
   * non-editor callers. The editor renames through a WorkspaceEdit and gets
   * the same document carry-over via `serializeTable(model, fromName)`.
   */
  renameTable(table: TableId | string, newName: string): void {
    this.refuseAmbiguousName(table);
    const oldName = typeof table === 'string' ? table : table.name;
    const model = this.getTable(table);
    if (!model) {
      throw new Error(`Table "${oldName}" not found in the Table Library`);
    }
    if (newName !== oldName && this.tableExists(newName)) {
      throw new Error(`Table "${newName}" already exists in the Table Library`);
    }
    if (this.tableStorage(table) === 'dbml') {
      // The file is renamed with its Table name spliced; every Ref naming it is re-spelled (§4.6),
      // and, named by identity, only the Refs and `use` lines that name this table.
      this.applyDbmlBatch({ ops: { save: [{ model: { ...model, name: newName }, fromName: oldName, ...(typeof table !== 'string' ? { from: table } : {}) }] } });
      return;
    }
    // Carry the existing document (comments, key order, extra keys) across
    // to the new file rather than regenerating it from the parsed model.
    // The renamed file stays in the folder the old one was in.
    const oldPath = this.tablePath(oldName);
    const oldText = this.readExisting(oldPath);
    const doc = this.loadEditableDocument(oldPath);
    const target = this.renamedTablePath(oldName, newName);
    this.ensureDir(target);
    if (doc) {
      doc.set('name', newName);
      this.writeAtomic(target, keepLineEndings(doc.toString(STRINGIFY_OPTIONS), oldText));
    } else {
      // Regenerated, but with the old file's line endings.
      model.name = newName;
      this.writeAtomic(target, keepLineEndings(this.renderTable(model, target), oldText));
    }
    this.deleteTable(oldName);
  }

  // -------------------------------------------------------------------------
  // Seeding from manifest
  // -------------------------------------------------------------------------

  /**
   * Create a new logical model file seeded from manifest data.
   * Returns the created SemanticTable.
   * If the model file already exists, returns the existing model without overwriting.
   */
  createFromManifest(name: string, manifest: ManifestData, folder?: string): SemanticTable | null {
    if (this.tableExists(name)) {
      return this.getTable(name);
    }

    const manifestModel = manifest.models.get(name);
    if (!manifestModel) {
      return null;
    }

    const model = this.manifestToSemanticTable(manifestModel);
    this.saveTable(model, folder);
    return model;
  }

  /**
   * Create a new logical model file seeded from dbt .yml source data.
   * Returns true if the model was created, false if the yml model was not found.
   * If the model file already exists, returns true without overwriting.
   */
  createFromYml(name: string, ymlModel: YmlModelInfo, folder?: string): boolean {
    if (this.tableExists(name)) {
      return true;
    }

    this.saveTable(this.ymlToSemanticTable(ymlModel), folder);
    return true;
  }

  /**
   * Convert dbt .yml model info to a SemanticTable, without touching disk.
   * Used by `createFromYml` and by the editor, which seeds a new library file
   * through a WorkspaceEdit instead of writing it directly.
   */
  ymlToSemanticTable(ymlModel: YmlModelInfo): SemanticTable {
    const columns: ColumnDef[] = ymlModel.columns.map((col) => ({
      name: col.name,
      dataType: col.dataType ?? 'unknown',
      description: col.description ?? '',
    }));

    return {
      name: ymlModel.name,
      description: ymlModel.description,
      columns,
    };
  }

  // -------------------------------------------------------------------------
  // Conversion helpers
  // -------------------------------------------------------------------------

  /**
   * Convert manifest model info to a SemanticTable.
   * Columns get name, dataType, and description from manifest.
   * Design metadata (keys, SCD, etc.) are left unset for the user to fill in.
   */
  manifestToSemanticTable(manifestModel: ManifestModelInfo): SemanticTable {
    const columns: ColumnDef[] = manifestModel.columns.map((col) => ({
      name: col.name,
      dataType: col.data_type ?? 'unknown',
      description: col.description ?? '',
    }));

    return {
      name: manifestModel.name,
      schema: manifestModel.schema,
      description: manifestModel.description,
      columns,
    };
  }

  /**
   * Get the file path for a model: the file that already holds it (top level
   * first, then each folder alphabetically — see {@link findTableFile}), or,
   * when there is none, where a new one would be created — in
   * `logical-models/{folder}/` when `folder` is given and layer-shaped,
   * otherwise at the top level.
   *
   * The name is used verbatim as a file name, so anything that would resolve
   * outside `logical-models/` (path separators, `..`, absolute paths) is
   * rejected rather than silently written elsewhere in the workspace.
   */
  tablePath(name: string, folder?: string): string {
    return this.findTableFile(name) ?? this.newTablePath(name, folder);
  }

  /**
   * Where `fromName`'s file goes when it is renamed to `newName`: the same
   * library and folder (#182), so a rename in a mixed project never moves a
   * `logical-models/` file into `tables/`. Throws on an unsafe name.
   */
  renamedTablePath(fromName: string, newName: string): string {
    const from = this.findTableFile(fromName);
    if (from === null) return this.tablePath(newName);
    const existing = this.findTableFile(newName);
    if (existing !== null && path.resolve(existing) !== path.resolve(from)) return existing;
    const library = this.isTableNamingFile(from) ? this.v6TablesDir : this.tablesDir;
    return this.newTablePath(newName, this.tableFolder(fromName) || undefined, library);
  }

  /**
   * The path of the file that holds `name`, or null when no file does.
   * Throws on a name that is not path-safe (like {@link tablePath}).
   */
  findTableFile(name: string): string | null {
    // Throws on a name that is not path-safe.
    this.newTablePath(name, undefined, this.tablesDir);
    // §3.4's order, resolved from the directory listing (the index), never
    // with `existsSync` (which ignores case on macOS and Windows, so the
    // looked-up spelling would leak into paths): `logical-models/` top level
    // then folders, then `tables/` top level then folders, `.dbml` before
    // `.yml` in each. The listed file is returned (an exact spelling first,
    // then any case), so callers get the file's real name.
    return this.index.find(name);
  }

  /**
   * Where a new file for `name` goes. A `folder` that is neither layer-shaped
   * (see TABLE_FOLDER_PATTERN) nor an existing library folder is ignored and
   * the top level used instead. In a project that writes DBML (§3.2) the
   * file is `<layer>/tables/<schema>/<name>.dbml` (`dbmlTablePath`): `folder`
   * is the layer when it is a layer id, else {@link defaultDbmlLayer}, and
   * the schema is the layer's name as its `tables/` lists it.
   */
  private newTablePath(name: string, home?: string | DbmlTableHome, libraryDir?: string, configuredSchema?: string): string {
    if (typeof name !== 'string' || !name.trim() || name.includes('/') || name.includes('\\') || name.includes('..')) {
      throw new Error(`Invalid table name "${String(name)}": must not contain path separators.`);
    }
    // A renamed YAML file passes its own library and stays YAML.
    if (libraryDir === undefined && this.writesDbml()) {
      const where = this.dbmlHomeOf(home);
      // As planDbmlLibraryWrites places a new table: the configured schema when it is a folder name, else the home's.
      const schema = configuredSchema !== undefined && isSchemaFolderName(configuredSchema)
        ? this.schemaAsListed(where.layer, configuredSchema)
        : where.schema;
      return this.semanticAbsolute(dbmlTablePath(where.layer, schema, name));
    }
    const folder = typeof home === 'string' ? home : home?.layer;
    const ext = '.yml';
    const modelsDir = path.resolve(libraryDir ?? this.newTablesDir());
    const resolved = path.resolve(modelsDir, `${name}${ext}`);
    if (path.dirname(resolved) !== modelsDir) {
      throw new Error(`Invalid table name "${name}": resolves outside the Table Library.`);
    }
    // A layer-shaped name may be created; any folder already in the library
    // (listed by readdir, so it cannot hold a separator) may be written into —
    // that is what keeps a renamed file in a hand-made `Staging/` folder.
    if (folder) {
      const listed = this.listFoldersOf(modelsDir);
      const existing = listed.find((f) => f === folder);
      if (existing !== undefined) return path.join(modelsDir, existing, `${name}${ext}`);
      if (TableLibraryService.isTableFolderName(folder)) return path.join(modelsDir, folder, `${name}${ext}`);
    }
    return resolved;
  }

  /**
   * Where a new table file for `name` goes, for callers outside this service
   * such as sync plans and `diff`: `<layer>/tables/<schema>/<name>.dbml` when
   * the project writes DBML (§3.2; `home` is the layer or a diagram's
   * `{ layer, schema }`, and `options.configuredSchema`, the dbt custom
   * schema, picks the schema folder when it is a folder name, as
   * `planDbmlLibraryWrites` does), else today's rule (the library new files
   * go to, `{home}/` when given and allowed). Pass {@link newTableHomeFor}'s
   * answer to put it where a table created from a diagram goes.
   * Throws on an unsafe name.
   */
  pathForNewTable(name: string, home?: string | DbmlTableHome, options: { configuredSchema?: string } = {}): string {
    return this.newTablePath(name, home, undefined, options.configuredSchema);
  }

  /**
   * Where a table created from the diagram at `diagramFilePath` goes (§2.4
   * step 2), for {@link planTableWrites} and {@link pathForNewTable}. A DBML
   * diagram: its layer `L` and the schema folder `L` as `L/tables/` lists it
   * (case aside). A JSON diagram in a project that writes DBML (a mixed one):
   * its layer too, when `layerIds` (the layers in `layers.json`) has it. A
   * JSON diagram whose new tables are YAML: the layer folder, or undefined
   * for the top level — only when the diagram's directory is a configured
   * layer AND the library has opted into layer folders ({@link groupsByFolder}).
   */
  newTableHomeFor(diagramFilePath: string, layerIds: ReadonlySet<string>): DbmlTableHome | string | undefined {
    const diagram = diagramPathOf(diagramFilePath);
    if (diagram !== undefined && subjectAreaStorageOf(diagramFilePath) === 'dbml') {
      return { layer: diagram.layer, schema: this.schemaAsListed(diagram.layer, diagram.layer) };
    }
    const layer = diagramLayerOf(diagramFilePath);
    if (this.writesDbml() && isDbmlLayerName(layer) && layerIds.has(layer)) {
      return { layer, schema: this.schemaAsListed(layer, layer) };
    }
    return this.yamlTableFolderFor(diagramFilePath, layerIds);
  }

  /**
   * The YAML branch of {@link newTableHomeFor}, on its own: the library folder
   * a YAML table created from the JSON diagram at `diagramFilePath` goes to —
   * the diagram's layer when `layerIds` has it AND the library has opted into
   * layer folders ({@link groupsByFolder}), else undefined (the top level).
   * The canvas's YAML save path calls this so it never names another folder.
   */
  yamlTableFolderFor(diagramFilePath: string, layerIds: ReadonlySet<string>): string | undefined {
    const layer = diagramLayerOf(diagramFilePath);
    return layerIds.has(layer) && this.groupsByFolder(layerIds) ? layer : undefined;
  }

  /** Whether `folder` may be created under logical-models/ (the layer id format). */
  static isTableFolderName(folder: string): boolean {
    return TABLE_FOLDER_PATTERN.test(folder);
  }

  // -------------------------------------------------------------------------
  // YAML ↔ SemanticTable conversion
  // -------------------------------------------------------------------------

  /** Resolved value for strings/booleans/null; original source text for anything else. */
  private scalarValue(node: { value: unknown; source?: string }): unknown {
    const v = node.value;
    if (typeof v === 'string' || typeof v === 'boolean' || v === null || v === undefined) {
      return v ?? null;
    }
    return node.source ?? String(v);
  }

  /**
   * Parse an existing model file for in-place editing. Returns null when the
   * file is missing, malformed, or its root is not a mapping — callers then
   * fall back to regenerating the file. Throws {@link DuplicateKeyWriteRefused}
   * for a file whose only errors are keys written twice: it is read (so it is
   * on the canvas), and regenerating it would drop its comments and unknown
   * keys while editing it in place would change the copy nothing reads.
   */
  private loadEditableDocument(filePath: string): Document | null {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    let text: string;
    let doc: Document;
    try {
      text = fs.readFileSync(filePath, 'utf-8');
      doc = parseDocument(text, { customTags: keepNumberText });
    } catch (err) {
      log.warn(`[LogicalModelService] Rewriting unparseable model file ${filePath}:`, err);
      return null;
    }
    if (doc.errors.length > 0 && doc.errors.every((e) => e.code === 'DUPLICATE_KEY')) {
      throw this.duplicateKeyRefusal(filePath, text, doc.errors[0].linePos?.[0]?.line);
    }
    if (doc.errors.length > 0 || !isMap(doc.contents)) {
      return null;
    }
    SOURCE_TEXT.set(doc, text);
    return doc;
  }

  /** The refusal for writing `filePath`, which holds a key written twice. */
  private duplicateKeyRefusal(filePath: string, text: string, fallbackLine: number | undefined): DuplicateKeyWriteRefused {
    let warning: { key: string; line: number } | undefined;
    try {
      const model = parseTableText(text, 'probe', { duplicateKeys: 'last' });
      warning = model ? tableLoadWarningOf(model) : undefined;
    } catch {
      // The refusal stands without the key's name.
    }
    const line = warning?.line ?? fallbackLine;
    const what = warning?.key ? `"${warning.key}" is written twice in one block` : 'a key is written twice in one block';
    return new DuplicateKeyWriteRefused(
      `${path.basename(filePath)}${line !== undefined ? `, line ${line}` : ''}: ${what}, so ERD Studio cannot change this file. ` +
        'Remove one copy, then try again.',
      { filePath, ...(line !== undefined ? { line } : {}) },
    );
  }

  /**
   * Apply a model onto an existing document, touching only managed keys
   * whose value differs. Keys ERD Studio does not know about are preserved.
   */
  private applyTable(doc: Document, root: YAMLMap, model: SemanticTable, filePath: string): void {
    const plain = this.tableToPlain(model);
    // Every alias starts out kept as it reads now — under a key ERD Studio
    // does not manage too (`x-note: *g`), and as a key (`*k: …`) — so none
    // follows an anchor this save rewrites or removes (#157). The sync below
    // re-keeps a managed alias as it judges it, or replaces it.
    const kept = new Map<Alias, Node>();
    this.withAliasTargets(doc, () => {
      visit(doc, { Alias: (_, alias) => { kept.set(alias, this.detach(doc, alias)); } });
    });
    KEPT_ALIASES.set(doc, kept);
    try {
      this.syncMap(doc, root, plain, TABLE_KEYS);
      this.syncRelationships(doc, root, (plain.relationships ?? []) as Record<string, unknown>[], filePath);
      this.settleKeptAliases(doc);
    } finally {
      KEPT_ALIASES.delete(doc);
    }
  }

  /**
   * Note every alias in `node` (itself, or anywhere inside a map or list) as
   * reading what the model wants, with a copy of what it reads now. Keys are
   * synced in a fixed order, not file order, so a later write may still
   * change the anchor such an alias points at — `description: *g` kept, then
   * `grain: &g` edited in place; {@link settleKeptAliases} undoes that.
   */
  private confirmAliases(doc: Document, node: unknown): void {
    const kept = KEPT_ALIASES.get(doc);
    if (!kept || !isNode(node)) return;
    if (isAlias(node)) {
      kept.set(node, this.detach(doc, node));
      return;
    }
    visit(node, {
      Alias: (key, alias) => {
        if (key !== 'key') kept.set(alias, this.detach(doc, alias));
      },
    });
  }

  /**
   * After every write of a save: a kept alias (see {@link confirmAliases} and
   * {@link applyTable}) that no longer reads what it read when it was kept —
   * its anchor was rewritten, or dropped, by this same save, or no longer
   * comes before it — becomes a plain copy of that value, keeping the line's
   * comments, so no key the canvas did not change reads differently and no
   * alias is left pointing at nothing. An alias whose anchor did not change
   * stays an alias.
   */
  private settleKeptAliases(doc: Document): void {
    const kept = KEPT_ALIASES.get(doc);
    if (!kept || kept.size === 0) return;
    const reads = (node: unknown): string => JSON.stringify(this.plainOf(doc, node)) ?? 'undefined';
    const changed = new Map<Alias, Node>();
    this.withAliasTargets(doc, (targets) => {
      for (const [alias, was] of kept) {
        if (!targets.has(alias)) continue; // replaced or removed by this save
        if (targets.get(alias) === undefined || reads(alias) !== reads(was)) changed.set(alias, was);
      }
    });
    if (changed.size === 0) return;
    visit(doc, {
      Alias: (_, alias) => {
        const was = changed.get(alias);
        return was ? this.withCommentsOf(alias, was) : undefined;
      },
    });
  }

  /**
   * Run `pass` with every alias of `doc` resolved up front, in one walk of the
   * document (see {@link aliasTargets}). `pass` must not change the document.
   */
  private withAliasTargets(doc: Document, pass: (targets: Map<Alias, Node | undefined>) => void): void {
    const targets = new Map<Alias, Node | undefined>();
    const anchors = new Map<string, Node>();
    // The rule `Alias.resolve` applies: the last node with that anchor before
    // the alias, in document order.
    visit(doc, {
      Node: (_, node) => {
        if (isAlias(node)) targets.set(node, anchors.get(node.source));
        else if (node.anchor) anchors.set(node.anchor, node);
      },
    });
    const outer = this.aliasTargets;
    this.aliasTargets = targets;
    try {
      pass(targets);
    } finally {
      this.aliasTargets = outer;
    }
  }

  /** The node `alias` points at, from {@link aliasTargets} while a pass has them. */
  private resolveAlias(doc: Document, alias: Alias): unknown {
    return this.aliasTargets?.has(alias) ? this.aliasTargets.get(alias) : alias.resolve(doc);
  }

  /**
   * A copy of what `node` reads as, sharing nothing with the document: aliases
   * resolved into copies, anchors and the top node's comments left out, and a
   * number keeps its source text (`007`), which it prints as in a document
   * parsed with {@link keepNumberText}. A self-referencing alias reads null.
   */
  private detach(doc: Document, node: unknown, top = true, path = new Set<unknown>()): Node {
    if (isAlias(node)) {
      const target = this.resolveAlias(doc, node);
      if (target === undefined || path.has(target)) return doc.createNode(null) as Node;
      return this.detach(doc, target, top, path);
    }
    let copy: Node;
    if (isScalar(node)) {
      copy = node.clone() as Scalar;
    } else if (isMap(node) || isSeq(node)) {
      path.add(node);
      const part = (n: unknown): unknown => (isNode(n) ? this.detach(doc, n, false, path) : n);
      if (isMap(node)) {
        const map = new YAMLMap();
        map.items = node.items.map((pair) => new Pair(part(pair.key), part(pair.value)));
        copy = map;
      } else {
        const seq = new YAMLSeq();
        seq.items = node.items.map((item) => (isPair(item) ? item.clone() : part(item)));
        copy = seq;
      }
      path.delete(node);
      (copy as YAMLMap | YAMLSeq).flow = node.flow;
      if (!top) {
        copy.commentBefore = node.commentBefore;
        copy.comment = node.comment;
      }
    } else {
      return doc.createNode(isNode(node) ? this.plainOf(doc, node) : node) as Node;
    }
    copy.anchor = undefined;
    if (top) {
      copy.comment = undefined;
      copy.commentBefore = undefined;
      copy.spaceBefore = undefined;
    }
    return copy;
  }

  /**
   * Bring `relationships:` in line with `desired` entry by entry. An entry the
   * reader skipped stays where it is; a kept entry keeps its node (comments,
   * unknown keys); an unchanged list is not touched at all.
   * A change ERD Studio cannot make in place is refused, naming file and line.
   */
  private syncRelationships(doc: Document, root: YAMLMap, desired: Record<string, unknown>[], filePath: string): void {
    const existing = root.get('relationships', true);
    if (existing === undefined || (isScalar(existing) && existing.value === null)) {
      if (desired.length > 0) root.set('relationships', doc.createNode(desired));
      return;
    }
    const list = isAlias(existing) ? existing.resolve(doc) : existing;
    const refuse = (node: unknown, why: string): Error => {
      const offset = isNode(node) ? node.range?.[0] ?? 0 : 0;
      const line = fs.readFileSync(filePath, 'utf-8').slice(0, offset).split('\n').length;
      const file = this.libraryRelativePath(filePath);
      this.onSyncRefused?.();
      return new RelationshipsRewriteRefused(
        `${file}, line ${line}: ${why}, so ERD Studio cannot change it. Fix it by hand first.`,
        { filePath, line },
      );
    };
    if (!isSeq(list)) {
      if (desired.length === 0) return; // nothing was read from it, so nothing changed
      throw refuse(existing, '"relationships:" is not a list');
    }
    const read = list.items.map((item) => this.readRelationshipEntry(doc, item));
    const same = (r: TableRelationship | null | undefined, want: Record<string, unknown>): boolean =>
      !!r && RELATIONSHIP_KEYS.every((k) => r[k] === want[k]);
    const claimed = new Set<number>();
    const claim = (i: number): number => (i === -1 ? i : (claimed.add(i), i));
    const matchOf = desired.map((want) => claim(read.findIndex((r, i) => !claimed.has(i) && same(r, want))));
    claimed.forEach((i) => this.confirmAliases(doc, list.items[i]));
    if (matchOf.every((i) => i !== -1) && read.every((r, i) => r === null || claimed.has(i))) {
      if (isAlias(existing)) this.confirmAliases(doc, existing);
      return;
    }
    const unknown = read.findIndex((r) => r === undefined);
    if (unknown !== -1) throw refuse(list.items[unknown], 'this relationship entry cannot be read');
    if (isAlias(existing)) throw refuse(existing, '"relationships:" is an alias of a list written elsewhere');

    // A changed entry keeps its node (comments, unknown keys): first one with
    // the same ends (a cardinality change), then — only when as many entries
    // changed as went, as in a column or model rename — the rest in order,
    // each only from an entry that shares one of its ends (a rename changes
    // one end; an unrelated link must not inherit another's comment or role).
    // Without case: an entry respelled to the real names (#133 L4) keeps its node.
    const sameEnds = (r: TableRelationship | null | undefined, want: Record<string, unknown>): boolean =>
      !!r && sameName(r.fromColumn, String(want.fromColumn)) && sameName(r.toModel, String(want.toModel))
      && sameName(r.toColumn, String(want.toColumn));
    const shareAnEnd = (r: TableRelationship | null | undefined, want: Record<string, unknown>): boolean =>
      !!r && (sameName(r.fromColumn, String(want.fromColumn))
        || (sameName(r.toModel, String(want.toModel)) && sameName(r.toColumn, String(want.toColumn))));
    const takeOver = (d: number, at: number): void => {
      const node = list.items[at];
      if (!isMap(node)) throw refuse(node, 'this relationship entry is not written out in full');
      // A field that reads the same is left as written: a missing (or unknown)
      // cardinality reads as many-to-one, and is not written out by a rename.
      const unchanged = new Set(RELATIONSHIP_KEYS.filter((k) => read[at]?.[k] === desired[d][k]));
      this.syncMap(doc, node, desired[d], RELATIONSHIP_KEYS, unchanged);
      matchOf[d] = claim(at);
    };
    matchOf.forEach((i, d) => {
      if (i !== -1) return;
      const at = read.findIndex((r, j) => !claimed.has(j) && sameEnds(r, desired[d]));
      if (at !== -1) takeOver(d, at);
    });
    const gone = read.flatMap((r, j) => (r && !claimed.has(j) ? [j] : []));
    const changed = matchOf.flatMap((i, d) => (i === -1 ? [d] : []));
    if (gone.length === changed.length) {
      changed.forEach((d, k) => { if (shareAnEnd(read[gone[k]], desired[d])) takeOver(d, gone[k]); });
    }

    const items = list.items.filter((_, i) => read[i] === null || claimed.has(i));
    desired.forEach((want, d) => { if (matchOf[d] === -1) items.push(doc.createNode(want)); });
    if (items.length === 0) {
      root.delete('relationships');
      return;
    }
    if (list.items.length === 0) list.flow = false; // `relationships: []` gains its first entry
    list.items = items;
  }

  /**
   * What the reader makes of one `relationships:` entry — null when it skips
   * it, undefined when that cannot be told. Read through core's own parser so
   * the answer is exactly what the canvas draws. The entry is copied with its
   * aliases resolved against this document: a plain copy took `role: *r`
   * along with no anchor to point at, so it never read, and every save of
   * the model was refused (#157).
   */
  private readRelationshipEntry(doc: Document, item: unknown): TableRelationship | null | undefined {
    try {
      const probe = new Document({ name: 'probe', relationships: [] }, { customTags: keepNumberText });
      (probe.get('relationships', true) as YAMLSeq).items.push(isNode(item) ? this.detach(doc, item) : item);
      return parseTableText(probe.toString(), 'probe')?.relationships?.[0] ?? null;
    } catch {
      return undefined;
    }
  }

  /**
   * Bring `map` in line with `desired` for the given managed keys:
   * absent keys are removed, unchanged keys are left alone (preserving
   * comments and scalar style), nested `rationale` maps and `columns`
   * sequences are merged recursively.
   */
  private syncMap(
    doc: Document,
    map: YAMLMap,
    desired: Record<string, unknown>,
    managedKeys: readonly string[],
    leaveAlone: ReadonlySet<string> = new Set(),
  ): void {
    for (const key of managedKeys) {
      if (leaveAlone.has(key)) {
        this.confirmAliases(doc, map.get(key, true));
        continue;
      }
      if (!(key in desired)) {
        const current = map.get(key, true);
        if (key === 'rationale' && isMap(current)) {
          // The map is not ERD Studio's alone: a key it does not manage
          // (`notes:`, a newer field) stays, and only the managed keys go.
          // The map itself goes only when nothing at all is left in it.
          this.syncMap(doc, current, {}, RATIONALE_FIELD_KEYS);
          if (current.items.length === 0) map.delete(key);
          continue;
        }
        if (map.has(key)) map.delete(key);
        continue;
      }
      const value = desired[key];
      const existing = map.get(key, true);

      if (isAlias(existing)) {
        // `key: *x` that already reads as `value` stays an alias, comments
        // and all; one that changed becomes the new value, keeping its comments.
        if (this.aliasReadsAs(doc, key, existing, value)) {
          this.confirmAliases(doc, existing);
          continue;
        }
        map.set(key, this.withCommentsOf(existing, doc.createNode(value) as Node));
        continue;
      }
      if (key === 'rationale' && isMap(existing) && value && typeof value === 'object' && !Array.isArray(value)) {
        this.syncMap(doc, existing, value as Record<string, unknown>, RATIONALE_FIELD_KEYS);
        continue;
      }
      if (key === 'columns' && isSeq(existing) && Array.isArray(value)) {
        this.syncColumns(doc, existing, value as Record<string, unknown>[]);
        continue;
      }
      if (key === 'meta' && isMap(existing) && value && typeof value === 'object' && !Array.isArray(value)) {
        this.syncMeta(doc, existing, value as Record<string, unknown>);
        continue;
      }
      if (isScalar(existing)) {
        // Left exactly as written when core's reader already reads it as
        // `value`: `description: true` is the text "true", `name: 007` is
        // "007" (a number prints as its own text, see keepNumberText), so
        // neither is quoted by a save that did not change it (#157).
        if (existing.value === value || this.readsAs(key, this.scalarValue(existing), value)) continue;
        if (this.isScalarLike(value)) {
          setScalarValue(existing, value);
          continue;
        }
        // A plain value becoming a map or list keeps the line's comments.
        map.set(key, this.withCommentsOf(existing, doc.createNode(value) as Node));
        continue;
      }
      map.set(key, this.isScalarLike(value) ? value : doc.createNode(value));
    }
  }

  /**
   * Bring a `meta` map in line with `desired`. Unlike the managed keys, every
   * key here is the user's: a key missing from `desired` was removed, any
   * other is kept. A value whose text is unchanged is never touched — not
   * even re-pinned the way `syncMap` pins a coerced scalar — so `tier: 1`
   * stays an unquoted number and a nested map keeps its comments. Only a value
   * that really changed is replaced.
   */
  private syncMeta(doc: Document, map: YAMLMap, desired: Record<string, unknown>): void {
    // Keys are compared as the parser reads them (`2024:` is the key '2024'),
    // never through YAMLMap.get/set, whose strict match would miss a numeric or
    // boolean key and append a duplicate — which the next parse rejects.
    const keyOf = (pair: Pair): string =>
      isScalar(pair.key) ? String(this.scalarValue(pair.key)) : String(pair.key);
    const wanted = (key: string): boolean => Object.prototype.hasOwnProperty.call(desired, key);
    map.items = map.items.filter((pair) => wanted(keyOf(pair)));
    for (const [key, value] of Object.entries(desired)) {
      const pair = map.items.find((p) => keyOf(p) === key);
      if (!pair) {
        map.items.push(doc.createPair(key, value));
        continue;
      }
      if (this.sameMetaValue(doc, pair.value, value)) {
        this.confirmAliases(doc, pair.value);
        continue;
      }
      if (isScalar(pair.value) && this.isScalarLike(value)) {
        // Keep the node, and with it any trailing comment on the line.
        setScalarValue(pair.value, value);
      } else if (isAlias(pair.value) || isScalar(pair.value)) {
        pair.value = this.withCommentsOf(pair.value, doc.createNode(value) as Node);
      } else {
        pair.value = doc.createNode(value);
      }
    }
  }

  /**
   * Whether the alias `node`, the value of managed key `key`, already reads as
   * `value` — compared the way core's reader reads that key, so an unchanged
   * save leaves `dataType: *x # note` exactly as written. Text keys compare
   * as `String()` of the scalar's source (`str()`), flags by the reader's
   * `bool()`, `scdType` by `Number()`; a map or list (`meta`, `rationale`,
   * `columns`) is read through core's own parser on both sides. A value the
   * reader cannot see as the same is reported as changed, so it is written.
   */
  private aliasReadsAs(doc: Document, key: string, node: Alias, value: unknown): boolean {
    const target = node.resolve(doc);
    if (target === undefined) return false;
    if (value === null || value === undefined) return isScalar(target) && this.scalarValue(target) === null;
    if (typeof value === 'object') {
      const read = (v: unknown): string | undefined => {
        try {
          const probe = parseTableText(new Document({ name: 'probe', [key]: v }).toString(), 'probe');
          return JSON.stringify((probe as unknown as Record<string, unknown> | null)?.[key]);
        } catch {
          return undefined;
        }
      };
      const was = read(this.plainOf(doc, target));
      return was !== undefined && was === read(value);
    }
    return isScalar(target) && this.readsAs(key, this.scalarValue(target), value);
  }

  /**
   * Whether a scalar core's reader sees as `read` ({@link scalarValue}) reads
   * as the managed value `value` of `key`: text as `String()`, flags by the
   * reader's `bool()`, `scdType` by `Number()` — except a relationship
   * entry's keys, which the reader takes only as text (`role: true` is no
   * role at all), so they must be that very text. An empty value never does.
   */
  private readsAs(key: string, read: unknown, value: unknown): boolean {
    if (read === null || read === undefined) return false;
    if ((RELATIONSHIP_KEYS as readonly string[]).includes(key)) return read === value;
    if (typeof value === 'boolean') {
      return value === (read === true || (typeof read === 'string' && /^(true|yes|on)$/i.test(read.trim())));
    }
    if (typeof value === 'number') return Number(read) === value;
    return String(read) === String(value);
  }

  /**
   * A node tree as core's reader turns it into plain values: aliases resolved,
   * scalars as their source text, a raw `!!pairs` entry as its `String()`.
   */
  private plainOf(doc: Document, node: unknown, path = new Set<unknown>()): unknown {
    if (isAlias(node)) {
      const target = this.resolveAlias(doc, node);
      return path.has(target) ? null : this.plainOf(doc, target, path);
    }
    if (isMap(node)) {
      path.add(node);
      const obj: Record<string, unknown> = {};
      for (const pair of node.items) {
        Object.defineProperty(obj, String(this.plainOf(doc, pair.key, path)), {
          value: this.plainOf(doc, pair.value, path), enumerable: true, writable: true, configurable: true,
        });
      }
      path.delete(node);
      return obj;
    }
    if (isSeq(node)) {
      path.add(node);
      const items = node.items.map((item) => this.plainOf(doc, item, path));
      path.delete(node);
      return items;
    }
    if (isScalar(node)) return this.scalarValue(node);
    if (isPair(node)) return String(node);
    return node ?? null;
  }

  /** `node`, to stand in place of the alias or plain value `old`, carrying the line's comments. */
  private withCommentsOf(old: Alias | Scalar, node: Node): Node {
    if (isScalar(node)) {
      if (old.commentBefore) node.commentBefore = old.commentBefore;
      if (old.comment) node.comment = old.comment;
    } else {
      // A block map or list would print a trailing comment after its last
      // line; the line's comment goes first in the block instead.
      const lines = [old.commentBefore, old.comment].filter((c): c is string => Boolean(c));
      if (lines.length > 0) node.commentBefore = lines.join('\n');
    }
    if (old.spaceBefore) node.spaceBefore = true;
    return node;
  }

  /**
   * Whether a YAML node holds `value`, reading it the way the parser does:
   * scalars as their source text, an alias as what it points at (so `*shared`
   * is left an alias rather than expanded into a copy), and a raw `!!pairs`
   * entry as the text the model reads it as.
   */
  private sameMetaValue(doc: Document, node: unknown, value: unknown): boolean {
    if (isAlias(node)) return this.sameMetaValue(doc, node.resolve(doc), value);
    if (isPair(node)) return String(node) === value;
    if (isScalar(node)) return this.scalarValue(node) === (value ?? null);
    if (isMap(node)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const obj = value as Record<string, unknown>;
      if (node.items.length !== Object.keys(obj).length) return false;
      return node.items.every((pair) => {
        const key = isScalar(pair.key) ? String(this.scalarValue(pair.key)) : String(pair.key);
        return key in obj && this.sameMetaValue(doc, pair.value, obj[key]);
      });
    }
    if (isSeq(node)) {
      return Array.isArray(value)
        && node.items.length === value.length
        && node.items.every((item, i) => this.sameMetaValue(doc, item, value[i]));
    }
    return false;
  }

  /**
   * Merge desired columns into an existing sequence. Columns are matched by
   * name (falling back to position for renames) so per-column comments and
   * unknown keys follow the column; order follows the model.
   */
  private syncColumns(doc: Document, seq: YAMLSeq, desired: Record<string, unknown>[]): void {
    const existing: (YAMLMap | null)[] = seq.items.map((item) => (isMap(item) ? item : null));
    const claimed = new Set<number>();

    const nameOf = (item: YAMLMap): string | undefined => {
      const nameNode = item.get('name', true);
      if (isScalar(nameNode)) {
        const v = this.scalarValue(nameNode);
        return v === null ? undefined : String(v);
      }
      return nameNode === undefined || nameNode === null ? undefined : String(nameNode);
    };

    // Pass 1: match by name.
    const matches: (YAMLMap | null)[] = desired.map((col) => {
      const idx = existing.findIndex((item, i) => item !== null && !claimed.has(i) && nameOf(item) === String(col.name));
      if (idx === -1) return null;
      claimed.add(idx);
      return existing[idx];
    });

    // Pass 2: unmatched desired columns reuse an unclaimed existing node at
    // the same position (a rename keeps its comments).
    desired.forEach((_, i) => {
      if (matches[i] !== null) return;
      const candidate = existing[i];
      if (candidate && !claimed.has(i)) {
        claimed.add(i);
        matches[i] = candidate;
      }
    });

    seq.items = desired.map((col, i) => {
      const node = matches[i];
      if (node) {
        this.renameDataTypeAlias(doc, node);
        const leaveAlone = this.readDefaultsLeftOut(doc, node, col);
        if (this.dataTypeAliasFate(doc, node) === 'anchored') {
          leaveAlone.add('dataType');
          this.syncKeptDataType(doc, node, col);
        }
        this.syncMap(doc, node, col, COLUMN_KEYS, leaveAlone);
        return node;
      }
      return doc.createNode(col);
    });
  }

  /**
   * Turn dbt's `data_type:` into `dataType:` on a column whose type the reader
   * takes from `data_type` (#144) — see {@link dataTypeAliasFate}. Renaming
   * the key where it stands — same position, value, style and comments — is
   * what lets the sync that follows find the type it is about to write
   * instead of adding a second key beside it. An empty `dataType:` beside it
   * holds nothing, so it gives way, and every comment on it moves to the
   * renamed key: see {@link foldEmptyDataType}. A `data_type` next to a
   * `dataType` that holds a value is left alone: the reader ignores it, and
   * it is the user's.
   */
  private renameDataTypeAlias(doc: Document, node: YAMLMap): void {
    if (this.dataTypeAliasFate(doc, node) !== 'rename') return;
    const pair = node.items.find((p) => keyIs(p, DATA_TYPE_ALIAS))!;
    if (!isScalar(pair.key)) pair.key = doc.createNode(pair.key);
    const empty = node.items.findIndex((p) => keyIs(p, 'dataType'));
    if (empty !== -1) this.foldEmptyDataType(doc, node, empty, pair);
    setScalarValue(pair.key as Scalar, 'dataType');
  }

  /**
   * Drop the empty `dataType:` at `node.items[index]` in favour of `pair`
   * (the `data_type` about to be renamed), keeping every comment either key
   * carried. The dropped key's come first, then the renamed key's own: they
   * all become comment lines above the renamed key, except that the dropped
   * key's one-line trailing comment (`dataType: # TODO`) stays on the line
   * when the renamed key has none of its own.
   *
   * The `yaml` library hands an empty value every comment line below it, up
   * to the next key (`# about data_type` above `data_type:` is stored on the
   * empty `dataType:`), and then marks that next key as having a blank line
   * before it whether or not there was one. So the key that follows the
   * dropped one gets a blank line only when the file had one there, read
   * from the source text.
   */
  private foldEmptyDataType(doc: Document, node: YAMLMap, index: number, pair: Pair): void {
    const [gone] = node.items.splice(index, 1);
    const commentsOf = (n: unknown): { before?: string; trailing?: string } =>
      isNode(n) ? { before: n.commentBefore ?? undefined, trailing: n.comment ?? undefined } : {};
    const goneKey = commentsOf(gone.key);
    const goneValue = commentsOf(gone.value);
    const key = pair.key as Scalar;
    const lines: (string | undefined)[] = [goneKey.before, goneKey.trailing, goneValue.before];
    let trailing = goneValue.trailing;
    // Only a comment written on the dropped key's own line (`dataType: # TODO`)
    // can stay on the line; one on a line of its own below it stays a line.
    const source = SOURCE_TEXT.get(doc);
    const valueRange = isNode(gone.value) ? gone.value.range : undefined;
    const onKeyLine = source === undefined || !valueRange
      || !/^[ \t]*\r?\n/.test(source.slice(valueRange[0], valueRange[2]));
    if (trailing !== undefined && !trailing.includes('\n') && onKeyLine && isNode(pair.value) && !pair.value.comment) {
      pair.value.comment = trailing;
      trailing = undefined;
    }
    lines.push(trailing, key.commentBefore ?? undefined);
    const merged = lines.filter((line): line is string => line !== undefined && line !== '');
    if (merged.length > 0) key.commentBefore = merged.join('\n');

    // The key now first after the dropped one's place, if any.
    const next = node.items[index];
    if (!next || !isScalar(next.key)) return;
    const from = isScalar(gone.key) ? gone.key.range?.[0] : undefined;
    const to = next.key.range?.[0];
    const blankInside = source !== undefined && from !== undefined && to !== undefined
      ? BLANK_LINE.test(source.slice(from, to))
      : Boolean(next.key.spaceBefore) && !goneValue.trailing;
    next.key.spaceBefore = (isScalar(gone.key) && gone.key.spaceBefore) || blankInside || undefined;
  }

  /**
   * What a write of this column does with its `data_type:` key (#144) — the
   * one rule {@link renameDataTypeAlias} and doctor share, matching core's
   * reader (`dataType` read as a plain value, aliases resolved, else
   * `data_type`): `'rename'` when the reader takes the type from it (no
   * `dataType`, or an empty one — also an alias of an empty value), `'ignored'`
   * when a `dataType` holding a value (even `''`) wins and the key is kept as
   * written, null with no `data_type`.
   *
   * `'anchored'` is a `'rename'` that would touch a YAML anchor: the empty
   * `dataType` (its key or its value) or the `data_type` key carries one
   * (`dataType: &x`). Dropping that node leaves every `*x` pointing at
   * nothing, so the file stops parsing; renaming the anchored key renames
   * every `*k:` key too; and writing the type into the empty anchored value
   * would retype every column that says `*x`. So both keys stay exactly as
   * written and the type is kept in `data_type`, where the reader already
   * takes it from ({@link syncKeptDataType}) — no column reads differently.
   */
  private dataTypeAliasFate(doc: Document, node: YAMLMap): 'rename' | 'ignored' | 'anchored' | null {
    const alias = node.items.find((p) => keyIs(p, DATA_TYPE_ALIAS));
    if (!alias) return null;
    const own = node.items.find((p) => keyIs(p, 'dataType'));
    const value = own && isAlias(own.value) ? own.value.resolve(doc) : own?.value;
    const empty = value === null || value === undefined || (isScalar(value) && value.value === null);
    if (!empty) return 'ignored';
    const anchored = (n: unknown): boolean => isNode(n) && !isAlias(n) && Boolean(n.anchor);
    return anchored(alias.key) || (own !== undefined && (anchored(own.key) || anchored(own.value))) ? 'anchored' : 'rename';
  }

  /**
   * Write `desired.dataType` into the `data_type` of an `'anchored'` column
   * (see {@link dataTypeAliasFate}) — the key the reader takes it from — and
   * only when it reads differently, so a save that changes nothing leaves the
   * file byte-identical. A type the reader would fill in anyway (`unknown`
   * over an empty `data_type`) is not written.
   */
  private syncKeptDataType(doc: Document, node: YAMLMap, desired: Record<string, unknown>): void {
    if (!('dataType' in desired)) return;
    const wanted = desired.dataType;
    const raw = node.get(DATA_TYPE_ALIAS, true);
    const existing = isAlias(raw) ? raw.resolve(doc) : raw;
    const read = isScalar(existing) ? this.scalarValue(existing) : existing;
    if (isNode(read)) return; // a list or map: the user's, never overwritten
    if (read === null || read === undefined ? wanted === COLUMN_READ_DEFAULTS.dataType : String(read) === String(wanted)) {
      this.confirmAliases(doc, raw);
      return;
    }
    this.syncMap(doc, node, { [DATA_TYPE_ALIAS]: wanted }, [DATA_TYPE_ALIAS]);
  }

  /**
   * The columns of `name`'s file that spell their type dbt's way
   * (`data_type:`), in file order (#144); `erd-studio doctor` lists them.
   * Read from the same YAML document a write edits: `columns` are the keys
   * {@link renameDataTypeAlias} renames the next time ERD Studio writes this
   * file, `ignored` the `data_type` keys beside a `dataType` that wins (kept
   * as written, so they stay listed until the user deletes them), `anchored`
   * the `data_type` keys a write keeps because renaming would touch a YAML
   * anchor (see {@link dataTypeAliasFate}). All empty for a missing,
   * unparseable or unsafe file — those are reported elsewhere.
   */
  dataTypeAliasColumns(table: TableId | string): { columns: string[]; ignored: string[]; anchored: string[] } {
    const found = { columns: [] as string[], ignored: [] as string[], anchored: [] as string[] };
    const filePath = this.fileOfTable(table, (n) => this.resolveTablePath(n));
    // `data_type:` is a YAML spelling; a `.dbml` table has none.
    if (filePath !== null && isDbmlFile(filePath)) return found;
    let doc: Document | null;
    try {
      doc = filePath === null ? null : this.loadEditableDocument(filePath);
    } catch {
      return found; // a key written twice: reported elsewhere
    }
    if (!doc || !isMap(doc.contents)) return found;
    const resolve = (node: unknown): unknown => (isAlias(node) ? node.resolve(doc) : node);
    const columns = resolve(doc.contents.get('columns', true));
    if (!isSeq(columns)) return found;
    columns.items.forEach((item, i) => {
      const col = resolve(item);
      const fate = isMap(col) ? this.dataTypeAliasFate(doc, col) : null;
      if (!isMap(col) || fate === null) return;
      const nameNode = col.get('name', true);
      const value = isScalar(nameNode) ? this.scalarValue(nameNode) : nameNode;
      const label = value === undefined || value === null || value === '' ? `#${i + 1}` : String(value);
      ({ rename: found.columns, ignored: found.ignored, anchored: found.anchored })[fate].push(label);
    });
    return found;
  }

  /**
   * Keys `node` leaves out (or empty) whose desired value is only what the
   * reader fills in for them — `dataType: unknown` for a column with no type.
   * A save leaves those alone, so it never adds a default nobody typed. An
   * alias is read through, as the reader does, so `dataType: *x` of an empty
   * anchor stays an alias rather than turning into `unknown`.
   */
  private readDefaultsLeftOut(doc: Document, node: YAMLMap, desired: Record<string, unknown>): Set<string> {
    const keys = new Set<string>();
    for (const [key, fallback] of Object.entries(COLUMN_READ_DEFAULTS)) {
      const raw = node.get(key, true);
      const existing = isAlias(raw) ? raw.resolve(doc) : raw;
      const empty = existing === undefined || existing === null || (isScalar(existing) && existing.value === null);
      if (empty && desired[key] === fallback) keys.add(key);
    }
    return keys;
  }

  private isScalarLike(value: unknown): boolean {
    return value === null || ['string', 'number', 'boolean'].includes(typeof value);
  }

  /**
   * Build a clean plain object for serialisation, omitting undefined/empty
   * fields. Key order here defines the order used for new files.
   */
  private tableToPlain(model: SemanticTable): Record<string, unknown> {
    const obj: Record<string, unknown> = { name: model.name };

    if (model.schema) obj.schema = model.schema;
    if (model.alias) obj.alias = model.alias;
    if (model.description) obj.description = model.description;
    if (model.grain) obj.grain = model.grain;
    if (model.modelRole) obj.modelRole = model.modelRole;

    if (model.rationale) {
      // Every built-in text field the catalogue keeps in `rationale:`, camelCase, in catalogue order.
      const rat: Record<string, string> = {};
      for (const key of RATIONALE_FIELD_KEYS) {
        const text = model.rationale[key];
        if (typeof text === 'string' && text) rat[key] = text;
      }
      if (Object.keys(rat).length > 0) obj.rationale = rat;
    }

    if (model.meta && Object.keys(model.meta).length > 0) obj.meta = model.meta;

    if (model.columns && model.columns.length > 0) {
      obj.columns = model.columns.map((col) => {
        const yamlCol: Record<string, unknown> = {
          name: col.name,
          dataType: col.dataType,
        };
        if (col.description) yamlCol.description = col.description;
        if (col.isPrimaryKey) yamlCol.isPrimaryKey = true;
        if (col.isForeignKey) yamlCol.isForeignKey = true;
        if (col.isNaturalKey) yamlCol.isNaturalKey = true;
        if (col.scdType !== undefined) yamlCol.scdType = col.scdType;
        if (col.additiveType) yamlCol.additiveType = col.additiveType;
        if (col.meta && Object.keys(col.meta).length > 0) yamlCol.meta = col.meta;
        return yamlCol;
      });
    }

    if (model.relationships && model.relationships.length > 0) {
      obj.relationships = model.relationships.map((rel) => ({
        fromColumn: rel.fromColumn,
        toModel: rel.toModel,
        toColumn: rel.toColumn,
        cardinality: rel.cardinality,
        ...(rel.role ? { role: rel.role } : {}),
        ...(rel.compositeKey ? { compositeKey: rel.compositeKey } : {}),
      }));
    }

    return obj;
  }
}
